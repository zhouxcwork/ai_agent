import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeString, sanitizeValue } from './sanitizer.js';
import type {
  ConversationMessage,
  DeciderKind,
  FirstOutputKind,
  TaskOption,
  TraceEvent,
  TraceMetrics,
  TraceSession,
  TraceStatus,
  TraceSummary,
} from './types.js';

export interface RawTraceRow {
  rowid: number;
  id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  event_type: string;
  payload_json: string;
  created_at: string;
}

export interface RawAuditRow {
  rowid: number;
  id: string;
  event_type: string;
  trace_id: string;
  task_id: string;
  tool_call_id: string;
  tool_name: string;
  status: string;
  code: string;
  input_json: string;
  output_json: string | null;
  latency_ms: number;
  created_at: string;
}

export interface RawApprovalRow {
  rowid: number;
  id: string;
  trace_id: string;
  tool_call_id: string;
  tool_name: string;
  status: string;
  decided_by: string | null;
  created_at: string;
  decided_at: string | null;
  consumed_at: string | null;
  error_code: string | null;
}

function parseJsonSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw };
  }
}

function parseTs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function clipOneLine(text: string, maxLen = 120): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > maxLen ? `${single.slice(0, maxLen)}…` : single;
}

function summarizeToolResult(outputJson: string | null, code: string): string {
  if (!outputJson) return code;
  const parsed = parseJsonSafe(outputJson);
  if (typeof parsed.message === 'string') return clipOneLine(parsed.message, 90);
  if (typeof parsed.path === 'string') return `${parsed.path} (${code})`;
  if (typeof parsed.exitCode === 'number') return `exit=${parsed.exitCode} (${code})`;
  if (typeof parsed.data === 'string') return clipOneLine(parsed.data, 90);
  return clipOneLine(JSON.stringify(parsed), 90);
}

function mapStopCodeToStatus(stopCode: string | undefined, isRunning: boolean): TraceStatus {
  if (isRunning && !stopCode) return 'running';
  if (stopCode === 'COMPLETED') return 'completed';
  if (stopCode === 'AWAITING_APPROVAL') return 'waiting';
  if (!stopCode) return 'error';
  return 'error';
}

function mapApprovalStatus(row: RawApprovalRow | undefined): TraceStatus {
  if (!row) return 'waiting';
  if (row.status === 'pending' && !row.decided_at) return 'waiting';
  if (row.status === 'approved' || row.status === 'consumed') return 'completed';
  return 'error';
}

export interface AggregateOptions {
  traceId: string;
  traceRows: RawTraceRow[];
  auditRows: RawAuditRow[];
  approvalRows: RawApprovalRow[];
  externalApprovals?: Map<string, RawApprovalRow>;
  isActiveRun?: boolean;
  snapshotAtMs?: number;
}

/**
 * 纯函数三表聚合器：将 trace_events + audit_records + approvals 聚合为统一 TraceSession。
 * 严格遵循 docs/design/03-data-model-design.md 与 V2 评审边界（B02、C01、C02、M01-M05、R02、R05）。
 */
