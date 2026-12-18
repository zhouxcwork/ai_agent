import type { TraceEvent, TraceSession, TraceSummary } from '@/types/trace';
import { sanitizeValue } from '@/utils/sanitizer';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 5000;
const MAX_JSON_DEPTH = 20;

function checkJsonDepth(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error('JSON 嵌套层级超过安全上限（20 层）');
  }
  if (Array.isArray(value)) {
    for (const item of value) checkJsonDepth(item, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      checkJsonDepth(item, depth + 1);
    }
  }
}

function isValidTraceEvent(item: unknown): item is TraceEvent {
  if (!item || typeof item !== 'object') return false;
  const obj = item as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    (obj.lane === 'input' || obj.lane === 'model' || obj.lane === 'tool') &&
    typeof obj.startTimeMs === 'number' &&
    typeof obj.durationMs === 'number' &&
    typeof obj.summary === 'string'
  );
}

/**
 * 解析并安全校验本地上传的 JSON / JSONL 轨迹文件（解决 M08）。
 */
export function parseImportedTraceFile(filename: string, content: string): TraceSession {
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > MAX_FILE_BYTES) {
    throw new Error('导入文件超过 5MB 安全上限');
  }
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error('导入文件为空');
  }

  // 1. 优先尝试标准 TraceSession JSON
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 可能是 JSONL（每行一个 JSON 对象），交由下方 JSONL 分支处理
      parsed = null;
    }

    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).events)) {
      checkJsonDepth(parsed);
      const raw = parsed as Partial<TraceSession>;
      if (raw.events!.length > MAX_EVENTS) {
        throw new Error(`事件数量超过安全上限（${MAX_EVENTS} 条）`);
      }
      const validEvents = raw.events!.filter(isValidTraceEvent).map((evt, idx) => ({
        ...evt,
        seq: typeof evt.seq === 'number' ? evt.seq : idx + 1,
        endTimeMs: evt.endTimeMs === undefined ? evt.startTimeMs + evt.durationMs : evt.endTimeMs,
        raw: evt.raw && typeof evt.raw === 'object' ? evt.raw : {},
      }));
      if (validEvents.length === 0 && raw.events!.length > 0) {
        throw new Error('标准 JSON 中的 events 缺少必需字段（id/lane/startTimeMs/durationMs/summary）');
      }
      validEvents.sort((a, b) => a.startTimeMs - b.startTimeMs || a.seq - b.seq);
      const startedAtMs =
        typeof raw.startedAtMs === 'number' ? raw.startedAtMs : (validEvents[0]?.startTimeMs ?? Date.now());
      const endedAtMs =
        raw.endedAtMs === null || typeof raw.endedAtMs === 'number'
          ? raw.endedAtMs
          : validEvents.reduce((acc, e) => Math.max(acc, e.endTimeMs ?? e.startTimeMs), startedAtMs);
      const rawId = typeof raw.rawTraceId === 'string' ? raw.rawTraceId : (raw.id ?? filename);
      return sanitizeValue({
        id: `import:${rawId.replace(/^(live|sample|import):/, '')}`,
        rawTraceId: rawId,
        title: typeof raw.title === 'string' && raw.title ? raw.title : filename,
        workspace: typeof raw.workspace === 'string' ? raw.workspace : '<imported>',
        taskId: raw.taskId ?? null,
        decider: raw.decider ?? 'unknown',
        source: 'imported',
        status: raw.status ?? 'completed',
        stopCode: raw.stopCode,
        startedAtMs,
        endedAtMs,
        snapshotAtMs: raw.snapshotAtMs ?? Date.now(),
        totalDurationMs:
          typeof raw.totalDurationMs === 'number'
            ? raw.totalDurationMs
            : Math.max(0, (endedAtMs ?? Date.now()) - startedAtMs),
        turnCount: typeof raw.turnCount === 'number' && raw.turnCount >= 1 ? raw.turnCount : 1,
        agentTurnCount: raw.agentTurnCount,
        callCount:
          typeof raw.callCount === 'number'
            ? raw.callCount
            : validEvents.filter((e) => e.lane === 'model' || (e.lane === 'tool' && e.executed !== false)).length,
        totalTokens: raw.totalTokens,
        relatedApprovalIds: raw.relatedApprovalIds,
        events: validEvents,
        messages: Array.isArray(raw.messages) ? raw.messages : [],
      });
    }
  }

  // 2. 兼容 JSONL（如作业三 guarded_harness journal.jsonl 或通用事件流）
  const lines = trimmed.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length > MAX_EVENTS) {
    throw new Error(`JSONL 行数超过安全上限（${MAX_EVENTS} 行）`);
  }
  const events: TraceEvent[] = [];
  let seq = 0;
  let step = 0;
  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
      checkJsonDepth(row);
    } catch {
      throw new Error('无法解析导入文件：既非标准 TraceSession JSON，也非合法 JSONL');
    }
    const rawTs = typeof row.timestamp === 'number' ? row.timestamp : Date.now();
    const tsMs = rawTs < 1e12 ? Math.round(rawTs * 1000) : Math.round(rawTs);
    const rule = typeof row.rule === 'string' ? row.rule : (typeof row.type === 'string' ? row.type : 'event');
    const detail = typeof row.detail === 'string' ? row.detail : JSON.stringify(row).slice(0, 120);
    const decisionStr = String(row.decision ?? row.action ?? row.status ?? '').toUpperCase();
    const isDenied =
      decisionStr === 'DENY' ||
      decisionStr === 'DENIED' ||
      decisionStr === 'BLOCK' ||
      decisionStr === 'BLOCKED' ||
      decisionStr === 'REJECT' ||
      decisionStr === 'REJECTED' ||
      /\b(deny|denied|block|blocked|reject|rejected)\b/i.test(rule);
    const isWaiting =
      decisionStr === 'WAIT' ||
      decisionStr === 'WAITING' ||
      decisionStr === 'CONFIRM' ||
      decisionStr === 'PENDING';
    const isError = isDenied || decisionStr === 'ERROR' || decisionStr === 'FAIL' || decisionStr === 'FAILED';

    const isTool =
      rule.startsWith('tool.') ||
      rule.startsWith('sandbox.') ||
      rule.startsWith('policy.') ||
      rule.startsWith('guard.') ||
      rule === 'write.result' ||
      isDenied;
    const isInput =
      !isTool &&
      (rule.startsWith('run.') ||
        rule.startsWith('approval.') ||
        rule.startsWith('session.') ||
        rule.startsWith('checkpoint.'));
    const lane = isTool ? 'tool' : isInput ? 'input' : 'model';

    const rawDur =
      typeof row.duration_ms === 'number'
        ? row.duration_ms
        : typeof row.latency_ms === 'number'
          ? row.latency_ms
          : typeof row.durationMs === 'number'
            ? row.durationMs
            : null;
    const durationMs = rawDur !== null ? Math.max(0, rawDur) : 0;
    const endTimeMs = rawDur !== null ? tsMs + durationMs : null;

    events.push({
      id: `import-evt-${++seq}`,
      seq,
      turnIndex: 1,
      stepIndex: lane === 'input' ? 0 : ++step,
      lane,
      actor: lane === 'tool' ? 'tool' : lane === 'input' ? 'system' : 'assistant',
      name: rule,
      status: isWaiting ? 'waiting' : isError ? 'error' : 'completed',
      executed: lane === 'tool' ? !isDenied : undefined,
      startTimeMs: tsMs,
      endTimeMs,
      durationMs,
      summary: `${rule}: ${detail.slice(0, 100)}`,
      outputPreview: detail,
      errorMessage: isError ? `${rule}: ${detail.slice(0, 100)}` : undefined,
      metrics: rawDur === null ? { estimated: true } : undefined,
      raw: row,
    });
  }

  events.sort((a, b) => a.startTimeMs - b.startTimeMs || a.seq - b.seq);
  const startedAtMs = events[0]?.startTimeMs ?? Date.now();
  const endedAtMs = events.reduce((acc, e) => Math.max(acc, e.endTimeMs ?? e.startTimeMs), startedAtMs);
  return sanitizeValue({
    id: `import:${filename}`,
    rawTraceId: filename,
    title: filename,
    workspace: '<imported-jsonl>',
    taskId: null,
    decider: 'unknown',
    source: 'imported',
    status: events.some((e) => e.status === 'error') ? 'error' : 'completed',
    startedAtMs,
    endedAtMs,
    snapshotAtMs: Date.now(),
    totalDurationMs: Math.max(0, endedAtMs - startedAtMs),
    turnCount: 1,
    callCount: events.filter((e) => e.lane === 'model' || (e.lane === 'tool' && e.executed !== false)).length,
    events,
    messages: [],
  });
}

export function sessionToSummary(session: TraceSession): TraceSummary {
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
