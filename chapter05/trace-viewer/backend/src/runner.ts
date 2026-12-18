import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { CodebaseTraceReader, computeSessionFingerprint } from './aggregator.js';
import type { BackendConfig } from './config.js';
import { sanitizeString, StreamingSanitizer } from './sanitizer.js';
import type { RunRequestInput, TraceSession, TraceStatus } from './types.js';

export interface ActiveRunState {
  runId: string;
  traceId: string;
  status: TraceStatus;
  startedAtMs: number;
  finishedAtMs?: number;
  exitCode?: number | null;
  stopCode?: string;
  error?: string | null;
  liveStreamText: string;
  lastFingerprint: string;
  lastSession: TraceSession | null;
  subscribers: Set<ServerResponse>;
  pollTimer?: NodeJS.Timeout;
  child?: ChildProcess;
}

export interface ValidatedRunParams {
  prompt: string;
  taskId?: string;
  decider: 'mock' | 'real' | 'auto';
  autoApprove: boolean;
}

export class ValidationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function buildCliArgs(
  traceId: string,
  params: ValidatedRunParams,
  workspaceOverride?: string,
): string[] {
  const args = ['--import', 'tsx', 'src/cli.ts'];
  if (workspaceOverride) {
    args.push('--dir', workspaceOverride);
  }
  args.push(
    'agent',
    '--trace-id',
    traceId,
    '--decider',
    params.decider,
    '--event-stream',
    '--fresh-run',
  );
  if (params.taskId) {
    args.push('--task', params.taskId);
  } else {
    // M02：自由问答模式默认限制为只读角色 viewer，禁止修改 codebase/samples 原始样本
    args.push('--no-route', '--roles', 'viewer');
  }
  if (params.autoApprove && params.decider === 'mock') {
    args.push('--auto-approve');
  }
  // R01：用选项终止符隔离用户输入，防止以 `--` 开头的提示词被解析为 CLI 选项
  args.push('--', params.prompt);
  return args;
}

