import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodebaseTraceReader } from '../src/aggregator.js';
import type { BackendConfig } from '../src/config.js';
import { buildCliArgs, SessionRunner, ValidationError } from '../src/runner.js';
import { createTraceServer } from '../src/server.js';

const codebaseDir = resolve(process.cwd(), '../../codebase');

function makeTempConfig(): { dir: string; config: BackendConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'trace-viewer-be-'));
  const sampleDir = join(dir, 'samples');
  const dbPath = join(dir, 'platform.db');
  return {
    dir,
    config: {
      host: '127.0.0.1',
      port: 0,
      codebaseDir,
      dbPath,
      sampleDir,
      allowedOrigins: ['http://127.0.0.1:5173'],
      pollIntervalMs: 100,
      finishedRunCacheTtlMs: 60_000,
    },
  };
}

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SessionRunner & Server (T09, T13, T14, C03)', () => {
  it('T13: buildCliArgs isolates prompt starting with -- after option terminator', () => {
    const args = buildCliArgs('trace-abc', {
      prompt: '--roles viewer --script evil.yaml',
      taskId: 'understand-login',
      decider: 'mock',
      autoApprove: true,
    });
    const sepIdx = args.indexOf('--');
    expect(sepIdx).toBeGreaterThan(0);
    expect(args[sepIdx + 1]).toBe('--roles viewer --script evil.yaml');
    expect(args).toContain('--trace-id');
    expect(args).toContain('trace-abc');
    expect(args).toContain('--auto-approve');
    expect(args).toContain('--fresh-run');

    // T32: 自由问答模式（无 taskId）必须强制以只读角色 viewer 运行，保护原始 samples
    const freeArgs = buildCliArgs('trace-free', {
      prompt: '解释一下登录逻辑',
      decider: 'real',
      autoApprove: false,
    });
    expect(freeArgs).toContain('--no-route');
    expect(freeArgs).toContain('--roles');
    expect(freeArgs[freeArgs.indexOf('--roles') + 1]).toBe('viewer');
  });

  it('C03: rejects conflicting decider and autoApprove combinations', () => {
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const reader = new CodebaseTraceReader(config.dbPath, config.sampleDir, config.codebaseDir);
    const runner = new SessionRunner(config, reader);

    expect(() =>
      runner.validateRunRequest({ prompt: 'hi', decider: 'real', autoApprove: true }, true),
    ).toThrow(ValidationError);
    expect(() =>
      runner.validateRunRequest({ prompt: 'hi', decider: 'auto', autoApprove: false }, true),
    ).toThrow(ValidationError);
    expect(() =>
      runner.validateRunRequest({ prompt: 'hi', decider: 'real' }, false),
    ).toThrow(ValidationError);
    // T23: 非布尔类型 autoApprove 必须被拒绝
    expect(() =>
      runner.validateRunRequest(
        { prompt: 'hi', taskId: 'understand-login', decider: 'mock', autoApprove: 'false' as unknown as boolean },
        false,
      ),
    ).toThrow(ValidationError);
  });

  it('HTTP endpoints serve health, tasks, samples, and 404 safely', async () => {
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const sampleDir = config.sampleDir;
    const { mkdirSync } = await import('node:fs');
    mkdirSync(sampleDir, { recursive: true });
    writeFileSync(
      join(sampleDir, 'demo.json'),
      JSON.stringify({
        id: 'demo-1',
        rawTraceId: 'demo-1',
        title: '示例会话',
        workspace: '<workspace>/demo',
        decider: 'mock',
        source: 'sample',
        status: 'completed',
        startedAtMs: 1000,
        endedAtMs: 2000,
        snapshotAtMs: 2000,
        totalDurationMs: 1000,
        turnCount: 1,
        callCount: 1,
        events: [],
        messages: [],
      }),
    );

    const { server } = createTraceServer(config, {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const health = await (await fetch(`${baseUrl}/api/health`)).json();
      expect(health.ok).toBe(true);
      expect(health.sampleCount).toBe(1);
      expect(health.hasApiKey).toBe(false);

      const tasks = await (await fetch(`${baseUrl}/api/tasks`)).json();
      expect(tasks.items.length).toBeGreaterThanOrEqual(2);

      const sessions = await (await fetch(`${baseUrl}/api/sessions`)).json();
      expect(sessions.items[0].id).toBe('sample:demo-1');

      const detail = await (await fetch(`${baseUrl}/api/sessions/sample:demo-1`)).json();
      expect(detail.title).toBe('示例会话');

      const notFound = await fetch(`${baseUrl}/api/sessions/non-existent`);
      expect(notFound.status).toBe(404);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('T09 & T14: late SSE subscription receives final snapshot and reconnect gets liveStreamText', async () => {
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const { server, runner } = createTraceServer(config, {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 注入一条已完成的缓存运行态，验证晚订阅（T09）和文本快照恢复（T14）
    const fakeRuns = (runner as unknown as { runs: Map<string, Record<string, unknown>> }).runs;
    fakeRuns.set('late-run-1', {
      runId: 'late-run-1',
      traceId: 'late-run-1',
      status: 'waiting',
      startedAtMs: 1000,
      finishedAtMs: 2000,
      exitCode: 0,
      stopCode: 'AWAITING_APPROVAL',
      error: null,
      liveStreamText: '已恢复的部分输出文本',
      lastFingerprint: 'fp-1',
      lastSession: {
        id: 'live:late-run-1',
        rawTraceId: 'late-run-1',
        title: '晚订阅测试',
        workspace: '<workspace>/codebase',
        decider: 'mock',
        source: 'live-db',
        status: 'waiting',
        startedAtMs: 1000,
        endedAtMs: 2000,
        snapshotAtMs: 2000,
        totalDurationMs: 1000,
        turnCount: 1,
        callCount: 1,
        events: [],
        messages: [],
      },
      subscribers: new Set(),
    });

    try {
      const res = await fetch(`${baseUrl}/api/sessions/runs/late-run-1/stream`);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('event: status');
      expect(body).toContain('已恢复的部分输出文本');
      expect(body).toContain('event: trace_update');
      expect(body).toContain('event: run_finished');
      expect(body).toContain('"status":"waiting"');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('C05 & T24: rejects forbidden Origin (403), non-JSON Content-Type (415), and keeps lock free on spawn error', async () => {
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const { server, runner } = createTraceServer(config, {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const badOrigin = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(badOrigin.status).toBe(403);

      const badCt = await fetch(`${baseUrl}/api/sessions/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      });
      expect(badCt.status).toBe(415);

      // T24: 验证 HTTP 层拒绝不会占用 activeRunId
      expect(runner.getActiveRunId()).toBeNull();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('T31: synchronous spawn() failure throws SPAWN_FAILED, releases lock, and allows subsequent run', async () => {
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const reader = new CodebaseTraceReader(config.dbPath, config.sampleDir, config.codebaseDir);
    const { spawn: realSpawn } = await import('node:child_process');
    let calls = 0;
    const flakySpawn = ((...args: Parameters<typeof realSpawn>) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('EACCES mock spawn failure');
      }
      return realSpawn(...args);
    }) as typeof realSpawn;

    const runner = new SessionRunner(config, reader, flakySpawn);
    expect(() =>
      runner.startRun({ prompt: 'fail first', taskId: 'understand-login', decider: 'mock', autoApprove: true }, {}),
    ).toThrow(ValidationError);
    expect(runner.getActiveRunId()).toBeNull();

    // 确认后续正常任务可以立即启动并完成
    const state = runner.startRun(
      { prompt: 'succeed second', taskId: 'understand-login', decider: 'mock', autoApprove: true },
      {},
    );
    await new Promise<void>((resolveWait) => {
      const check = setInterval(() => {
        if (state.finishedAtMs !== undefined) {
          clearInterval(check);
          resolveWait();
        }
      }, 50);
    });
    expect(state.status).toBe('completed');
    expect(runner.getActiveRunId()).toBeNull();
  }, 20_000);

  it('T25, T26, T27 & T28 E2E: same server and same DB run fix-session (x2) and understand-login (x2) cleanly', async () => {
    const { loadBackendConfig } = await import('../src/config.js');
    const loaded = loadBackendConfig({ PORT: '3199', HOST: '127.0.0.1' });
    expect(loaded.port).toBe(3199);

    // 同一个后端服务 + 同一个 platform.db 连续运行 4 次（T27: fix-session x2, T28: understand-login x2）
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const { server } = createTraceServer(config, {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const runOnSameServer = async (taskId: string, prompt: string) => {
      const startRes = await fetch(`${baseUrl}/api/sessions/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          taskId,
          decider: 'mock',
          autoApprove: true,
        }),
      });
      expect(startRes.status).toBe(202);
      const started = (await startRes.json()) as { runId: string; sessionId: string };
      const sseRes = await fetch(`${baseUrl}/api/sessions/runs/${started.runId}/stream`);
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain('event: run_finished');

      const exportRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(started.sessionId)}/export`);
      expect(exportRes.status).toBe(200);
      return (await exportRes.json()) as {
        callCount: number;
        status: string;
        stopCode?: string;
        events: Array<{ stepIndex: number; lane: string }>;
      };
    };

    try {
      const fix1 = await runOnSameServer('fix-session', '--safe-prefix 第一次独立修复');
      const fix2 = await runOnSameServer('fix-session', '第二次独立修复（同 DB）');
      const login1 = await runOnSameServer('understand-login', '第一次独立理解登录');
      const login2 = await runOnSameServer('understand-login', '第二次独立理解登录（同 DB）');

      expect({ status: fix1.status, stopCode: fix1.stopCode, calls: fix1.callCount }).toEqual({
        status: 'completed',
        stopCode: 'COMPLETED',
        calls: 21,
      });
      expect({ status: fix2.status, stopCode: fix2.stopCode, calls: fix2.callCount }).toEqual({
        status: 'completed',
        stopCode: 'COMPLETED',
        calls: 21,
      });
      expect({ status: login1.status, stopCode: login1.stopCode, calls: login1.callCount }).toEqual({
        status: 'completed',
        stopCode: 'COMPLETED',
        calls: 18,
      });
      expect({ status: login2.status, stopCode: login2.stopCode, calls: login2.callCount }).toEqual({
        status: 'completed',
        stopCode: 'COMPLETED',
        calls: 18,
      });

      const steps = fix2.events.filter((e) => e.lane !== 'input').map((e) => e.stepIndex);
      expect(steps[0]).toBe(1);
      expect(steps[steps.length - 1]).toBe(steps.length);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 45_000);

  it('T34 E2E: independent sessions do not share or mutate each other pending approvals', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { dir, config } = makeTempConfig();
    cleanupDirs.push(dir);
    const { server } = createTraceServer(config, {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const runFix = async (prompt: string, autoApprove: boolean) => {
      const startRes = await fetch(`${baseUrl}/api/sessions/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, taskId: 'fix-session', decider: 'mock', autoApprove }),
      });
      expect(startRes.status).toBe(202);
      const started = (await startRes.json()) as { runId: string; sessionId: string };
      const sseRes = await fetch(`${baseUrl}/api/sessions/runs/${started.runId}/stream`);
      expect(sseRes.status).toBe(200);
      await sseRes.text();
      const exportRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(started.sessionId)}/export`);
      expect(exportRes.status).toBe(200);
      return (await exportRes.json()) as {
        status: string;
        callCount: number;
        relatedApprovalIds?: string[];
      };
    };

    try {
      const sessionA = await runFix('会话A-人工审批', false);
      const sessionB = await runFix('会话B-人工审批', false);
      const sessionC = await runFix('会话C-自动审批', true);

      expect(sessionA.status).toBe('waiting');
      expect(sessionB.status).toBe('waiting');
      expect(sessionC.status).toBe('completed');
      expect(sessionC.callCount).toBe(21);

      const approvalA = sessionA.relatedApprovalIds?.[0];
      const approvalB = sessionB.relatedApprovalIds?.[0];
      const approvalC = sessionC.relatedApprovalIds?.[0];
      expect(approvalA).toBeTruthy();
      expect(approvalB).toBeTruthy();
      expect(approvalC).toBeTruthy();
      expect(new Set([approvalA, approvalB, approvalC]).size).toBe(3);

      // 直接核验数据库：A、B 审批单仍为 pending，未被 C 篡改
      const db = new DatabaseSync(config.dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare('SELECT id, status FROM approvals WHERE id IN (?, ?, ?)')
          .all(approvalA!, approvalB!, approvalC!) as Array<{ id: string; status: string }>;
        const byId = new Map(rows.map((r) => [r.id, r.status]));
        expect(byId.get(approvalA!)).toBe('pending');
        expect(byId.get(approvalB!)).toBe('pending');
        expect(byId.get(approvalC!)).toBe('consumed');
      } finally {
        db.close();
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 45_000);
});
