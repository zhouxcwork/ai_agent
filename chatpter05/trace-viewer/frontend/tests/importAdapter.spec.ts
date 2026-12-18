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

  it('parses guarded_harness JSONL format', () => {
    const jsonl = [
      JSON.stringify({ run_id: 'r1', step: 0, rule: 'run.started', decision: 'ALLOW', timestamp: 1794148222.5, detail: 'start' }),
      JSON.stringify({ run_id: 'r1', step: 1, rule: 'tool.read_file', decision: 'EXECUTED', timestamp: 1794148223.0, detail: 'read a.ts' }),
    ].join('\n');
    const session = parseImportedTraceFile('journal.jsonl', jsonl);
    expect(session.events).toHaveLength(2);
    expect(session.totalDurationMs).toBe(500);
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