export function aggregateTraceSession(opts: AggregateOptions): TraceSession {
  const { traceId, traceRows, auditRows, approvalRows, externalApprovals, isActiveRun = false } = opts;
  const snapshotAtMs = opts.snapshotAtMs ?? Date.now();

  const sortedTraces = [...traceRows].sort(
    (a, b) => parseTs(a.created_at) - parseTs(b.created_at) || a.rowid - b.rowid,
  );
  const sortedAudits = [...auditRows].sort(
    (a, b) => parseTs(a.created_at) - parseTs(b.created_at) || a.rowid - b.rowid,
  );

  const approvalsById = new Map<string, RawApprovalRow>();
  const approvalsByCallId = new Map<string, RawApprovalRow>();
  for (const row of approvalRows) {
    approvalsById.set(row.id, row);
    approvalsByCallId.set(row.tool_call_id, row);
  }
  if (externalApprovals) {
    for (const [id, row] of externalApprovals.entries()) {
      if (!approvalsById.has(id)) approvalsById.set(id, row);
    }
  }

  const runStartedRow = sortedTraces.find((r) => r.event_type === 'run.started');
  const runFinishedRow = [...sortedTraces].reverse().find((r) => r.event_type === 'run.finished');
  const startedPayload = parseJsonSafe(runStartedRow?.payload_json);
  const finishedPayload = parseJsonSafe(runFinishedRow?.payload_json);

  const rawPrompt = typeof startedPayload.prompt === 'string' ? startedPayload.prompt : '';
  const cleanPrompt = sanitizeString(rawPrompt);
  const taskId = typeof startedPayload.task_id === 'string' ? startedPayload.task_id : null;
  const deciderRaw = typeof startedPayload.decider === 'string' ? startedPayload.decider : 'unknown';
  const decider: DeciderKind =
    deciderRaw === 'real' || deciderRaw === 'auto' || deciderRaw === 'mock' ? deciderRaw : 'unknown';
  const stopCode = typeof finishedPayload.stop_code === 'string' ? finishedPayload.stop_code : undefined;

  const events: TraceEvent[] = [];
  const messages: ConversationMessage[] = [];
  const relatedApprovalIds = new Set<string>();
  let seqCounter = 0;
  let stepCounter = 0;
  let turnIndex = 1; // 外部用户输入轮次（C01：单次 CLI 运行为第 1 轮）
  let agentTurnCount = 0;

  // 1. 用户输入节点
  const firstEventTs = parseTs(runStartedRow?.created_at ?? sortedTraces[0]?.created_at ?? sortedAudits[0]?.created_at);
  if (runStartedRow || cleanPrompt) {
    const startMs = parseTs(runStartedRow?.created_at) || firstEventTs;
    const inputId = `${traceId}:input:0`;
    events.push({
      id: inputId,
      seq: ++seqCounter,
      turnIndex,
      stepIndex: 0,
      lane: 'input',
      actor: 'user',
      name: 'user.prompt',
      status: 'completed',
      startTimeMs: startMs,
      endTimeMs: startMs,
      durationMs: 0,
      summary: clipOneLine(cleanPrompt || (taskId ? `任务：${taskId}` : '用户输入')),
      inputPreview: cleanPrompt,
      raw: sanitizeValue(startedPayload),
    });
    messages.push({
      id: `msg:${inputId}`,
      role: 'user',
      turnIndex,
      timestampMs: startMs,
      content: cleanPrompt || (taskId ? `任务：${taskId}` : '用户输入'),
      linkedEventId: inputId,
    });
  }

  // 2. 构建模型调用（支持新版 pi.request_start + 旧库兼容 M03）
  interface PendingModelReq {
    requestSeq: number;
    requestStartMs: number;
    messageStartMs?: number;
    firstTokenMs?: number;
    firstOutputKind?: FirstOutputKind;
    model?: string;
    estimated: boolean;
  }
  const reqBySeq = new Map<number, PendingModelReq>();
  const openAnonStarts: PendingModelReq[] = [];
  let autoReqSeq = 0;
  const toolCallToModelEventId = new Map<string, string>();
  const modelEventsTimeline: Array<{ id: string; startTimeMs: number }> = [];

  // Mock 脚本步去重（M04：同一步 script.step 与 script.decision_text 合并为一个模拟节点）
  const seenScriptSteps = new Set<number>();

  // 工具执行起止事件索引
  const toolStartByCallId = new Map<string, RawTraceRow>();
  const toolEndByCallId = new Map<string, RawTraceRow>();
  const toolAttemptsByCallId = new Map<string, number>();
  let seenPiUserMessages = 0;
  let pendingFollowupCount = 0;

  for (const row of sortedTraces) {
    const payload = parseJsonSafe(row.payload_json);
    const ts = parseTs(row.created_at);

    if (row.event_type === 'pi.turn_end') {
      agentTurnCount += 1;
      continue;
    }

    if (row.event_type === 'run.user_input') {
      turnIndex += 1;
      const text = sanitizeString(typeof payload.prompt === 'string' ? payload.prompt : String(payload.text ?? ''));
      const id = `${traceId}:input:${turnIndex}:${row.rowid}`;
      events.push({
        id,
        seq: ++seqCounter,
        turnIndex,
        stepIndex: 0,
        lane: 'input',
        actor: 'user',
        name: `第 ${turnIndex} 轮用户输入`,
        status: 'completed',
        startTimeMs: ts,
        endTimeMs: ts,
        durationMs: 0,
        summary: clipOneLine(text || `第 ${turnIndex} 轮用户输入`),
        inputPreview: text,
        raw: sanitizeValue(payload),
      });
      messages.push({
        id: `msg:${id}`,
        role: 'user',
        turnIndex,
        timestampMs: ts,
        content: text || `第 ${turnIndex} 轮用户输入`,
        linkedEventId: id,
      });
      continue;
    }

    if (row.event_type === 'run.followup_injected') {
      pendingFollowupCount += 1;
      const missing = Array.isArray(payload.missing) ? payload.missing.map(String).join('；') : '';
      const id = `${traceId}:followup:${row.rowid}`;
      events.push({
        id,
        seq: ++seqCounter,
        turnIndex, // C01：程序自动注入提示不递增用户轮次
        stepIndex: 0,
        lane: 'input',
        actor: 'system',
        name: 'system.followup',
        status: 'completed',
        startTimeMs: ts,
        endTimeMs: ts,
        durationMs: 0,
        summary: clipOneLine(`交付物补齐提示：${missing || '继续补齐'}`),
        inputPreview: sanitizeString(missing),
        raw: sanitizeValue(payload),
      });
      continue;
    }

    if (row.event_type === 'pi.request_start') {
      const rSeq = typeof payload.request_seq === 'number' ? payload.request_seq : ++autoReqSeq;
      autoReqSeq = Math.max(autoReqSeq, rSeq);
      const startMs = typeof payload.timestamp_ms === 'number' ? payload.timestamp_ms : ts;
      reqBySeq.set(rSeq, {
        requestSeq: rSeq,
        requestStartMs: startMs,
        model: typeof payload.model === 'string' ? payload.model : undefined,
        estimated: false,
      });
      continue;
    }

    if (row.event_type === 'pi.message_start') {
      const role = typeof payload.role === 'string' ? payload.role : undefined;
      const rSeq = typeof payload.request_seq === 'number' ? payload.request_seq : undefined;
      if (rSeq !== undefined && reqBySeq.has(rSeq)) {
        const req = reqBySeq.get(rSeq)!;
        req.messageStartMs = ts;
        if (!req.model && typeof payload.model === 'string') req.model = payload.model;
      } else if (role === undefined || role === 'assistant') {
        // M03 旧版历史库兼容：无 pi.request_start，先暂存，待 message_end.role === 'assistant' 确认
        openAnonStarts.push({
          requestSeq: ++autoReqSeq,
          requestStartMs: ts,
          messageStartMs: ts,
          model: typeof payload.model === 'string' ? payload.model : undefined,
          estimated: true,
        });
      }
      continue;
    }

    if (row.event_type === 'pi.first_token') {
      const rSeq = typeof payload.request_seq === 'number' ? payload.request_seq : undefined;
      const target =
        (rSeq !== undefined ? reqBySeq.get(rSeq) : undefined) ?? openAnonStarts[openAnonStarts.length - 1];
      if (target && target.firstTokenMs === undefined) {
        target.firstTokenMs = typeof payload.timestamp_ms === 'number' ? payload.timestamp_ms : ts;
        const kind = payload.first_output_kind;
        if (kind === 'text' || kind === 'thinking' || kind === 'toolcall') {
          target.firstOutputKind = kind;
        }
      }
      continue;
    }

    if (row.event_type === 'pi.message_end') {
      if (payload.role === 'user') {
        if (payload.request_seq === undefined && openAnonStarts.length > 0) {
          openAnonStarts.shift();
        }
        if (pendingFollowupCount > 0) {
          pendingFollowupCount -= 1;
        } else {
          seenPiUserMessages += 1;
          if (seenPiUserMessages > 1) {
            turnIndex += 1;
            const text = sanitizeString(typeof payload.text_preview === 'string' ? payload.text_preview : '');
            const id = `${traceId}:input:${turnIndex}:${row.rowid}`;
            events.push({
              id,
              seq: ++seqCounter,
              turnIndex,
              stepIndex: 0,
              lane: 'input',
              actor: 'user',
              name: `第 ${turnIndex} 轮用户输入`,
              status: 'completed',
              startTimeMs: ts,
              endTimeMs: ts,
              durationMs: 0,
              summary: clipOneLine(text || `第 ${turnIndex} 轮用户输入`),
              inputPreview: text || undefined,
              raw: sanitizeValue(payload),
            });
            messages.push({
              id: `msg:${id}`,
              role: 'user',
              turnIndex,
              timestampMs: ts,
              content: text || `第 ${turnIndex} 轮用户输入`,
              linkedEventId: id,
            });
          }
        }
        continue;
      }
      if (payload.role !== 'assistant') {
        // 旧库兼容：若非 assistant 的 message_end 弹出最早匿名 start
        if (payload.request_seq === undefined && openAnonStarts.length > 0) {
          openAnonStarts.shift();
        }
        continue;
      }
      const rSeq = typeof payload.request_seq === 'number' ? payload.request_seq : undefined;
      let pending = rSeq !== undefined ? reqBySeq.get(rSeq) : undefined;
      if (pending && rSeq !== undefined) {
        reqBySeq.delete(rSeq);
      } else if (openAnonStarts.length > 0) {
        pending = openAnonStarts.shift();
      } else {
        pending = {
          requestSeq: ++autoReqSeq,
          requestStartMs: ts,
          estimated: true,
        };
      }

      const startMs = pending!.requestStartMs;
      const endMs = Math.max(ts, startMs);
      const durationMs = Math.max(0, endMs - startMs);
      const ttftMs =
        pending!.firstTokenMs !== undefined ? Math.max(0, pending!.firstTokenMs - startMs) : undefined;
      const generationMs =
        pending!.firstTokenMs !== undefined ? Math.max(0, endMs - pending!.firstTokenMs) : undefined;

      const usageRaw =
        payload.usage && typeof payload.usage === 'object'
          ? (payload.usage as Record<string, unknown>)
          : undefined;
      const promptTokens = typeof usageRaw?.input === 'number' ? usageRaw.input : undefined;
      const completionTokens = typeof usageRaw?.output === 'number' ? usageRaw.output : undefined;
      const totalTokens = typeof usageRaw?.total === 'number' ? usageRaw.total : undefined;
      const costUsd = typeof usageRaw?.cost_usd === 'number' ? usageRaw.cost_usd : undefined;
      const tokensPerSec =
        generationMs !== undefined && generationMs > 0 && completionTokens !== undefined
          ? Number(((completionTokens * 1000) / generationMs).toFixed(1))
          : undefined;

      const textPreview = typeof payload.text_preview === 'string' ? sanitizeString(payload.text_preview) : '';
      const thinkingPreview =
        typeof payload.thinking_preview === 'string' ? sanitizeString(payload.thinking_preview) : '';
      const toolCalls = Array.isArray(payload.tool_calls)
        ? (payload.tool_calls as Array<{ id?: string; name?: string; args_preview?: string }>)
        : [];
      const hasLegacyMissingBody =
        payload.text_preview === undefined && payload.tool_calls === undefined && payload.usage === undefined;

      let summary = '';
      if (textPreview) {
        summary = clipOneLine(textPreview);
      } else if (toolCalls.length > 0) {
        summary = '（仅工具调用）';
      } else if (thinkingPreview) {
        summary = clipOneLine(thinkingPreview);
      } else if (hasLegacyMissingBody) {
        summary = '（历史记录未采集正文）';
      } else {
        summary = '（空响应）';
      }

      const modelName =
        typeof payload.model === 'string' && payload.model
          ? payload.model
          : pending!.model ?? 'assistant';
      const eventId = `${traceId}:model:${pending!.requestSeq}`;
      const metrics: TraceMetrics = {
        promptTokens,
        completionTokens,
        totalTokens,
        costUsd,
        ttftMs,
        generationMs,
        tokensPerSec,
        firstOutputKind: pending!.firstOutputKind,
        estimated: pending!.estimated || undefined,
      };

      for (const tc of toolCalls) {
        if (tc.id) toolCallToModelEventId.set(tc.id, eventId);
      }

      events.push({
        id: eventId,
        seq: ++seqCounter,
        requestSeq: pending!.requestSeq,
        turnIndex,
        stepIndex: ++stepCounter,
        lane: 'model',
        actor: 'assistant',
        name: modelName,
        status: payload.stop_reason === 'error' ? 'error' : 'completed',
        startTimeMs: startMs,
        endTimeMs: endMs,
        durationMs,
        summary,
        thinking: thinkingPreview || undefined,
        outputPreview:
          textPreview ||
          (toolCalls.length > 0
            ? toolCalls.map((c) => `${c.name ?? 'tool'}(${c.args_preview ?? ''})`).join('\n')
            : undefined),
        metrics,
        raw: sanitizeValue(payload),
      });
      modelEventsTimeline.push({ id: eventId, startTimeMs: startMs });

      if (textPreview || thinkingPreview) {
        messages.push({
          id: `msg:${eventId}`,
          role: 'assistant',
          turnIndex,
          timestampMs: endMs,
          content: textPreview || '（仅工具调用）',
          thinking: thinkingPreview || undefined,
          linkedEventId: eventId,
        });
      }
      continue;
    }

    // Mock 离线脚本步骤（M04：同一步 script.step 与 script.decision_text 合并去重）
    if (row.event_type === 'script.step' || row.event_type === 'script.decision_text') {
      const stepNum = typeof payload.step === 'number' ? payload.step : row.rowid;
      if (seenScriptSteps.has(stepNum)) continue;
      seenScriptSteps.add(stepNum);
      const text = typeof payload.text === 'string' ? sanitizeString(payload.text) : `脚本步骤 #${stepNum}`;
      const eventId = `${traceId}:script:${stepNum}`;
      events.push({
        id: eventId,
        seq: ++seqCounter,
        requestSeq: ++autoReqSeq,
        turnIndex, // C01：不递增外部用户输入轮次
        stepIndex: ++stepCounter,
        lane: 'model',
        actor: 'assistant',
        name: 'mock-script',
        status: 'completed',
        simulated: true,
        startTimeMs: ts,
        endTimeMs: ts,
        durationMs: 0,
        summary: clipOneLine(text),
        outputPreview: text,
        metrics: { estimated: true },
        raw: sanitizeValue(payload),
      });
      modelEventsTimeline.push({ id: eventId, startTimeMs: ts });
      messages.push({
        id: `msg:${eventId}`,
        role: 'assistant',
        turnIndex,
        timestampMs: ts,
        content: text,
        linkedEventId: eventId,
      });
      continue;
    }

    if (row.event_type === 'pi.tool_execution_start' && typeof payload.tool_call_id === 'string') {
      toolStartByCallId.set(payload.tool_call_id, row);
      continue;
    }

    if (row.event_type === 'pi.tool_execution_end' && typeof payload.tool_call_id === 'string') {
      toolEndByCallId.set(payload.tool_call_id, row);
      continue;
    }

    if (
      (row.event_type === 'tool.completed' || row.event_type === 'tool.failed') &&
      typeof payload.tool_call_id === 'string' &&
      typeof payload.attempts === 'number'
    ) {
      toolAttemptsByCallId.set(payload.tool_call_id, payload.attempts);
      continue;
    }

    // 审批事件（含跨运行审批复用 R02）
    if (
      row.event_type === 'tool.approval_requested' ||
      row.event_type === 'tool.approval_auto' ||
      row.event_type === 'tool.approval_reused'
    ) {
      const approvalId = typeof payload.approval_id === 'string' ? payload.approval_id : '';
      if (approvalId) relatedApprovalIds.add(approvalId);
      if (row.event_type === 'tool.approval_auto') continue; // 与 requested 合并，通过审批表状态反映已完成

      const approvalRow = approvalId ? approvalsById.get(approvalId) : undefined;
      const appStatus = mapApprovalStatus(approvalRow);
      const decidedMs = approvalRow?.decided_at ? parseTs(approvalRow.decided_at) : null;
      const endMs = appStatus === 'waiting' ? null : decidedMs ?? ts;
      const durMs = endMs !== null ? Math.max(0, endMs - ts) : Math.max(0, snapshotAtMs - ts);
      const toolName =
        typeof payload.tool_name === 'string'
          ? payload.tool_name
          : approvalRow?.tool_name ?? 'approval';
      const label =
        row.event_type === 'tool.approval_reused'
          ? `复用审批 ${toolName} (${approvalRow?.status ?? 'reused'})`
          : approvalRow?.decided_by
            ? `审批 ${toolName} → ${approvalRow.status} (by ${approvalRow.decided_by})`
            : `等待审批 ${toolName}`;

      events.push({
        id: `${traceId}:approval:${approvalId || row.rowid}`,
        seq: ++seqCounter,
        turnIndex,
        stepIndex: 0,
        lane: 'input',
        actor: 'system',
        name: 'approval.gate',
        status: appStatus,
        startTimeMs: ts,
        endTimeMs: endMs,
        durationMs: durMs,
        summary: clipOneLine(sanitizeString(label)),
        inputPreview: sanitizeString(label),
        raw: sanitizeValue({ ...payload, approval: approvalRow ?? null }),
      });
    }
  }

  // 2.5 若存在尚未结束的活跃模型请求（运行中实时快照 M05）
  if (isActiveRun) {
    for (const pending of reqBySeq.values()) {
      const ttftMs =
        pending.firstTokenMs !== undefined ? Math.max(0, pending.firstTokenMs - pending.requestStartMs) : undefined;
      events.push({
        id: `${traceId}:model:${pending.requestSeq}`,
        seq: ++seqCounter,
        requestSeq: pending.requestSeq,
        turnIndex,
        stepIndex: ++stepCounter,
        lane: 'model',
        actor: 'assistant',
        name: pending.model ?? 'assistant',
        status: 'running',
        startTimeMs: pending.requestStartMs,
        endTimeMs: null,
        durationMs: Math.max(0, snapshotAtMs - pending.requestStartMs),
        summary: '模型思考与生成中…',
        metrics: { ttftMs, firstOutputKind: pending.firstOutputKind },
        raw: { request_seq: pending.requestSeq, status: 'running' },
      });
    }
  }

  // 3. 工具调用归并（C02：按 (trace_id, tool_call_id) 归并，排除 policy_decision/confirm 重复计数）
  const handledToolCalls = new Set<string>();
  const findNearestModelParent = (toolStartMs: number): string | undefined => {
    let best: string | undefined;
    for (const item of modelEventsTimeline) {
      if (item.startTimeMs <= toolStartMs) best = item.id;
    }
    return best;
  };

  for (const audit of sortedAudits) {
    if (audit.event_type === 'policy_decision' && audit.status === 'confirm') {
      // 审批等待已由独立审批节点呈现，不计为实际工具执行
      continue;
    }
    const callKey = audit.tool_call_id || `audit:${audit.rowid}`;
    if (handledToolCalls.has(callKey) && audit.event_type === 'tool_execution') {
      continue;
    }
    handledToolCalls.add(callKey);

    const piStart = toolStartByCallId.get(audit.tool_call_id);
    const piEnd = toolEndByCallId.get(audit.tool_call_id);
    const auditTs = parseTs(audit.created_at);
    const isDenied = audit.event_type === 'policy_decision' && audit.status === 'deny';

    let startMs: number;
    let endMs: number | null;
    let durationMs: number;
    let estimated = false;

    if (isDenied) {
      startMs = auditTs;
      endMs = auditTs;
      durationMs = 0;
    } else if (piStart && piEnd) {
      startMs = parseTs(piStart.created_at);
      endMs = Math.max(parseTs(piEnd.created_at), startMs);
      durationMs = Math.max(0, endMs - startMs);
    } else {
      endMs = auditTs;
      durationMs = Math.max(0, audit.latency_ms ?? 0);
      startMs = Math.max(0, endMs - durationMs);
      estimated = !piStart;
    }

    const cleanInput = sanitizeString(audit.input_json || '{}');
    const cleanOutput = audit.output_json ? sanitizeString(audit.output_json) : '';
    const resultSummary = sanitizeString(summarizeToolResult(audit.output_json, audit.code));
    const argsSummary = clipOneLine(cleanInput, 70);
    const status: TraceStatus = isDenied || audit.status === 'error' ? 'error' : 'completed';

    const mockCallMatch = audit.tool_call_id.match(/^mock:[^:]+:(\d+):\d+(?::.+)?$/);
    const mockParentId = mockCallMatch
      ? `${traceId}:script:${Number(mockCallMatch[1]) + 1}`
      : undefined;
    const hasMockParent = mockParentId ? modelEventsTimeline.some((m) => m.id === mockParentId) : false;
    const exactParent = toolCallToModelEventId.get(audit.tool_call_id) ?? (hasMockParent ? mockParentId : undefined);
    const inferredParentId = exactParent ? undefined : findNearestModelParent(startMs);
    const parentId = exactParent ?? inferredParentId;
    const eventId = `${traceId}:tool:${callKey}`;
    const attempts = toolAttemptsByCallId.get(audit.tool_call_id);

    const approvalLinked = approvalsByCallId.get(audit.tool_call_id);
    if (approvalLinked) relatedApprovalIds.add(approvalLinked.id);

    const parentEvent = parentId ? events.find((e) => e.id === parentId) : undefined;
    const toolTurnIndex = parentEvent?.turnIndex ?? turnIndex;

    events.push({
      id: eventId,
      seq: ++seqCounter,
      parentId,
      inferredParent: !exactParent && Boolean(inferredParentId) ? true : undefined,
      turnIndex: toolTurnIndex,
      stepIndex: ++stepCounter,
      lane: 'tool',
      actor: 'tool',
      name: audit.tool_name,
      status,
      executed: !isDenied,
      attempts,
      startTimeMs: startMs,
      endTimeMs: endMs,
      durationMs,
      summary: `${audit.tool_name} ${argsSummary} → ${resultSummary}`,
      inputPreview: cleanInput,
      outputPreview: cleanOutput || undefined,
      errorMessage: status === 'error' ? `${audit.code}: ${resultSummary}` : undefined,
      metrics: estimated ? { estimated: true } : undefined,
      raw: sanitizeValue({
        tool_call_id: audit.tool_call_id,
        tool_name: audit.tool_name,
        event_type: audit.event_type,
        status: audit.status,
        code: audit.code,
        latency_ms: audit.latency_ms,
        attempts,
        input: parseJsonSafe(audit.input_json),
        output: audit.output_json ? parseJsonSafe(audit.output_json) : null,
      }),
    });

    messages.push({
      id: `msg:${eventId}`,
      role: 'tool',
      turnIndex,
      timestampMs: endMs ?? startMs,
      content: `${audit.tool_name} ${argsSummary} → ${resultSummary}`,
      toolName: audit.tool_name,
      status,
      linkedEventId: eventId,
    });
  }

  // 3.5 运行中尚未写 audit 的工具调用
  if (isActiveRun) {
    for (const [callId, startRow] of toolStartByCallId.entries()) {
      if (handledToolCalls.has(callId) || toolEndByCallId.has(callId)) continue;
      const payload = parseJsonSafe(startRow.payload_json);
      const startMs = parseTs(startRow.created_at);
      const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : 'tool';
      events.push({
        id: `${traceId}:tool:${callId}`,
        seq: ++seqCounter,
        parentId: toolCallToModelEventId.get(callId) ?? findNearestModelParent(startMs),
        turnIndex,
        stepIndex: ++stepCounter,
        lane: 'tool',
        actor: 'tool',
        name: toolName,
        status: 'running',
        executed: true,
        startTimeMs: startMs,
        endTimeMs: null,
        durationMs: Math.max(0, snapshotAtMs - startMs),
        summary: `${toolName} 执行中…`,
        raw: sanitizeValue(payload),
      });
    }
  }

  // 按 (startTimeMs, seq) 稳定排序，并按 turnIndex 重新连续编号 stepIndex（解决 M02）
  events.sort((a, b) => a.startTimeMs - b.startTimeMs || a.seq - b.seq);
  const stepByTurn = new Map<number, number>();
  for (const evt of events) {
    if (evt.lane === 'input') {
      evt.stepIndex = 0;
    } else {
      const nextStep = (stepByTurn.get(evt.turnIndex) ?? 0) + 1;
      stepByTurn.set(evt.turnIndex, nextStep);
      evt.stepIndex = nextStep;
    }
  }
  messages.sort((a, b) => a.timestampMs - b.timestampMs);

  const startedAtMs =
    parseTs(runStartedRow?.created_at) ||
    (events.length > 0 ? events[0].startTimeMs : snapshotAtMs);
  const finishedAtMs = runFinishedRow ? parseTs(runFinishedRow.created_at) : null;
  const maxEventEndMs = events.reduce<number>(
    (acc, item) => Math.max(acc, item.endTimeMs ?? item.startTimeMs),
    startedAtMs,
  );
  const endedAtMs = isActiveRun && !finishedAtMs ? null : finishedAtMs ?? maxEventEndMs;
  const totalDurationMs = Math.max(0, (endedAtMs ?? snapshotAtMs) - startedAtMs);

  const callCount = events.filter(
    (e) => e.lane === 'model' || (e.lane === 'tool' && e.executed !== false),
  ).length;
  const budgetObj =
    finishedPayload.budget && typeof finishedPayload.budget === 'object'
      ? (finishedPayload.budget as Record<string, unknown>)
      : undefined;
  const budgetTokens = typeof budgetObj?.totalTokens === 'number' ? budgetObj.totalTokens : undefined;
  const summedTokens = events.reduce<number>((sum, item) => sum + (item.metrics?.totalTokens ?? 0), 0);
  const totalTokens =
    budgetTokens && budgetTokens > 0 ? budgetTokens : summedTokens > 0 ? summedTokens : undefined;

  const title = clipOneLine(cleanPrompt || taskId || `Trace ${traceId.slice(0, 8)}`, 44);
  const lastModelEvent = [...events].reverse().find((e) => e.lane === 'model');
  const rawStatus = mapStopCodeToStatus(stopCode, isActiveRun);
  const status: TraceStatus =
    rawStatus === 'completed' && lastModelEvent?.status === 'error' ? 'error' : rawStatus;

  const turnCount = events.reduce((max, evt) => Math.max(max, evt.turnIndex), 1);

  return {
    id: `live:${traceId}`,
    rawTraceId: traceId,
    title,
    workspace: taskId ? `<workspace>/${taskId}` : '<workspace>/codebase',
    taskId,
    decider,
    source: 'live-db',
    status,
    stopCode,
    startedAtMs,
    endedAtMs,
    snapshotAtMs,
    totalDurationMs,
    turnCount,
    agentTurnCount: agentTurnCount > 0 ? agentTurnCount : undefined,
    callCount,
    totalTokens,
    relatedApprovalIds: relatedApprovalIds.size > 0 ? [...relatedApprovalIds] : undefined,
    events,
    messages,
  };
}

