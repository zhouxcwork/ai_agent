import { describe, expect, it } from 'vitest';
import {
  aggregateTraceSession,
  computeSessionFingerprint,
  type RawApprovalRow,
  type RawAuditRow,
  type RawTraceRow,
} from '../src/aggregator.js';

function traceRow(
  rowid: number,
  event_type: string,
  created_at: string,
  payload: Record<string, unknown>,
  trace_id = 'trace-1',
): RawTraceRow {
  return {
    rowid,
    id: `t-${rowid}`,
    trace_id,
    span_id: `s-${rowid}`,
    parent_span_id: null,
    event_type,
    payload_json: JSON.stringify(payload),
    created_at,
  };
}

function auditRow(
  rowid: number,
  tool_call_id: string,
  tool_name: string,
  event_type: string,
  status: string,
  code: string,
  created_at: string,
  latency_ms: number,
  input: Record<string, unknown> = {},
  output: unknown = { ok: true },
  trace_id = 'trace-1',
): RawAuditRow {
  return {
    rowid,
    id: `a-${rowid}`,
    event_type,
    trace_id,
    task_id: 'fix-session',
    tool_call_id,
    tool_name,
    status,
    code,
    input_json: JSON.stringify(input),
    output_json: output === null ? null : JSON.stringify(output),
    latency_ms,
    created_at,
  };
}

