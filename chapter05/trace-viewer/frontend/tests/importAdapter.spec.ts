import { describe, expect, it } from 'vitest';
import { parseImportedTraceFile } from '@/adapters/importAdapter';

describe('importAdapter (M08, T11)', () => {
  it('parses standard TraceSession JSON and preserves raw HTML strings safely', () => {
    const payload = JSON.stringify({
      id: 'live:abc',
      rawTraceId: 'abc',
      title: '<img src=x onerror=alert(1)>',
      startedAtMs: 1000,
      endedAtMs: 2000,
      totalDurationMs: 1000,
      turnCount: 1,
      callCount: 1,
      events: [
        {
          id: 'e1',
          seq: 1,
          turnIndex: 1,
          stepIndex: 1,
          lane: 'model',
          actor: 'assistant',
          name: 'deepseek-flash',
          status: 'completed',
          startTimeMs: 1000,
          endTimeMs: 2000,
          durationMs: 1000,
          summary: '<script>alert(1)</script>',
          raw: { html: '<b>bold</b>' },
        },
      ],
    });
    const session = parseImportedTraceFile('test.json', payload);
    expect(session.id).toBe('import:abc');
    expect(session.source).toBe('imported');
    expect(session.events[0].summary).toBe('<script>alert(1)</script>');
  });

  it('parses guarded_harness JSONL format, classifies sandbox denials accurately, and marks missing duration unknown', () => {
    const jsonl = [
      JSON.stringify({ run_id: 'r1', step: 0, rule: 'run.started', decision: 'ALLOW', timestamp: 1794148222.5, detail: 'start' }),
      JSON.stringify({ run_id: 'r1', step: 1, rule: 'tool.read_file', decision: 'EXECUTED', timestamp: 1794148223.0, duration_ms: 42, detail: 'read a.ts' }),
      JSON.stringify({ run_id: 'r1', step: 2, rule: 'sandbox.path_escape', decision: 'DENY', timestamp: 1794148223.2, detail: 'blocked ../etc/passwd' }),
      JSON.stringify({ run_id: 'r1', step: 3, rule: 'sandbox.command_denied', status: 'denied', timestamp: 1794148223.4, detail: 'rm -rf not allowed' }),
    ].join('\n');
    const session = parseImportedTraceFile('journal.jsonl', jsonl);
    expect(session.events).toHaveLength(4);
    expect(session.callCount).toBe(1); // 仅统计实际执行的 tool.read_file，两条沙箱拒绝不计入

    const readEvt = session.events.find((e) => e.name === 'tool.read_file')!;
    expect(readEvt.lane).toBe('tool');
    expect(readEvt.executed).toBe(true);
    expect(readEvt.durationMs).toBe(42);
    expect(readEvt.endTimeMs).toBe(readEvt.startTimeMs + 42);

    const denyEvts = session.events.filter((e) => e.name.startsWith('sandbox.'));
    expect(denyEvts).toHaveLength(2);
    for (const d of denyEvts) {
      expect(d.lane).toBe('tool');
      expect(d.status).toBe('error');
      expect(d.executed).toBe(false);
      // 原始 JSONL 未提供耗时，endTimeMs 为 null（界面展示"未知"而非 0ms）
      expect(d.endTimeMs).toBeNull();
    }
  });

  it('T20: sanitizes nested secrets and absolute paths on import and offline re-export', () => {
    const raw = JSON.stringify({
      id: 'raw-1',
      rawTraceId: 'raw-1',
      title: 'secret in /Users/alice/work/app',
      startedAtMs: 1000,
      endedAtMs: 2000,
      totalDurationMs: 1000,
      turnCount: 1,
      callCount: 1,
      events: [
        {
          id: 'e1',
          seq: 1,
          turnIndex: 1,
          stepIndex: 1,
          lane: 'model',
          actor: 'assistant',
          name: 'deepseek-flash',
          status: 'completed',
          startTimeMs: 1000,
          endTimeMs: 2000,
          durationMs: 1000,
          summary: 'token sk-abcdef1234567890',
          raw: { api_key: 'FAKE_TEST_SECRET_VALUE', path: '/Users/alice/secret.env' },
        },
      ],
    });
    const imported = parseImportedTraceFile('leak.json', raw);
    const dumped = JSON.stringify(imported);
    expect(dumped).not.toContain('FAKE_TEST_SECRET_VALUE');
    expect(dumped).not.toContain('sk-abcdef1234567890');
    expect(dumped).not.toContain('/Users/alice');
  });

  it('rejects empty or invalid files', () => {
    expect(() => parseImportedTraceFile('empty.json', '   ')).toThrow('导入文件为空');
    expect(() => parseImportedTraceFile('bad.json', 'not-json')).toThrow();
  });
});
