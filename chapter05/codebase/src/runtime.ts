import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DecisionAction, ExecutionContext, RegisteredTool } from "./domain.js";
import { ToolRuntimeError } from "./domain.js";
import { applyContractRules } from "./contract.js";
import type { HitlConfig } from "./config.js";
import { LoopGuard, type LoopBudgetConfig } from "./loop-guard.js";
import type { PolicyEngine } from "./policy.js";
import type { ToolRegistry } from "./registry.js";
import { approvalDigest, canonicalJson, type ApprovalRecord, type PlatformStore } from "./store.js";
import type { HitlClient } from "./hitl/client.js";

export interface InvokeRequest {
  context: ExecutionContext;
  toolCallId: string;
  modelName: string;
  args: Record<string, unknown>;
  /** decider=auto：by:auto 预授权（仍全量落账）。 */
  autoApprove?: boolean;
}

export interface InvocationResult {
  ok: boolean;
  action: DecisionAction;
  code: string;
  content: unknown;
  attempts: number;
  approvalId?: string;
}

interface PreparedCall extends InvokeRequest {
  tool: RegisteredTool;
  validatedArgs: Record<string, unknown>;
  approvalId?: string;
}

const GENERIC_SENSITIVE_KEYS = /(?:token|secret|password|api[_-]?key|authorization)/i;

/**
 * 工具执行管线：契约校验 → 权限 → 预算 → 审批 → 执行。
 * 审批双轨：hitl.mode=disabled 停在 AWAITING_APPROVAL 由 CLI 决断；
 * http 模式建 LangGraph 工单并轮询等待，批准即执行并继续 Loop。
 */
