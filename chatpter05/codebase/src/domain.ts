import type { TSchema } from "typebox";

/** risk 三档：read 自动执行；write / execute 按任务策略进审批。 */
export type RiskLevel = "read" | "write" | "execute";

/** 任务级审批策略：auto=write/execute 全过审；none=不过审；名单=指定工具过审。 */
export type ApprovalGate = "auto" | "none" | string[];

/** 审批通道：hitl=人工（LangGraph 审批服务或 CLI）；auto=by:auto 预授权。 */
export type ApprovalVia = "hitl" | "auto";

/** 任务在执行上下文中的运行时投影（tasks.ts 的 TaskConfig 兼容此结构）。 */
export interface TaskRuntimeInfo {
  taskId: string;
  displayName: string;
  workspaceRoot: string;
  brief: string;
  deliverable: { type: "file" | "tests_pass"; path?: string; testCommand?: string };
  testCommand?: string;
  budget: { maxTurns?: number; maxToolCalls?: number };
  denyWriteExtra: string[];
  /** 受控写入例外：命中拒绝名单但在此名单内的路径放行（默认空，不影响既有行为）。 */
  allowWriteExtra: string[];
  approval: { gate: ApprovalGate; via: ApprovalVia; approvers: string[] };
}

export interface ExecutionContext {
  traceId: string;
  requestId: string;
  userId: string;
  tenantId: string;
  roles: string[];
  agentName: string;
  task?: TaskRuntimeInfo;
}

export interface ToolMetadata {
  internalName: string;
  description: string;
  version: string;
  parameters: TSchema;
  risk: RiskLevel;
  permissions: string[];
  requiresConfirmation: boolean;
  timeoutMs: number;
  maxRetries: number;
  idempotent: boolean;
  sensitiveFields?: string[];
  executionMode?: "parallel" | "sequential";
}

export interface ToolHandlerInput {
  toolCallId: string;
  args: Record<string, unknown>;
  context: ExecutionContext;
  signal: AbortSignal;
}

export type ToolHandler = (input: ToolHandlerInput) => Promise<unknown>;

export interface ManagedTool {
  metadata: ToolMetadata;
  handler: ToolHandler;
}

export interface RegisteredTool extends ManagedTool {
  modelName: string;
}

export interface PolicyConfig {
  rolePermissions: Record<string, string[]>;
  agentToolAllowlist: Record<string, string[]>;
}

export type DecisionAction = "allow" | "deny" | "confirm";

export interface PolicyDecision {
  action: DecisionAction;
  code: string;
  reason: string;
}

export class ToolRuntimeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "ToolRuntimeError";
  }
}