/**
 * 稳定业务指纹（解决 R04）：
 * 仅对数据库事实与业务状态求哈希，排除 snapshotAtMs 与运行中动态 durationMs。
 */
export function computeSessionFingerprint(session: TraceSession): string {
  const stable = {
    id: session.id,
    status: session.status,
    stopCode: session.stopCode ?? null,
    endedAtMs: session.endedAtMs,
    callCount: session.callCount,
    totalTokens: session.totalTokens ?? null,
    events: session.events.map((e) => ({
      id: e.id,
      status: e.status,
      endTimeMs: e.endTimeMs,
      summary: e.summary,
      ttftMs: e.metrics?.ttftMs ?? null,
    })),
  };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

export function toTraceSummary(session: TraceSession): TraceSummary {
  return {
    id: session.id,
    rawTraceId: session.rawTraceId,
    title: session.title,
    workspace: session.workspace,
    taskId: session.taskId,
    decider: session.decider,
    source: session.source,
    status: session.status,
    startedAtMs: session.startedAtMs,
    endedAtMs: session.endedAtMs,
    totalDurationMs: session.totalDurationMs,
    turnCount: session.turnCount,
    callCount: session.callCount,
  };
}

export class CodebaseTraceReader {
  constructor(
    private readonly dbPath: string,
    private readonly sampleDir: string,
    private readonly codebaseDir: string,
  ) {}

  checkDbHealth(): { dbAvailable: boolean; dbError: string | null } {
    if (!existsSync(this.dbPath)) {
      return { dbAvailable: false, dbError: null };
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.prepare('SELECT 1 FROM trace_events LIMIT 1').get();
      return { dbAvailable: true, dbError: null };
    } catch (error) {
      return {
        dbAvailable: false,
        dbError: sanitizeString(error instanceof Error ? error.message : String(error)),
      };
    } finally {
      db?.close();
    }
  }

  readLiveSession(traceId: string, isActiveRun = false): TraceSession | null {
    if (!existsSync(this.dbPath)) return null;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('BEGIN DEFERRED');
      const traceRows = db
        .prepare('SELECT rowid, * FROM trace_events WHERE trace_id = ? ORDER BY created_at, rowid')
        .all(traceId) as unknown as RawTraceRow[];
      const auditRows = db
        .prepare('SELECT rowid, * FROM audit_records WHERE trace_id = ? ORDER BY created_at, rowid')
        .all(traceId) as unknown as RawAuditRow[];
      const approvalRows = db
        .prepare('SELECT rowid, * FROM approvals WHERE trace_id = ? ORDER BY created_at, rowid')
        .all(traceId) as unknown as RawApprovalRow[];

      // R02：跨运行审批关联，按 approval_id 补充查询原始审批记录
      const externalApprovals = new Map<string, RawApprovalRow>();
      const localIds = new Set(approvalRows.map((a) => a.id));
      for (const row of traceRows) {
        if (
          row.event_type === 'tool.approval_requested' ||
          row.event_type === 'tool.approval_reused' ||
          row.event_type === 'tool.approval_auto'
        ) {
          const payload = parseJsonSafe(row.payload_json);
          const aid = typeof payload.approval_id === 'string' ? payload.approval_id : '';
          if (aid && !localIds.has(aid) && !externalApprovals.has(aid)) {
            const found = db
              .prepare('SELECT rowid, * FROM approvals WHERE id = ?')
              .get(aid) as unknown as RawApprovalRow | undefined;
            if (found) externalApprovals.set(aid, found);
          }
        }
      }
      db.exec('COMMIT');

      if (traceRows.length === 0 && auditRows.length === 0) return null;
      return aggregateTraceSession({
        traceId,
        traceRows,
        auditRows,
        approvalRows,
        externalApprovals,
        isActiveRun,
      });
    } catch {
      try {
        db?.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      return null;
    } finally {
      db?.close();
    }
  }

  listLiveSessions(activeTraceId?: string | null): TraceSession[] {
    if (!existsSync(this.dbPath)) return [];
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      const rows = db
        .prepare(
          'SELECT trace_id, MAX(created_at) AS latest_at FROM trace_events GROUP BY trace_id ORDER BY latest_at DESC LIMIT 80',
        )
        .all() as Array<{ trace_id: string }>;
      db.close();
      db = undefined;

      const sessions: TraceSession[] = [];
      for (const row of rows) {
        const session = this.readLiveSession(row.trace_id, row.trace_id === activeTraceId);
        if (session) sessions.push(session);
      }
      return sessions;
    } catch {
      return [];
    } finally {
      db?.close();
    }
  }

  loadSampleSessions(): TraceSession[] {
    if (!existsSync(this.sampleDir)) return [];
    const files = readdirSync(this.sampleDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const sessions: TraceSession[] = [];
    for (const file of files) {
      try {
        const content = readFileSync(join(this.sampleDir, file), 'utf8');
        const parsed = JSON.parse(content) as TraceSession;
        if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.events)) continue;
        const normalizedId = parsed.id.startsWith('sample:')
          ? parsed.id
          : `sample:${parsed.id.replace(/^(live|import):/, '')}`;
        sessions.push(
          sanitizeValue({
            ...parsed,
            id: normalizedId,
            source: 'sample',
          }),
        );
      } catch {
        // skip invalid sample file
      }
    }
    return sessions;
  }

  getSessionById(id: string, activeTraceId?: string | null): TraceSession | null {
    if (id.startsWith('sample:')) {
      return this.loadSampleSessions().find((item) => item.id === id) ?? null;
    }
    if (id.startsWith('live:')) {
      const rawId = id.slice('live:'.length);
      return this.readLiveSession(rawId, rawId === activeTraceId);
    }
    // 兼容裸 traceId
    const live = this.readLiveSession(id, id === activeTraceId);
    if (live) return live;
    return this.loadSampleSessions().find((item) => item.id === `sample:${id}` || item.rawTraceId === id) ?? null;
  }

  loadTasks(): TaskOption[] {
    const tasksPath = join(this.codebaseDir, 'config', 'tasks.yaml');
    if (!existsSync(tasksPath)) return [];
    try {
      const raw = readFileSync(tasksPath, 'utf8');
      const items: TaskOption[] = [];
      let current: TaskOption | null = null;
      for (const line of raw.split('\n')) {
        const taskMatch = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
        if (taskMatch) {
          if (current) items.push(current);
          current = { taskId: taskMatch[1], displayName: taskMatch[1], brief: '' };
          continue;
        }
        if (!current) continue;
        const nameMatch = line.match(/^    display_name:\s*(.+)$/);
        if (nameMatch) current.displayName = nameMatch[1].trim();
        const briefMatch = line.match(/^    brief:\s*(.+)$/);
        if (briefMatch) current.brief = briefMatch[1].trim();
      }
      if (current) items.push(current);
      return items;
    } catch {
      return [];
    }
  }
}
