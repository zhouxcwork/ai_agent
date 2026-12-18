import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExecutionContext } from "./domain.js";
import type { ContextBudgetConfig } from "./config.js";

export interface ApprovalRecord {
  id: string;
  trace_id: string;
  tool_call_id: string;
  tool_name: string;
  context_json: string;
  args_json: string;
  args_digest: string;
  status: string;
  ticket_id: string | null;
  pre_state_json: string | null;
  expires_at: string;
  decided_by: string | null;
  created_at: string;
  decided_at: string;
  consumed_at: string | null;
  error_code: string | null;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function approvalDigest(input: {
  traceId: string;
  toolCallId: string;
  toolName: string;
  context: ExecutionContext;
  args: Record<string, unknown>;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        trace_id: input.traceId,
        tool_call_id: input.toolCallId,
        tool_name: input.toolName,
        user_id: input.context.userId,
        tenant_id: input.context.tenantId,
        args: input.args,
      }),
    )
    .digest("hex");
}

/** 本地账本：audit_records（谁调了什么）/ trace_events（每轮事件）/ approvals（待批与已批）。 */
export class PlatformStore {
  private readonly db: DatabaseSync;

  constructor(
    path: string,
    private readonly auditBudget?: ContextBudgetConfig,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_records (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        task_id TEXT NOT NULL DEFAULT '',
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        user_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        status TEXT NOT NULL,
        code TEXT NOT NULL,
        input_json TEXT NOT NULL,
        output_json TEXT,
        latency_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_trace ON audit_records(trace_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_task_call ON audit_records(task_id, tool_call_id, status);

      CREATE TABLE IF NOT EXISTS trace_events (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trace_events ON trace_events(trace_id, created_at);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        context_json TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        ticket_id TEXT,
        pre_state_json TEXT,
        expires_at TEXT NOT NULL,
        decided_by TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        consumed_at TEXT,
        error_code TEXT
      );
    `);
    // 兼容旧库：缺列补加（CREATE IF NOT EXISTS 不会改既有表）。
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(approvals)").all() as { name: string }[]).map((column) => column.name),
    );
    if (!columns.has("pre_state_json")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN pre_state_json TEXT");
    }
  }

  addAudit(record: {
    eventType: string;
    context: ExecutionContext;
    toolCallId: string;
    toolName: string;
    status: string;
    code: string;
    input: unknown;
    output?: unknown;
    latencyMs?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO audit_records (
          id, event_type, trace_id, task_id, tool_call_id, tool_name, user_id, tenant_id,
          status, code, input_json, output_json, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        randomUUID(),
        record.eventType,
        record.context.traceId,
        record.context.task?.taskId ?? "",
        record.toolCallId,
        record.toolName,
        record.context.userId,
        record.context.tenantId,
        record.status,
        record.code,
        this.clipForAudit(JSON.stringify(record.input)),
        record.output === undefined ? null : this.clipForAudit(JSON.stringify(record.output)),
        record.latencyMs ?? 0,
        new Date().toISOString(),
      );
  }

  /** 审计入库截断：超限时只存 preview，包一层 {data, truncated, full_sha256, full_chars}。 */
  private clipForAudit(json: string): string {
    if (!this.auditBudget) return json;
    const { auditMaxLines, auditMaxChars } = this.auditBudget;
    let clipped = json;
    let truncated = false;
    if (clipped.split("\n").length > auditMaxLines) {
      clipped = clipped.split("\n").slice(0, auditMaxLines).join("\n");
      truncated = true;
    }
    if (clipped.length > auditMaxChars) {
      clipped = clipped.slice(0, auditMaxChars);
      truncated = true;
    }
    if (!truncated) return json;
    return JSON.stringify({
      data: clipped,
      truncated: true,
      full_sha256: createHash("sha256").update(json, "utf8").digest("hex"),
      full_chars: json.length,
    });
  }

  listAudit(traceId?: string): Record<string, unknown>[] {
    const statement = traceId
      ? this.db.prepare("SELECT * FROM audit_records WHERE trace_id = ? ORDER BY created_at, rowid")
      : this.db.prepare("SELECT * FROM audit_records ORDER BY created_at DESC, rowid DESC LIMIT 100");
    return (traceId ? statement.all(traceId) : statement.all()) as Record<string, unknown>[];
  }

  /** 断点续跑：该工具调用（确定性 id）在本任务下是否已成功执行过（跨 trace）。 */
  hasSucceededToolCall(toolCallId: string, taskId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM audit_records WHERE tool_call_id = ? AND task_id = ? AND status = 'success' AND event_type = 'tool_execution' LIMIT 1",
      )
      .get(toolCallId, taskId);
    return row !== undefined;
  }

  addTrace(input: {
    traceId: string;
    spanId?: string;
    parentSpanId?: string;
    eventType: string;
    payload?: unknown;
  }): void {
    this.db
      .prepare(`
        INSERT INTO trace_events (id, trace_id, span_id, parent_span_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        randomUUID(),
        input.traceId,
        input.spanId ?? randomUUID(),
        input.parentSpanId ?? null,
        input.eventType,
        JSON.stringify(input.payload ?? {}),
        new Date().toISOString(),
      );
  }

  getTrace(traceId: string): Record<string, unknown>[] {
    return this.db
      .prepare("SELECT * FROM trace_events WHERE trace_id = ? ORDER BY created_at, rowid")
      .all(traceId) as Record<string, unknown>[];
  }

  createApproval(input: {
    context: ExecutionContext;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    preState?: { kind: "file" | "command"; ref: string; sha256?: string } | null;
    ttlSeconds?: number;
  }): ApprovalRecord {
    const id = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (input.ttlSeconds ?? 900) * 1_000);
    const digest = approvalDigest({
      traceId: input.context.traceId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      context: input.context,
      args: input.args,
    });
    this.db
      .prepare(`
        INSERT INTO approvals (
          id, trace_id, tool_call_id, tool_name, context_json, args_json,
          args_digest, status, ticket_id, pre_state_json, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?)
      `)
      .run(
        id,
        input.context.traceId,
        input.toolCallId,
        input.toolName,
        JSON.stringify(input.context),
        JSON.stringify(input.args),
        digest,
        input.preState ? JSON.stringify(input.preState) : null,
        expiresAt.toISOString(),
        now.toISOString(),
      );
    return this.getApproval(id)!;
  }

  /** 同一调用已有的未完结审批（断点续跑复用，不重复建单）。 */
  findOpenApproval(toolCallId: string, statuses: string[]): ApprovalRecord | undefined {
    const placeholders = statuses.map(() => "?").join(", ");
    return this.db
      .prepare(
        `SELECT * FROM approvals WHERE tool_call_id = ? AND status IN (${placeholders}) AND expires_at > ? ORDER BY created_at LIMIT 1`,
      )
      .get(toolCallId, ...statuses, new Date().toISOString()) as ApprovalRecord | undefined;
  }

  /** 一张单消费成功后，同调用的其余未完结单作废（superseded）。 */
  supersedeOpenApprovals(toolCallId: string, exceptId: string, statuses: string[]): void {
    const placeholders = statuses.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE approvals SET status = 'superseded', error_code = 'SUPERSEDED_BY_CONSUMED', consumed_at = ? WHERE tool_call_id = ? AND status IN (${placeholders}) AND id != ?`,
      )
      .run(new Date().toISOString(), toolCallId, ...statuses, exceptId);
  }

  /** 崩溃恢复：把同调用残留的 executing 单按结果收口。 */
  settleApproval(id: string, status: "consumed" | "failed" | "superseded", errorCode?: string): void {
    this.db
      .prepare("UPDATE approvals SET status = ?, consumed_at = ?, error_code = ? WHERE id = ?")
      .run(status, new Date().toISOString(), errorCode ?? null, id);
  }

  getApproval(id: string): ApprovalRecord | undefined {
    return this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRecord | undefined;
  }

  listApprovals(status?: string): ApprovalRecord[] {
    const statement = status
      ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC")
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100");
    return (status ? statement.all(status) : statement.all()) as unknown as ApprovalRecord[];
  }

  linkApprovalTicket(id: string, ticketId: string): void {
    this.db.prepare("UPDATE approvals SET ticket_id = ? WHERE id = ?").run(ticketId, id);
  }

  decideApproval(id: string, decision: "approve" | "reject", actor: string): ApprovalRecord {
    const status = decision === "approve" ? "approved" : "rejected";
    const result = this.db
      .prepare(`
        UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?
      `)
      .run(status, actor, new Date().toISOString(), id, new Date().toISOString());
    if (Number(result.changes) !== 1) throw new Error("Approval is missing, expired, or already decided");
    return this.getApproval(id)!;
  }

  claimApproval(id: string): boolean {
    const result = this.db
      .prepare("UPDATE approvals SET status = 'executing' WHERE id = ? AND status = 'approved' AND expires_at > ?")
      .run(id, new Date().toISOString());
    return Number(result.changes) === 1;
  }

  finishApproval(id: string, status: "consumed" | "failed", errorCode?: string): void {
    this.db
      .prepare("UPDATE approvals SET status = ?, consumed_at = ?, error_code = ? WHERE id = ? AND status = 'executing'")
      .run(status, new Date().toISOString(), errorCode ?? null, id);
  }

  close(): void {
    this.db.close();
  }
}