function buildMinimalChildEnv(env: NodeJS.ProcessEnv, dbPath: string): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    PLATFORM_DB_PATH: dbPath,
    TRACE_VIEWER_MANAGED: '1',
    PATH: env.PATH ?? process.env.PATH,
  };
  const allowKeys = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'NODE_ENV',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL',
    'HITL_MODE',
    'HITL_API_KEY',
  ];
  for (const key of allowKeys) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  return childEnv;
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export class SessionRunner {
  private readonly runs = new Map<string, ActiveRunState>();
  private activeRunId: string | null = null;

  constructor(
    private readonly config: BackendConfig,
    private readonly reader: CodebaseTraceReader,
    private readonly spawnFn: typeof spawn = spawn,
  ) {}

  getActiveRunId(): string | null {
    return this.activeRunId;
  }

  validateRunRequest(input: RunRequestInput, hasApiKey: boolean): ValidatedRunParams {
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
      throw new ValidationError(400, 'INVALID_PROMPT', '提示词不能为空');
    }
    if (prompt.length > 4000) {
      throw new ValidationError(400, 'PROMPT_TOO_LONG', '提示词长度不能超过 4000 字符');
    }

    const decider = input.decider ?? 'mock';
    if (decider !== 'mock' && decider !== 'real' && decider !== 'auto') {
      throw new ValidationError(400, 'INVALID_DECIDER', 'decider 必须为 mock、real 或 auto');
    }

    // C04：严格校验 autoApprove 必须为布尔类型
    if (input.autoApprove !== undefined && typeof input.autoApprove !== 'boolean') {
      throw new ValidationError(400, 'INVALID_APPROVAL_OPTIONS', 'autoApprove 必须是布尔类型（true 或 false）');
    }

    // C03：单一权威审批语义校验，拒绝冲突组合
    if (decider === 'real' && input.autoApprove === true) {
      throw new ValidationError(
        400,
        'INVALID_APPROVAL_OPTIONS',
        'decider=real 为人工审批模式，禁止同时开启 autoApprove；如需自动审批请选择 decider=auto',
      );
    }
    if (decider === 'auto' && input.autoApprove === false) {
      throw new ValidationError(
        400,
        'INVALID_APPROVAL_OPTIONS',
        'decider=auto 为自动审批模式，不能同时设置 autoApprove=false',
      );
    }

    const autoApprove = decider === 'auto' ? true : decider === 'mock' ? input.autoApprove === true : false;

    if ((decider === 'real' || decider === 'auto') && !hasApiKey) {
      throw new ValidationError(
        400,
        'MISSING_API_KEY',
        '未配置 DEEPSEEK_API_KEY 环境变量，请配置后重试或切换为 mock 模式',
      );
    }

    const allowedTasks = new Set(this.reader.loadTasks().map((t) => t.taskId));
    const taskId = input.taskId ? input.taskId.trim() : undefined;
    if (taskId && !allowedTasks.has(taskId)) {
      throw new ValidationError(400, 'INVALID_TASK', `不支持的任务 ID：${taskId}`);
    }
    if (decider === 'mock' && !taskId) {
      throw new ValidationError(400, 'TASK_REQUIRED_FOR_MOCK', 'mock 模式必须指定有效任务（如 understand-login）');
    }

    return { prompt, taskId, decider, autoApprove };
  }

  startRun(input: RunRequestInput, env: NodeJS.ProcessEnv = process.env): ActiveRunState {
    if (this.activeRunId) {
      throw new ValidationError(409, 'RUN_ALREADY_ACTIVE', '当前已有运行中的会话，请等待其结束后再启动新会话');
    }
    const hasApiKey = Boolean(env.DEEPSEEK_API_KEY && env.DEEPSEEK_API_KEY.trim().length > 0);
    const params = this.validateRunRequest(input, hasApiKey);

    // B01：预先生成确定性 traceId 并复用为 runId；B02：为任务创建隔离工作副本，永不污染 codebase/samples/
    const traceId = randomUUID();
    const workspaceOverride = this.prepareIsolatedWorkspace(traceId, params.taskId);
    const args = buildCliArgs(traceId, params, workspaceOverride);
    const childEnv = buildMinimalChildEnv(env, this.config.dbPath);

    let child: ChildProcess;
    try {
      child = this.spawnFn(process.execPath, args, {
        cwd: this.config.codebaseDir,
        shell: false,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // M04：子进程同步启动失败时不占用并发锁
      throw new ValidationError(
        500,
        'SPAWN_FAILED',
        `子进程启动失败：${sanitizeString(error instanceof Error ? error.message : String(error))}`,
      );
    }

    const state: ActiveRunState = {
      runId: traceId,
      traceId,
      status: 'running',
      startedAtMs: Date.now(),
      liveStreamText: '',
      lastFingerprint: '',
      lastSession: null,
      subscribers: new Set(),
      child,
    };
    this.runs.set(traceId, state);
    this.activeRunId = traceId;

    const streamSanitizer = new StreamingSanitizer();
    let stderrLineBuf = '';

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLineBuf += chunk.toString('utf8');
      const lines = stderrLineBuf.split('\n');
      stderrLineBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('__TRACE_EVT__:')) continue;
        try {
          const evt = JSON.parse(line.slice('__TRACE_EVT__:'.length)) as {
            type?: string;
            delta?: string;
            result?: { stop?: { code?: string } };
          };
          if (evt.type === 'text_delta' && typeof evt.delta === 'string') {
            const cleanDelta = streamSanitizer.push(evt.delta);
            if (cleanDelta) {
              state.liveStreamText += cleanDelta;
              this.broadcast(state, 'text_delta', { runId: state.runId, delta: cleanDelta });
            }
          } else if (evt.type === 'run_result' && evt.result?.stop?.code) {
            state.stopCode = evt.result.stop.code;
          }
        } catch {
          // ignore malformed event line
        }
      }
    });

    const pollOnce = (): void => {
      const session = this.reader.readLiveSession(traceId, state.status === 'running');
      if (!session) return;
      const fp = computeSessionFingerprint(session);
      if (fp !== state.lastFingerprint) {
        state.lastFingerprint = fp;
        state.lastSession = session;
        this.broadcast(state, 'trace_update', { runId: state.runId, session });
      }
    };

    state.pollTimer = setInterval(pollOnce, this.config.pollIntervalMs);

    const finalize = (exitCode: number | null, spawnError?: string): void => {
      if (state.finishedAtMs !== undefined) return;
      if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = undefined;
      }

      const tail = streamSanitizer.flush();
      if (tail) {
        state.liveStreamText += tail;
        this.broadcast(state, 'text_delta', { runId: state.runId, delta: tail });
      }

      // 结束前强制最后一次三表一致性读取（C04）
      const finalSession = this.reader.readLiveSession(traceId, false);
      if (finalSession) {
        state.lastSession = finalSession;
        state.stopCode = finalSession.stopCode ?? state.stopCode;
      }

      const finalStatus: TraceStatus = spawnError
        ? 'error'
        : finalSession
          ? finalSession.status
          : state.stopCode === 'AWAITING_APPROVAL'
            ? 'waiting'
            : exitCode === 0
              ? 'completed'
              : 'error';

      state.status = finalStatus;
      state.exitCode = exitCode;
      state.error = spawnError ? sanitizeString(spawnError) : exitCode && exitCode !== 0 && finalStatus === 'error'
        ? `子进程退出码 ${exitCode}`
        : null;
      state.finishedAtMs = Date.now();

      if (this.activeRunId === state.runId) {
        this.activeRunId = null;
      }

      if (finalSession) {
        this.broadcast(state, 'trace_update', { runId: state.runId, session: finalSession });
      }
      this.broadcast(state, 'run_finished', {
        runId: state.runId,
        status: finalStatus,
        exitCode,
        stopCode: state.stopCode ?? null,
        session: finalSession,
        error: state.error,
      });

      for (const res of state.subscribers) {
        res.end();
      }
      state.subscribers.clear();

      // 5 分钟终态缓存（防晚订阅丢失 C04）
      setTimeout(() => {
        this.runs.delete(state.runId);
      }, this.config.finishedRunCacheTtlMs).unref();
    };

    child.once('error', (err) => finalize(1, err.message));
    child.once('exit', (code) => finalize(code));

    return state;
  }

  subscribe(runId: string, res: ServerResponse): boolean {
    const state = this.runs.get(runId);
    if (!state) return false;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    // 建连/重连立即推送状态、已累计脱敏文本快照（R03）与最新轨迹快照
    writeSseEvent(res, 'status', {
      runId: state.runId,
      traceId: state.traceId,
      status: state.status,
      liveStreamText: state.liveStreamText,
    });

    const latest = state.lastSession ?? this.reader.readLiveSession(state.traceId, state.status === 'running');
    if (latest) {
      state.lastSession = latest;
      writeSseEvent(res, 'trace_update', { runId: state.runId, session: latest });
    }

    // 若已结束（晚订阅 C04），立即发送 run_finished 后关闭
    if (state.finishedAtMs !== undefined) {
      writeSseEvent(res, 'run_finished', {
        runId: state.runId,
        status: state.status,
        exitCode: state.exitCode ?? 0,
        stopCode: state.stopCode ?? null,
        session: state.lastSession,
        error: state.error ?? null,
      });
      res.end();
      return true;
    }

    state.subscribers.add(res);
    res.on('close', () => {
      state.subscribers.delete(res);
    });
    return true;
  }

  private prepareIsolatedWorkspace(traceId: string, taskId?: string): string | undefined {
    if (!taskId) return undefined;
    const sampleSubdir =
      taskId === 'understand-login'
        ? '1_login_demo'
        : taskId === 'fix-session'
          ? join('2_bug_fix', 'demo-app')
          : null;
    if (!sampleSubdir) {
      throw new ValidationError(500, 'WORKSPACE_PREPARE_FAILED', `未配置任务 ${taskId} 的隔离样本目录`);
    }
    const srcDir = join(this.config.codebaseDir, 'samples', sampleSubdir);
    if (!existsSync(srcDir)) {
      throw new ValidationError(500, 'WORKSPACE_PREPARE_FAILED', `任务样本目录不存在：${sampleSubdir}`);
    }
    const targetDir = join(this.config.codebaseDir, 'workspaces', traceId, taskId);
    mkdirSync(targetDir, { recursive: true });
    cpSync(srcDir, targetDir, {
      recursive: true,
      filter: (src) => !src.includes('node_modules') && !src.endsWith('/artifacts'),
    });
    return targetDir;
  }

  private broadcast(state: ActiveRunState, event: string, data: unknown): void {
    for (const res of state.subscribers) {
      writeSseEvent(res, event, data);
    }
  }
}