export class ToolRuntime {
  private readonly prepared = new Map<string, PreparedCall>();
  private readonly auditedCalls = new Set<string>();
  private readonly pendingApprovalByTrace = new Map<string, string>();
  private readonly stopReasonByTrace = new Map<string, { code: string; reason: string }>();
  private readonly guards = new Map<string, LoopGuard>();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly policy: PolicyEngine,
    private readonly store: PlatformStore,
    private readonly budget: LoopBudgetConfig,
    private readonly hitl: HitlConfig,
    private readonly hitlClient?: HitlClient,
  ) {}

  /** 每条 trace 一个 LoopGuard；任务预算覆盖平台默认。 */
  guardFor(context: ExecutionContext): LoopGuard {
    let guard = this.guards.get(context.traceId);
    if (!guard) {
      guard = new LoopGuard(this.budget, context.task?.budget ?? {});
      this.guards.set(context.traceId, guard);
    }
    return guard;
  }

  async invoke(request: InvokeRequest): Promise<InvocationResult> {
    const prepared = await this.prepare(request);
    if (!("tool" in prepared)) return prepared;
    return this.executePrepared(prepared);
  }

  async beforePiCall(request: InvokeRequest): Promise<{ block: boolean; reason?: string }> {
    const prepared = await this.prepare(request);
    if ("tool" in prepared) return { block: false };
    return {
      block: true,
      reason: JSON.stringify({
        code: prepared.code,
        message: prepared.content,
        approval_id: prepared.approvalId,
      }),
    };
  }

  async prepare(request: InvokeRequest): Promise<PreparedCall | InvocationResult> {
    // 1. 注册表
    let tool: RegisteredTool;
    try {
      tool = this.registry.getByModelName(request.modelName);
    } catch {
      return this.reject(request, "TOOL_NOT_FOUND", "没有注册该工具");
    }

    // 2. 契约校验（typebox + 补充规则）；参数错误不进入 handler
    let validatedArgs: Record<string, unknown>;
    try {
      validatedArgs = validateToolArguments(
        toolToPi(tool),
        callToPi(request.toolCallId, request.modelName, request.args),
      ) as Record<string, unknown>;
    } catch (error) {
      const message = error instanceof Error ? error.message : "参数校验失败";
      return this.rejectInvalid(request, tool, message, missingRequiredField(tool, request.args));
    }
    const ruleErrors = applyContractRules(tool.metadata.internalName, validatedArgs);
    if (ruleErrors.length > 0) {
      return this.rejectInvalid(request, tool, ruleErrors.join("；"), undefined, ruleErrors);
    }

    // 3. 权限（白名单 / RBAC / 审批 gate 判定）
    const decision = this.policy.evaluate(request.context, tool, validatedArgs);
    if (decision.action === "deny") {
      return this.reject(request, decision.code, decision.reason, validatedArgs);
    }

    // 4. 预算（在审批之前：预算耗尽不产生待批工单）
    const guardDecision = this.guardFor(request.context).beforeToolCall(
      tool.metadata.internalName,
      validatedArgs,
    );
    if (!guardDecision.allow) {
      return this.reject(request, guardDecision.code, guardDecision.reason, validatedArgs);
    }

    // 5. 审批（disabled：落账停 Loop；http：建工单等待；auto：预授权直过）
    if (decision.action === "confirm") {
      return this.handleApproval(request, tool, validatedArgs, decision.code, decision.reason);
    }

    const prepared: PreparedCall = { ...request, tool, validatedArgs };
    this.prepared.set(request.toolCallId, prepared);
    return prepared;
  }

  private async handleApproval(
    request: InvokeRequest,
    tool: RegisteredTool,
    validatedArgs: Record<string, unknown>,
    code: string,
    reason: string,
  ): Promise<PreparedCall | InvocationResult> {
    // F6 复用：同调用已有未完结审批（断点续跑/重复提交）不重复建单。
    const open = this.store.findOpenApproval(request.toolCallId, ["pending", "approved", "executing"]);

    // F7 在途残留：上次执行中断（executing 无结果），先核对现场再决定。
    if (open?.status === "executing") {
      const recovery = this.resolveInflight(request.context, open);
      if (recovery.kind === "already-applied") {
        return {
          ok: true,
          action: "allow",
          code: "RECOVERED_ALREADY_APPLIED",
          content: { skipped: true, approval_id: open.id, detail: "上次执行已生效，补记事实后继续" },
          attempts: 0,
        };
      }
      if (recovery.kind === "unknown") {
        return this.rejectAfterApproval(
          request,
          tool,
          open.id,
          "RUN_RESULT_UNKNOWN",
          "上次执行结果不明（无现场状态可核对），审批保留 executing，请人工接管",
        );
      }
      // kind === "voided"：旧授权作废，落到下方重新建单。
    }

    let approval =
      open && open.status !== "executing"
        ? open
        : this.store.createApproval({
            context: request.context,
            toolCallId: request.toolCallId,
            toolName: request.modelName,
            args: validatedArgs,
            preState: computePreState(request.context, tool, validatedArgs),
          });

    if (!open || open.status === "executing") {
      this.store.addAudit({
        eventType: "policy_decision",
        context: request.context,
        toolCallId: request.toolCallId,
        toolName: tool.metadata.internalName,
        status: "confirm",
        code,
        input: redact(validatedArgs, tool.metadata.sensitiveFields),
      });
      this.auditedCalls.add(request.toolCallId);
      this.store.addTrace({
        traceId: request.context.traceId,
        eventType: "tool.approval_requested",
        payload: { tool_call_id: request.toolCallId, tool_name: request.modelName, approval_id: approval.id },
      });
    } else {
      this.store.addTrace({
        traceId: request.context.traceId,
        eventType: "tool.approval_reused",
        payload: { tool_call_id: request.toolCallId, approval_id: approval.id, status: approval.status },
      });
    }
    this.pendingApprovalByTrace.set(request.context.traceId, approval.id);

    // 上次已批准未执行：直接进入待执行（claim 在 executePrepared）。
    if (approval.status === "approved") {
      this.pendingApprovalByTrace.delete(request.context.traceId);
      const prepared: PreparedCall = { ...request, tool, validatedArgs, approvalId: approval.id };
      this.prepared.set(request.toolCallId, prepared);
      return prepared;
    }

    // by:auto 预授权：决定入档（decided_by=auto），不跨进程继承。
    if (request.autoApprove) {
      this.store.decideApproval(approval.id, "approve", "auto");
      this.pendingApprovalByTrace.delete(request.context.traceId);
      this.store.addTrace({
        traceId: request.context.traceId,
        eventType: "tool.approval_auto",
        payload: { approval_id: approval.id, decided_by: "auto" },
      });
      const prepared: PreparedCall = { ...request, tool, validatedArgs, approvalId: approval.id };
      this.prepared.set(request.toolCallId, prepared);
      return prepared;
    }

    if (this.hitl.mode === "http") {
      if (!this.hitlClient) {
        return this.rejectAfterApproval(request, tool, approval.id, "HITL_UNAVAILABLE", "http 模式未装配审批客户端");
      }
      try {
        // 复用的旧单可能已建过工单（ticket_id 非空时不重复建）。
        const ticketId =
          approval.ticket_id ??
          (
            await this.hitlClient.createTicket({
              approval_id: approval.id,
              tool_name: tool.metadata.internalName,
              summary: summarizeCall(tool, validatedArgs),
              requested_by: request.context.userId,
              approvers: request.context.task?.approval.approvers ?? this.hitl.approvers,
            })
          ).ticket_id;
        if (!approval.ticket_id) {
          this.store.linkApprovalTicket(approval.id, ticketId);
          approval = this.store.getApproval(approval.id)!;
        }
        this.store.addTrace({
          traceId: request.context.traceId,
          eventType: "hitl.ticket_created",
          payload: { approval_id: approval.id, ticket_id: ticketId, reused: Boolean(approval.ticket_id) },
        });
        const decisionResult = await this.hitlClient.waitForDecision(ticketId, this.hitl.waitTimeoutMs);
        if (decisionResult.approved) {
          this.store.decideApproval(approval.id, "approve", decisionResult.actor ?? "hitl");
          this.pendingApprovalByTrace.delete(request.context.traceId);
          const prepared: PreparedCall = { ...request, tool, validatedArgs, approvalId: approval.id };
          this.prepared.set(request.toolCallId, prepared);
          return prepared;
        }
        const stopCode = decisionResult.timedOut ? "APPROVAL_WAIT_TIMEOUT" : "APPROVAL_REJECTED";
        if (!decisionResult.timedOut) {
          try {
            this.store.decideApproval(approval.id, "reject", decisionResult.actor ?? "hitl");
          } catch {
            // 工单可能已被服务侧标记；本地审批保持 pending 也可追溯。
          }
        }
        this.pendingApprovalByTrace.delete(request.context.traceId);
        return this.rejectAfterApproval(request, tool, approval.id, stopCode, decisionResult.reason ?? "审批未通过");
      } catch (error) {
        // F4：审批服务不可达不裸抛中断整个 run；审批留 pending 可重试。
        this.pendingApprovalByTrace.delete(request.context.traceId);
        return this.rejectAfterApproval(
          request,
          tool,
          approval.id,
          "HITL_UNAVAILABLE",
          `审批服务不可达：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      ok: false,
      action: "confirm",
      code,
      content: reason,
      attempts: 0,
      approvalId: approval.id,
    };
  }

  /** 案例一：参数错误的结构化拒绝——started:false、调用编号回带、字段/规则明细。 */
  private rejectInvalid(
    request: InvokeRequest,
    tool: RegisteredTool,
    message: string,
    field?: string,
    rules?: string[],
  ): InvocationResult {
    const base = this.reject(request, "INVALID_ARGUMENT", message);
    const details: Record<string, unknown> = { source: rules ? "rule" : "schema" };
    if (field) details.field = field;
    if (rules && rules.length > 0) details.rules = rules;
    base.content = {
      ok: false,
      error: { code: "INVALID_ARGUMENT", message, details },
      execution: { started: false },
      tool_call_id: request.toolCallId,
      tool_name: tool.metadata.internalName,
    };
    return base;
  }

  /** 案例三：审批绑定的修改前状态核对——批准后现场变化则旧授权失效。 */
  private verifyPreState(approvalId: string): { code: string; reason: string } | undefined {
    const approval = this.store.getApproval(approvalId);
    if (!approval?.pre_state_json) return undefined;
    const pre = JSON.parse(approval.pre_state_json) as {
      kind: "file" | "command";
      ref: string;
      sha256?: string;
    };
    const context = JSON.parse(approval.context_json) as ExecutionContext;
    if (pre.kind === "file") {
      const root = context.task?.workspaceRoot;
      if (!root) return undefined;
      const current = fileShaOrAbsent(join(root, pre.ref));
      const expected = pre.sha256 ?? "absent";
      if (current !== expected) {
        return {
          code: "APPROVAL_FILE_CHANGED",
          reason: `审批后目标文件已变化：${pre.ref}（审批时 ${expected.slice(0, 12)} → 当前 ${current.slice(0, 12)}），请重新审批`,
        };
      }
      return undefined;
    }
    const args = JSON.parse(approval.args_json) as Record<string, unknown>;
    const recomputed = computePreState(context, this.registry.getByModelName(approval.tool_name), args);
    if (recomputed?.ref !== pre.ref) {
      return {
        code: "APPROVAL_COMMAND_CHANGED",
        reason: `审批后命令已变化：${pre.ref} → ${recomputed?.ref ?? "?"}`,
      };
    }
    return undefined;
  }

  /** 案例四：在途审批（executing 无结果）恢复——核对现场三分支。 */
  resolveInflight(
    context: ExecutionContext,
    approval: ApprovalRecord,
  ): { kind: "already-applied" | "voided" | "unknown" } {
    const args = JSON.parse(approval.args_json) as Record<string, unknown>;
    const storedContext = JSON.parse(approval.context_json) as ExecutionContext;
    const root = context.task?.workspaceRoot ?? storedContext.task?.workspaceRoot;
    const isWrite = approval.tool_name.endsWith("write_file") || approval.tool_name.endsWith("apply_patch");
    if (root && isWrite && typeof args.path === "string") {
      const target = join(root, args.path);
      const content = existsSync(target) ? readFileSync(target, "utf8") : undefined;
      const applied = approval.tool_name.endsWith("write_file")
        ? content !== undefined && content === args.content
        : content !== undefined &&
          (args.replace === "" ? !content.includes(String(args.search)) : content.includes(String(args.replace)));
      if (applied) {
        this.store.addAudit({
          eventType: "tool_execution",
          context,
          toolCallId: approval.tool_call_id,
          toolName: approval.tool_name,
          status: "success",
          code: "RECOVERED_ALREADY_APPLIED",
          input: {},
          output: { recovered: true, detail: "在途审批经现场核对：上次执行已生效，补记事实后继续" },
          latencyMs: 0,
        });
        this.auditedCalls.add(approval.tool_call_id);
        this.store.settleApproval(approval.id, "consumed", "RECOVERED_ALREADY_APPLIED");
        this.store.addTrace({
          traceId: context.traceId,
          eventType: "tool.recovered",
          payload: { tool_call_id: approval.tool_call_id, approval_id: approval.id },
        });
        return { kind: "already-applied" };
      }
      this.store.settleApproval(approval.id, "superseded", "RECOVERY_VOIDED_NOT_APPLIED");
      this.store.addTrace({
        traceId: context.traceId,
        eventType: "tool.recovery_voided",
        payload: { tool_call_id: approval.tool_call_id, approval_id: approval.id, reason: "现场显示未生效，旧授权作废重新审批" },
      });
      return { kind: "voided" };
    }
    this.store.addTrace({
      traceId: context.traceId,
      eventType: "tool.result_unknown",
      payload: { tool_call_id: approval.tool_call_id, approval_id: approval.id },
    });
    return { kind: "unknown" };
  }

  private rejectAfterApproval(
    request: InvokeRequest,
    tool: RegisteredTool,
    approvalId: string,
    code: string,
    reason: string,
  ): InvocationResult {
    this.stopReasonByTrace.set(request.context.traceId, { code, reason });
    this.store.addAudit({
      eventType: "policy_decision",
      context: request.context,
      toolCallId: request.toolCallId,
      toolName: tool.metadata.internalName,
      status: "deny",
      code,
      input: redact(request.args, tool.metadata.sensitiveFields),
    });
    this.store.addTrace({
      traceId: request.context.traceId,
      eventType: "tool.denied",
      payload: { tool_call_id: request.toolCallId, tool_name: request.modelName, code, approval_id: approvalId },
    });
    return { ok: false, action: "deny", code, content: reason, attempts: 0, approvalId };
  }

  async executePreparedById(
    context: ExecutionContext,
    toolCallId: string,
    modelName: string,
    args: Record<string, unknown>,
    autoApprove?: boolean,
  ): Promise<InvocationResult> {
    const prepared = this.prepared.get(toolCallId);
    if (!prepared) {
      return this.invoke({ context, toolCallId, modelName, args, autoApprove });
    }
    this.prepared.delete(toolCallId);
    return this.executePrepared(prepared);
  }

  async executeApproval(id: string, suppliedArgs?: Record<string, unknown>): Promise<InvocationResult> {
    const approval = this.store.getApproval(id);
    if (!approval || approval.status !== "approved") {
      return failure("APPROVAL_NOT_EXECUTABLE", "审批不存在、已过期或已被消费");
    }
    const context = JSON.parse(approval.context_json) as ExecutionContext;
    const storedArgs = JSON.parse(approval.args_json) as Record<string, unknown>;
    const args = suppliedArgs ?? storedArgs;
    const expected = approvalDigest({
      traceId: approval.trace_id,
      toolCallId: approval.tool_call_id,
      toolName: approval.tool_name,
      context,
      args,
    });
    if (expected !== approval.args_digest || canonicalJson(args) !== canonicalJson(storedArgs)) {
      return failure("APPROVAL_BINDING_MISMATCH", "工具参数已变化，旧审批失效");
    }
    if (!this.store.claimApproval(id)) return failure("APPROVAL_NOT_EXECUTABLE", "审批已被其他执行者占用");
    const preStateError = this.verifyPreState(id);
    if (preStateError) {
      this.store.finishApproval(id, "failed", preStateError.code);
      return failure(preStateError.code, preStateError.reason);
    }

    let tool: RegisteredTool;
    let validatedArgs: Record<string, unknown>;
    try {
      tool = this.registry.getByModelName(approval.tool_name);
      validatedArgs = validateToolArguments(
        toolToPi(tool),
        callToPi(approval.tool_call_id, approval.tool_name, args),
      ) as Record<string, unknown>;
      const ruleErrors = applyContractRules(tool.metadata.internalName, validatedArgs);
      if (ruleErrors.length > 0) throw new Error(ruleErrors.join("；"));
      const policy = this.policy.evaluate(context, tool, validatedArgs, { approvalSatisfied: true });
      if (policy.action !== "allow") {
        this.store.finishApproval(id, "failed", policy.code);
        return failure(policy.code, policy.reason);
      }
    } catch (error) {
      this.store.finishApproval(id, "failed", "INVALID_ARGUMENT");
      return failure("INVALID_ARGUMENT", error instanceof Error ? error.message : "参数校验失败");
    }

    // 注意不带 approvalId：claim/verify/finish/supersede 由本方法自己收口，
    // 否则 executePrepared 会二次 claim（executing → APPROVAL_NOT_EXECUTABLE）。
    const result = await this.executePrepared({
      context,
      toolCallId: approval.tool_call_id,
      modelName: approval.tool_name,
      args,
      tool,
      validatedArgs,
    });
    this.store.finishApproval(id, result.ok ? "consumed" : "failed", result.ok ? undefined : result.code);
    if (result.ok) {
      this.store.supersedeOpenApprovals(approval.tool_call_id, id, ["pending", "approved"]);
    }
    return result;
  }

  pendingApproval(traceId: string): string | undefined {
    return this.pendingApprovalByTrace.get(traceId);
  }

  /** Loop 停止原因：审批被拒/等待超时优先于预算判定。 */
  forcedStop(traceId: string): { code: string; reason: string } | undefined {
    return this.stopReasonByTrace.get(traceId);
  }

  wasAudited(toolCallId: string): boolean {
    return this.auditedCalls.has(toolCallId);
  }

  recordPiImmediateFailure(input: {
    context: ExecutionContext;
    toolCallId: string;
    modelName: string;
    args: Record<string, unknown>;
    message: string;
  }): void {
    if (this.wasAudited(input.toolCallId)) return;
    this.reject(
      {
        context: input.context,
        toolCallId: input.toolCallId,
        modelName: input.modelName,
        args: input.args,
      },
      "PI_PREFLIGHT_REJECTED",
      input.message,
    );
  }

  private reject(
    request: InvokeRequest,
    code: string,
    reason: string,
    validatedArgs: Record<string, unknown> = request.args,
  ): InvocationResult {
    let internalName = request.modelName;
    let sensitiveFields: string[] | undefined;
    try {
      const tool = this.registry.getByModelName(request.modelName);
      internalName = tool.metadata.internalName;
      sensitiveFields = tool.metadata.sensitiveFields;
    } catch {
      // 未知调用同样要留审计记录。
    }
    this.store.addAudit({
      eventType: "policy_decision",
      context: request.context,
      toolCallId: request.toolCallId,
      toolName: internalName,
      status: "deny",
      code,
      input: redact(validatedArgs, sensitiveFields),
    });
    this.auditedCalls.add(request.toolCallId);
    this.store.addTrace({
      traceId: request.context.traceId,
      eventType: "tool.denied",
      payload: { tool_call_id: request.toolCallId, tool_name: request.modelName, code },
    });
    return { ok: false, action: "deny", code, content: reason, attempts: 0 };
  }

  private async executePrepared(prepared: PreparedCall): Promise<InvocationResult> {
    // http/auto 路径：审批已批准，执行前先 CAS 占用 + 修改前状态核对。
    if (prepared.approvalId) {
      if (!this.store.claimApproval(prepared.approvalId)) {
        return failure("APPROVAL_NOT_EXECUTABLE", "审批已被其他执行者占用");
      }
      const preStateError = this.verifyPreState(prepared.approvalId);
      if (preStateError) {
        this.store.finishApproval(prepared.approvalId, "failed", preStateError.code);
        return failure(preStateError.code, preStateError.reason);
      }
    }
    const startedAt = Date.now();
    const { tool } = prepared;
    const maxAttempts = tool.metadata.idempotent ? tool.metadata.maxRetries + 1 : 1;
    let lastError: unknown;
    let attemptsUsed = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attemptsUsed = attempt;
      const timeoutController = new AbortController();
      try {
        const output = await runWithDeadline(
          () =>
            tool.handler({
              toolCallId: prepared.toolCallId,
              args: prepared.validatedArgs,
              context: prepared.context,
              signal: timeoutController.signal,
            }),
          tool.metadata.timeoutMs,
          timeoutController,
          // 只有“只读”操作允许超时后重试：超时意味着副作用是否发生不可知，
          // write/execute 重试可能产生重复副作用（幽灵写入）。
          tool.metadata.risk === "read",
        );
        const result = this.success(prepared, output, attempt, Date.now() - startedAt);
        if (prepared.approvalId) {
          this.store.finishApproval(prepared.approvalId, "consumed");
          this.store.supersedeOpenApprovals(prepared.toolCallId, prepared.approvalId, ["pending", "approved"]);
        }
        return result;
      } catch (error) {
        lastError = error;
        const retryable = lastError instanceof ToolRuntimeError && lastError.retryable;
        if (!retryable || attempt >= maxAttempts) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** (attempt - 1), 100)));
      }
    }

    const code = lastError instanceof ToolRuntimeError ? lastError.code : "TOOL_EXECUTION_FAILED";
    const message = lastError instanceof Error ? lastError.message : "工具执行失败";
    this.store.addAudit({
      eventType: "tool_execution",
      context: prepared.context,
      toolCallId: prepared.toolCallId,
      toolName: tool.metadata.internalName,
      status: "error",
      code,
      input: redact(prepared.validatedArgs, tool.metadata.sensitiveFields),
      output: { message },
      latencyMs: Date.now() - startedAt,
    });
    this.auditedCalls.add(prepared.toolCallId);
    this.store.addTrace({
      traceId: prepared.context.traceId,
      eventType: "tool.failed",
      payload: {
        tool_call_id: prepared.toolCallId,
        tool_name: prepared.modelName,
        code,
        attempts: attemptsUsed,
      },
    });
    if (prepared.approvalId) {
      this.store.finishApproval(prepared.approvalId, "failed", code);
    }
    return { ok: false, action: "deny", code, content: message, attempts: attemptsUsed };
  }

  private success(
    prepared: PreparedCall,
    rawOutput: unknown,
    attempts: number,
    latencyMs: number,
    code = "OK",
  ): InvocationResult {
    const output = redact(rawOutput, prepared.tool.metadata.sensitiveFields);
    this.store.addAudit({
      eventType: "tool_execution",
      context: prepared.context,
      toolCallId: prepared.toolCallId,
      toolName: prepared.tool.metadata.internalName,
      status: "success",
      code,
      input: redact(prepared.validatedArgs, prepared.tool.metadata.sensitiveFields),
      output,
      latencyMs,
    });
    this.auditedCalls.add(prepared.toolCallId);
    this.store.addTrace({
      traceId: prepared.context.traceId,
      eventType: "tool.completed",
      payload: {
        tool_call_id: prepared.toolCallId,
        tool_name: prepared.modelName,
        attempts,
        latency_ms: latencyMs,
        code,
      },
    });
    return { ok: true, action: "allow", code, content: output, attempts };
  }
}

async function runWithDeadline<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  controller: AbortController,
  retryOnTimeout = true,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new ToolRuntimeError("TOOL_TIMEOUT", "工具执行超时", retryOnTimeout));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function toolToPi(tool: RegisteredTool): Tool {
  return {
    name: tool.modelName,
    description: tool.metadata.description,
    parameters: tool.metadata.parameters,
  };
}

/** 审批绑定的修改前状态：写工具记目标文件指纹，执行工具记最终命令。 */
export function computePreState(
  context: ExecutionContext,
  tool: RegisteredTool,
  args: Record<string, unknown>,
): { kind: "file" | "command"; ref: string; sha256?: string } | null {
  const internal = tool.metadata.internalName;
  const root = context.task?.workspaceRoot;
  if ((internal === "repo.write_file" || internal === "repo.apply_patch") && root && typeof args.path === "string") {
    return { kind: "file", ref: args.path, sha256: fileShaOrAbsent(join(root, args.path)) };
  }
  if (internal === "repo.run_command" && Array.isArray(args.command)) {
    return { kind: "command", ref: args.command.join(" ") };
  }
  if (internal === "repo.run_test") {
    const ref =
      typeof args.target === "string" && args.target.length > 0
        ? `node --test ${args.target}`
        : (context.task?.testCommand ?? "");
    return { kind: "command", ref };
  }
  return null;
}

function fileShaOrAbsent(absolutePath: string): string {
  if (!existsSync(absolutePath)) return "absent";
  return createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
}

/** 结构化错误明细：从 schema required 里指出第一个缺失字段。 */
function missingRequiredField(tool: RegisteredTool, args: Record<string, unknown>): string | undefined {
  const required = ((tool.metadata.parameters as { required?: string[] }).required ?? []);
  return required.find((field) => !(field in args));
}

function callToPi(id: string, name: string, args: Record<string, unknown>): ToolCall {
  // pi-ai 0.87.1 将 ToolCall.arguments 收紧为 JsonObject，这里做类型断言（运行时行为不变）。
  return { type: "toolCall", id, name, arguments: structuredClone(args) as ToolCall["arguments"] };
}

function summarizeCall(tool: RegisteredTool, args: Record<string, unknown>): string {
  const preview = Object.entries(args)
    .slice(0, 4)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value.slice(0, 60) : JSON.stringify(value).slice(0, 60)}`)
    .join(", ");
  return `${tool.metadata.internalName}(${preview})`;
}

function failure(code: string, message: string): InvocationResult {
  return { ok: false, action: "deny", code, content: message, attempts: 0 };
}

export function redact(value: unknown, configured: string[] = []): unknown {
  const sensitive = new Set(configured.map((item) => item.toLowerCase()));
  if (Array.isArray(value)) return value.map((item) => redact(item, configured));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        sensitive.has(key.toLowerCase()) || GENERIC_SENSITIVE_KEYS.test(key) ? "***" : redact(item, configured),
      ]),
    );
  }
  return value;
}