describe('aggregateTraceSession (T01-T08, T15, R04)', () => {
  it('T01 & T03 & T04: counts 1 turn, 8 calls, accurate TTFT/generation, and tool-only summary', () => {
    const t0 = Date.parse('2026-10-07T00:05:27.000Z');
    const iso = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', task_id: 'understand-login', prompt: '分析登录链路' }),
      // Model #1: 3400ms total, 1520ms TTFT, 1880ms gen, tool-only (T03 & T04)
      traceRow(2, 'pi.request_start', iso(100), { request_seq: 1, model: 'deepseek-flash', timestamp_ms: t0 + 100 }),
      traceRow(3, 'pi.message_start', iso(1500), { request_seq: 1, role: 'assistant', model: 'deepseek-flash' }),
      traceRow(4, 'pi.first_token', iso(1620), {
        request_seq: 1,
        role: 'assistant',
        first_output_kind: 'toolcall',
        timestamp_ms: t0 + 1620,
      }),
      traceRow(5, 'pi.message_end', iso(3500), {
        request_seq: 1,
        role: 'assistant',
        model: 'deepseek-flash',
        text_preview: '',
        thinking_preview: '',
        tool_calls: [
          { id: 'c1', name: 'repo__list_files', args_preview: '{}' },
          { id: 'c2', name: 'repo__read_file', args_preview: '{"path":"a.ts"}' },
        ],
        usage: { input: 200, output: 188, total: 388, cost_usd: 0.001 },
      }),
      traceRow(6, 'pi.tool_execution_start', iso(3510), { tool_call_id: 'c1', tool_name: 'repo__list_files' }),
      traceRow(7, 'pi.tool_execution_end', iso(3560), { tool_call_id: 'c1', tool_name: 'repo__list_files', is_error: false }),
      traceRow(8, 'tool.completed', iso(3560), { tool_call_id: 'c1', attempts: 1 }),
      traceRow(9, 'pi.tool_execution_start', iso(3520), { tool_call_id: 'c2', tool_name: 'repo__read_file' }),
      traceRow(10, 'pi.tool_execution_end', iso(3600), { tool_call_id: 'c2', tool_name: 'repo__read_file', is_error: false }),
      traceRow(11, 'tool.completed', iso(3600), { tool_call_id: 'c2', attempts: 1 }),
      // Model #2 + 3 tools
      traceRow(12, 'pi.request_start', iso(3650), { request_seq: 2, model: 'deepseek-flash', timestamp_ms: t0 + 3650 }),
      traceRow(13, 'pi.message_end', iso(4050), {
        request_seq: 2,
        role: 'assistant',
        text_preview: '继续检查',
        tool_calls: [
          { id: 'c3', name: 'repo__read_file', args_preview: '{}' },
          { id: 'c4', name: 'repo__read_file', args_preview: '{}' },
          { id: 'c5', name: 'repo__search_code', args_preview: '{}' },
        ],
        usage: { input: 300, output: 50, total: 350, cost_usd: 0.001 },
      }),
      // Model #3 final
      traceRow(14, 'pi.request_start', iso(4500), { request_seq: 3, model: 'deepseek-flash', timestamp_ms: t0 + 4500 }),
      traceRow(15, 'pi.message_end', iso(5000), {
        request_seq: 3,
        role: 'assistant',
        text_preview: '已完成登录链路分析',
        usage: { input: 400, output: 100, total: 500, cost_usd: 0.002 },
      }),
      traceRow(16, 'run.finished', iso(5100), { stop_code: 'COMPLETED', budget: { totalTokens: 1238 } }),
    ];

    const auditRows: RawAuditRow[] = [
      auditRow(1, 'c1', 'repo.list_files', 'tool_execution', 'success', 'OK', iso(3560), 50),
      auditRow(2, 'c2', 'repo.read_file', 'tool_execution', 'success', 'OK', iso(3600), 80),
      auditRow(3, 'c3', 'repo.read_file', 'tool_execution', 'success', 'OK', iso(4150), 40),
      auditRow(4, 'c4', 'repo.read_file', 'tool_execution', 'success', 'OK', iso(4200), 50),
      auditRow(5, 'c5', 'repo.search_code', 'tool_execution', 'success', 'OK', iso(4300), 60),
    ];

    const session = aggregateTraceSession({ traceId: 'trace-1', traceRows, auditRows, approvalRows: [] });
    expect(session.turnCount).toBe(1);
    expect(session.callCount).toBe(8);
    expect(session.totalDurationMs).toBe(5100);
    expect(session.status).toBe('completed');

    const model1 = session.events.find((e) => e.requestSeq === 1)!;
    expect(model1.durationMs).toBe(3400);
    expect(model1.metrics?.ttftMs).toBe(1520);
    expect(model1.metrics?.generationMs).toBe(1880);
    expect(model1.metrics?.tokensPerSec).toBe(100);
    expect(model1.summary).toBe('（仅工具调用）');

    const tool1 = session.events.find((e) => e.id.endsWith(':c1'))!;
    expect(tool1.parentId).toBe(model1.id);
    expect(tool1.inferredParent).toBeUndefined();
  });

  it('T02: parallel tools do not inflate totalDurationMs', () => {
    const t0 = Date.parse('2026-10-07T01:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', prompt: 'parallel' }),
      traceRow(2, 'pi.tool_execution_start', iso(100), { tool_call_id: 'p1', tool_name: 'repo__read_file' }),
      traceRow(3, 'pi.tool_execution_start', iso(100), { tool_call_id: 'p2', tool_name: 'repo__read_file' }),
      traceRow(4, 'pi.tool_execution_end', iso(600), { tool_call_id: 'p1', tool_name: 'repo__read_file' }),
      traceRow(5, 'pi.tool_execution_end', iso(600), { tool_call_id: 'p2', tool_name: 'repo__read_file' }),
      traceRow(6, 'run.finished', iso(700), { stop_code: 'COMPLETED' }),
    ];
    const auditRows: RawAuditRow[] = [
      auditRow(1, 'p1', 'repo.read_file', 'tool_execution', 'success', 'OK', iso(600), 500),
      auditRow(2, 'p2', 'repo.read_file', 'tool_execution', 'success', 'OK', iso(600), 500),
    ];
    const session = aggregateTraceSession({ traceId: 't-par', traceRows, auditRows, approvalRows: [] });
    expect(session.totalDurationMs).toBe(700);
  });

  it('T05 & T06 & T15: deduplicates mock script step, separates approval from tool execution, handles reused approval', () => {
    const t0 = Date.parse('2026-10-07T02:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'mock', task_id: 'fix-session', prompt: 'fix' }),
      traceRow(2, 'script.step', iso(10), { step: 1, text: '先跑测试' }),
      traceRow(3, 'script.decision_text', iso(10), { step: 1, text: '先跑测试' }),
      traceRow(4, 'tool.approval_requested', iso(20), { tool_call_id: 'm1', tool_name: 'repo__run_test', approval_id: 'app-1' }),
      traceRow(5, 'tool.approval_auto', iso(22), { approval_id: 'app-1', decided_by: 'auto' }),
      traceRow(6, 'tool.approval_reused', iso(600), { tool_call_id: 'm2', tool_name: 'repo__apply_patch', approval_id: 'ext-app-9' }),
      traceRow(7, 'run.finished', iso(700), { stop_code: 'COMPLETED' }),
    ];
    const auditRows: RawAuditRow[] = [
      auditRow(1, 'm1', 'repo.run_test', 'policy_decision', 'confirm', 'APPROVAL_REQUIRED', iso(20), 0),
      auditRow(2, 'm1', 'repo.run_test', 'tool_execution', 'success', 'OK', iso(520), 500),
    ];
    const approvalRows: RawApprovalRow[] = [
      {
        rowid: 1,
        id: 'app-1',
        trace_id: 't-mock',
        tool_call_id: 'm1',
        tool_name: 'repo.run_test',
        status: 'consumed',
        decided_by: 'auto',
        created_at: iso(20),
        decided_at: iso(22),
        consumed_at: iso(520),
        error_code: null,
      },
    ];
    const externalApprovals = new Map<string, RawApprovalRow>([
      [
        'ext-app-9',
        {
          rowid: 9,
          id: 'ext-app-9',
          trace_id: 'prev-trace',
          tool_call_id: 'm2',
          tool_name: 'repo.apply_patch',
          status: 'approved',
          decided_by: 'zxc',
          created_at: iso(0),
          decided_at: iso(5),
          consumed_at: null,
          error_code: null,
        },
      ],
    ]);

    const session = aggregateTraceSession({
      traceId: 't-mock',
      traceRows,
      auditRows,
      approvalRows,
      externalApprovals,
    });
    const modelEvents = session.events.filter((e) => e.lane === 'model');
    const toolEvents = session.events.filter((e) => e.lane === 'tool');
    const approvalEvents = session.events.filter((e) => e.name === 'approval.gate');

    expect(modelEvents).toHaveLength(1);
    expect(modelEvents[0].simulated).toBe(true);
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0].durationMs).toBe(500);
    expect(session.callCount).toBe(2);
    expect(approvalEvents).toHaveLength(2);
    expect(approvalEvents.every((a) => a.status === 'completed')).toBe(true);
    expect(session.relatedApprovalIds).toContain('ext-app-9');
  });

  it('T07: maps AWAITING_APPROVAL stop_code to waiting status', () => {
    const t0 = Date.parse('2026-10-07T03:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'mock', prompt: 'fix' }),
      traceRow(2, 'run.finished', iso(100), { stop_code: 'AWAITING_APPROVAL' }),
    ];
    const session = aggregateTraceSession({ traceId: 't-wait', traceRows, auditRows: [], approvalRows: [] });
    expect(session.status).toBe('waiting');
  });

  it('T08: handles legacy platform.db records without request_start, text_preview, or usage', () => {
    const t0 = Date.parse('2026-10-07T04:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', prompt: 'legacy' }),
      traceRow(2, 'pi.message_start', iso(10), { type: 'message_start' }),
      traceRow(3, 'pi.message_end', iso(150), { role: 'assistant' }),
      traceRow(4, 'run.finished', iso(200), { stop_code: 'COMPLETED' }),
    ];
    const session = aggregateTraceSession({ traceId: 't-legacy', traceRows, auditRows: [], approvalRows: [] });
    const model = session.events.find((e) => e.lane === 'model')!;
    expect(model).toBeDefined();
    expect(model.summary).toBe('（历史记录未采集正文）');
    expect(model.metrics?.ttftMs).toBeUndefined();
    expect(model.metrics?.totalTokens).toBeUndefined();
    expect(model.metrics?.estimated).toBe(true);
  });

  it('R04: computeSessionFingerprint ignores snapshotAtMs and running duration changes', () => {
    const t0 = Date.parse('2026-10-07T05:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', prompt: 'live' }),
      traceRow(2, 'pi.request_start', iso(50), { request_seq: 1, model: 'deepseek-flash', timestamp_ms: t0 + 50 }),
    ];
    const s1 = aggregateTraceSession({
      traceId: 't-fp',
      traceRows,
      auditRows: [],
      approvalRows: [],
      isActiveRun: true,
      snapshotAtMs: t0 + 200,
    });
    const s2 = aggregateTraceSession({
      traceId: 't-fp',
      traceRows,
      auditRows: [],
      approvalRows: [],
      isActiveRun: true,
      snapshotAtMs: t0 + 900,
    });
    expect(s1.totalDurationMs).not.toBe(s2.totalDurationMs);
    expect(computeSessionFingerprint(s1)).toBe(computeSessionFingerprint(s2));
  });

  it('T18 & T19: stepIndex increments monotonically in time order and same-ms mock tools bind exact parent', () => {
    const iso = '2026-10-07T06:00:00.000Z';
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso, { decider: 'mock', task_id: 'understand-login', prompt: 'p' }),
      traceRow(2, 'script.step', iso, { step: 1, text: '步骤1' }),
      traceRow(3, 'script.step', iso, { step: 2, text: '步骤2' }),
      traceRow(4, 'script.step', iso, { step: 3, text: '步骤3' }),
      traceRow(5, 'run.finished', iso, { stop_code: 'COMPLETED' }),
    ];
    const auditRows: RawAuditRow[] = [
      auditRow(1, 'mock:understand-login:0:0', 'repo.search_code', 'tool_execution', 'success', 'OK', iso, 0),
      auditRow(2, 'mock:understand-login:1:0', 'repo.read_directory', 'tool_execution', 'success', 'OK', iso, 0),
    ];
    const session = aggregateTraceSession({ traceId: 't-same-ms', traceRows, auditRows, approvalRows: [] });

    // T18: 非输入事件 stepIndex 严格按 1,2,3,4,5 连续递增
    const nonInputSteps = session.events.filter((e) => e.lane !== 'input').map((e) => e.stepIndex);
    expect(nonInputSteps).toEqual([1, 2, 3, 4, 5]);

    // T19: mock:understand-login:1:0 精确绑定到 script:2，不串到 script:3
    const readDir = session.events.find((e) => e.name === 'repo.read_directory')!;
    expect(readDir.parentId).toBe('t-same-ms:script:2');
    expect(readDir.inferredParent).toBeUndefined();
  });

  it('T22: marks session as error when final model message ended with stop_reason=error', () => {
    const t0 = Date.parse('2026-10-07T07:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', prompt: 'hello' }),
      traceRow(2, 'pi.request_start', iso(10), { request_seq: 1, model: 'deepseek-flash', timestamp_ms: t0 + 10 }),
      traceRow(3, 'pi.message_end', iso(120), { request_seq: 1, role: 'assistant', stop_reason: 'error' }),
      traceRow(4, 'run.finished', iso(130), { stop_code: 'COMPLETED' }),
    ];
    const session = aggregateTraceSession({ traceId: 't-err', traceRows, auditRows: [], approvalRows: [] });
    expect(session.status).toBe('error');
    expect(session.events.find((e) => e.lane === 'model')?.status).toBe('error');
  });

  it('T33: policy-denied tool is marked executed=false and excluded from callCount', () => {
    const t0 = Date.parse('2026-10-07T08:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', prompt: 'test deny' }),
      traceRow(2, 'pi.request_start', iso(10), { request_seq: 1, model: 'deepseek-flash', timestamp_ms: t0 + 10 }),
      traceRow(3, 'pi.message_end', iso(100), { request_seq: 1, role: 'assistant', text_preview: 'try tools' }),
      traceRow(4, 'run.finished', iso(200), { stop_code: 'COMPLETED' }),
    ];
    const auditRows: RawAuditRow[] = [
      auditRow(1, 'tc-ok', 'repo.read_file', 'tool_execution', 'success', 'OK', iso(130), 20),
      auditRow(2, 'tc-deny', 'repo.write_file', 'policy_decision', 'deny', 'PERMISSION_DENIED', iso(150), 0),
    ];
    const session = aggregateTraceSession({ traceId: 't-deny', traceRows, auditRows, approvalRows: [] });
    const denied = session.events.find((e) => e.name === 'repo.write_file')!;
    const okTool = session.events.find((e) => e.name === 'repo.read_file')!;
    expect(denied.executed).toBe(false);
    expect(denied.status).toBe('error');
    expect(okTool.executed).toBe(true);
    // 1 次模型 + 1 次实际执行的工具 = 2（策略拒绝不计入实际调用次数）
    expect(session.callCount).toBe(2);
  });

  it('dynamically computes turnCount across multi-turn user inputs while ignoring system followups', () => {
    const t0 = Date.parse('2026-10-07T09:00:00.000Z');
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const traceRows: RawTraceRow[] = [
      traceRow(1, 'run.started', iso(0), { decider: 'real', prompt: '第 1 轮问题' }),
      traceRow(2, 'pi.message_end', iso(5), { role: 'user', text_preview: '第 1 轮问题' }),
      traceRow(3, 'pi.request_start', iso(10), { request_seq: 1, model: 'deepseek-flash', timestamp_ms: t0 + 10 }),
      traceRow(4, 'pi.message_end', iso(100), { request_seq: 1, role: 'assistant', text_preview: '第 1 轮回复' }),
      // 系统自动追问不计为用户轮次
      traceRow(5, 'run.followup_injected', iso(120), { missing: ['缺少测试'] }),
      traceRow(6, 'pi.message_end', iso(125), { role: 'user', text_preview: '系统追问' }),
      // 真实第 2 轮用户输入
      traceRow(7, 'run.user_input', iso(200), { prompt: '第 2 轮追问' }),
      traceRow(8, 'pi.request_start', iso(210), { request_seq: 2, model: 'deepseek-flash', timestamp_ms: t0 + 210 }),
      traceRow(9, 'pi.message_end', iso(320), { request_seq: 2, role: 'assistant', text_preview: '第 2 轮回复' }),
      traceRow(10, 'run.finished', iso(350), { stop_code: 'COMPLETED' }),
    ];
    const session = aggregateTraceSession({ traceId: 't-multi-turn', traceRows, auditRows: [], approvalRows: [] });
    expect(session.turnCount).toBe(2);
    const modelEvents = session.events.filter((e) => e.lane === 'model');
    expect(modelEvents.map((e) => e.turnIndex)).toEqual([1, 2]);
    expect(modelEvents.map((e) => e.stepIndex)).toEqual([1, 1]);
  });
});
