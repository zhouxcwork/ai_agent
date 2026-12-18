import { randomUUID } from "node:crypto";
import { runAgentLoop, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, Model, StreamFunction, UserMessage } from "@earendil-works/pi-ai";
import { checkDeliverable } from "../deliverable.js";
import { compressHistory } from "../context-budget.js";
import type { ExecutionContext } from "../domain.js";
import type { Platform } from "../platform.js";
import { executionContext, newTraceId } from "../platform.js";
import type { TaskConfig } from "../tasks.js";
import { runMockScript } from "./decider.js";
import { createModelSet } from "./provider.js";
import { renderSystemPrompt } from "./prompt-client.js";

export type DeciderKind = "real" | "auto" | "mock";

export interface AgentRunInput {
  traceId?: string;
  prompt: string;
  decider: DeciderKind;
  roles: string[];
  userId?: string;
  tenantId?: string;
  agentName?: string;
  task?: TaskConfig;
  /** decider=mock 必填：离线决策脚本路径。 */
  scriptPath?: string;
  /** 评估"测试审批器"：所有需审批调用按 by:auto 预授权直过（决定仍全量落账）。 */
  autoApproveAll?: boolean;
  /** 独立新运行：设为 true 时不复用同一 task_id 的历史成功工具调用记录（解决跨工作区干扰）。 */
  freshRun?: boolean;
  /** 注入模型（测试用 faux；缺省走 provider 配置）。 */
  modelOverride?: { model: Model<any>; streamSimple: StreamFunction<any, any> };
  onText?: (delta: string) => void;
}

export interface AgentRunResult {
  trace_id: string;
  task_id?: string;
  decider: DeciderKind;
  stop: { stop: boolean; code: string; reason: string };
  pending_approval_id?: string;
  deliverable: { ok: boolean; missing: string[]; detail?: string };
  budget: Record<string, number>;
  message_count?: number;
  final_answer?: string;
  steps?: { tool_call_id: string; tool_name: string; status: string }[];
}

/** 决策器分派：mock=脚本重放；real/auto=真模型 Loop（auto 为 by:auto 预授权）。 */
export async function runCodebaseAgent(platform: Platform, input: AgentRunInput): Promise<AgentRunResult> {
  const traceId = input.traceId ?? newTraceId();
  const context = executionContext({
    traceId,
    requestId: randomUUID(),
    userId: input.userId ?? "trainer-1",
    tenantId: input.tenantId ?? "tenant_lab",
    roles: input.roles,
    agentName: input.agentName,
    task: input.task,
  });
  platform.store.addTrace({
    traceId,
    eventType: "run.started",
    payload: {
      decider: input.decider,
      task_id: input.task?.taskId ?? null,
      prompt: input.prompt,
      script: input.scriptPath ?? null,
    },
  });
  if (input.decider === "mock") {
    if (!input.scriptPath) throw new Error("decider=mock 需要 --script 指向离线决策脚本");
    const result = await runMockScript(
      platform,
      context,
      input.scriptPath,
      input.autoApproveAll ?? false,
      !(input.freshRun ?? false),
    );
    recordRunFinished(platform, result);
    return result;
  }
  const result = await runModelLoop(platform, context, {
    ...input,
    decider: input.autoApproveAll ? "auto" : input.decider,
  });
  recordRunFinished(platform, result);
  return result;
}

/** 运行终态入账：stop 原因 / 待批审批 / 交付物核对 / 预算，供 CLI 与复核查询。 */
export function recordRunFinished(platform: Platform, result: AgentRunResult): void {
  platform.store.addTrace({
    traceId: result.trace_id,
    eventType: "run.finished",
    payload: {
      decider: result.decider,
      task_id: result.task_id ?? null,
      stop_code: result.stop.code,
      stop_reason: result.stop.reason,
      pending_approval_id: result.pending_approval_id ?? null,
      deliverable: { ok: result.deliverable.ok, missing: result.deliverable.missing, detail: result.deliverable.detail ?? null },
      budget: result.budget,
    },
  });
}

async function runModelLoop(platform: Platform, context: ExecutionContext, input: AgentRunInput): Promise<AgentRunResult> {
  const promptBundle = await renderSystemPrompt(platform.config, context);
  // 长期记忆回读记账：enabled 时总落一条（含 0 概念），说清注入了几个概念、多少字符。
  if (platform.config.memory?.enabled) {
    platform.store.addTrace({
      traceId: context.traceId,
      eventType: "memory.recalled",
      payload: {
        concepts: promptBundle.memory?.concepts ?? 0,
        chars: promptBundle.memory?.chars ?? 0,
        bundle: platform.config.memory.bundle,
      },
    });
  }
  const defaultModels = input.modelOverride ? undefined : createModelSet(platform.config);
  const model = input.modelOverride?.model ?? defaultModels!.model;
  const rawStreamSimple = input.modelOverride?.streamSimple ?? defaultModels!.models.streamSimple.bind(defaultModels!.models);
  const traceState: RequestTraceState = { requestSeq: 0, seenFirstToken: false };
  const streamSimple: StreamFunction<any, any> = (reqModel, reqContext, reqOptions) => {
    traceState.requestSeq += 1;
    traceState.seenFirstToken = false;
    platform.store.addTrace({
      traceId: context.traceId,
      eventType: "pi.request_start",
      payload: {
        request_seq: traceState.requestSeq,
        model: (reqModel as { id?: string } | undefined)?.id ?? model.id,
        timestamp_ms: Date.now(),
      },
    });
    return rawStreamSimple(reqModel, reqContext, reqOptions);
  };
  const guard = platform.runtime.guardFor(context);
  const autoApprove = input.decider === "auto";
  // 交付物缺项受控继续：模型自然停止且缺项时注入提示（上限 2 次，预算由 LoopGuard 兜底）。
  let followUpUsed = 0;
  const tools = platform.registry.snapshot(context, platform.policy).map<AgentTool>((tool) => ({
    name: tool.modelName,
    label: tool.metadata.internalName,
    description: tool.metadata.description,
    parameters: tool.metadata.parameters,
    executionMode: tool.metadata.executionMode,
    async execute(toolCallId, args) {
      const result = await platform.runtime.executePreparedById(
        context,
        toolCallId,
        tool.modelName,
        args as Record<string, unknown>,
        autoApprove,
      );
      if (!result.ok) throw new Error(`${result.code}: ${String(result.content)}`);
      return {
        content: [{ type: "text", text: JSON.stringify(result.content) }],
        details: { code: result.code, attempts: result.attempts, governed: true },
      };
    },
  }));
  const userMessage: UserMessage = { role: "user", content: input.prompt, timestamp: Date.now() };

  // pi 0.87.1 适配①：systemPrompt 字段已移除，System Prompt 作为首条 system 消息传入，
  // convertToLlm 需显式放行 system 角色。
  const systemMessage: Message = { role: "system", content: promptBundle.prompt, timestamp: Date.now() };

  const messages = await runAgentLoop(
    [systemMessage, userMessage],
    { messages: [], tools },
    {
      model,
      convertToLlm: (items) => items.filter(isLlmMessage),
      // 上下文预算：每次 LLM 调用前压缩历史（原地改写，近期轮保留原文）。
      transformContext: async (items) => {
        const report = compressHistory(items, platform.config.runtime.context);
        platform.store.addTrace({
          traceId: context.traceId,
          eventType: "context.rendered",
          payload: {
            compressed_turns: report.compressedTurns,
            before_chars: report.beforeChars,
            after_chars: report.afterChars,
            keep_recent_turns: platform.config.runtime.context.keepRecentTurns,
          },
        });
        return items;
      },
      reasoning: undefined,
      maxTokens: platform.config.model.maxTokens,
      beforeToolCall: async ({ toolCall, args }) => {
        const decision = await platform.runtime.beforePiCall({
          context,
          toolCallId: toolCall.id,
          modelName: toolCall.name,
          args: args as Record<string, unknown>,
          autoApprove,
        });
        return decision.block ? { block: true, reason: decision.reason } : undefined;
      },
      afterToolCall: async ({ result, isError }) => ({
        details: { ...asRecord(result.details), governed: true, trace_id: context.traceId },
        isError,
      }),
      // pi 0.87.1 适配②：原 shouldStopAfterTurn 改为 finishTurn 决策（undefined=继续，end=停止）。
      finishTurn: async () => {
        const forced = platform.runtime.forcedStop(context.traceId);
        if (forced) return { action: "end" };
        const stop = guard.shouldStop(platform.runtime.pendingApproval(context.traceId));
        return stop.stop ? { action: "end" } : undefined;
      },
      // 缺项受控继续：模型停止后核对交付物，缺项则在剩余预算内注入提示再继续。
      getFollowUpMessages: async () => {
        if (followUpUsed >= 2) return [];
        if (!context.task) return []; // --no-route 无任务模式：无契约可查，不注入追问。
        const check = checkDeliverable(context.task);
        if (check.ok) return [];
        followUpUsed += 1;
        platform.store.addTrace({
          traceId: context.traceId,
          eventType: "run.followup_injected",
          payload: { attempt: followUpUsed, missing: check.missing },
        });
        return [
          {
            role: "user",
            content: `交付物核对未通过：${check.missing.join("；")}。请在剩余预算内继续补齐，不要重复已成功的调用。`,
            timestamp: Date.now(),
          } satisfies UserMessage,
        ];
      },
    },
    async (event) => observeEvent(platform, context, guard, event, traceState, model.id, input.onText),
    undefined,
    streamSimple,
  );

  const lastAssistant = [...messages].reverse().find((message): message is AssistantMessage => message.role === "assistant");
  const lastStopReason = (lastAssistant as unknown as { stopReason?: string; errorMessage?: string } | undefined)?.stopReason;
  const lastErrorMsg = (lastAssistant as unknown as { errorMessage?: string } | undefined)?.errorMessage;
  const modelFailed = lastStopReason === "error" || lastStopReason === "aborted";

  // --no-route 无任务模式：无交付物契约，按"已作答"收口（但上游模型明确失败/中止时必须判错，解决 C03）。
  const deliverable = context.task
    ? checkDeliverable(context.task)
    : modelFailed
      ? { ok: false, missing: ["上游模型请求失败"], detail: sanitizePreview(lastErrorMsg ?? "模型调用返回错误") }
      : { ok: true, missing: [], detail: "无任务模式（--no-route）：无交付物契约" };
  platform.store.addTrace({
    traceId: context.traceId,
    eventType: "run.deliverable_checked",
    payload: { ok: deliverable.ok, missing: deliverable.missing, detail: deliverable.detail ?? null },
  });
  const forced = platform.runtime.forcedStop(context.traceId);
  const guardStop = guard.shouldStop(platform.runtime.pendingApproval(context.traceId));
  const stop = forced
    ? { stop: true, code: forced.code, reason: forced.reason }
    : guardStop.stop
      ? { stop: true, code: guardStop.code, reason: guardStop.reason }
      : modelFailed
        ? {
            stop: true,
            code: lastStopReason === "aborted" ? "MODEL_ABORTED" : "MODEL_ERROR",
            reason: sanitizePreview(lastErrorMsg ?? "上游模型请求失败"),
          }
        : deliverable.ok
          ? { stop: true, code: "COMPLETED", reason: deliverable.detail ?? "交付物核对通过" }
          : { stop: true, code: "DELIVERABLE_INCOMPLETE", reason: deliverable.missing.join("；") };

  const finalAnswer =
    lastAssistant?.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("") ?? "";

  return {
    trace_id: context.traceId,
    task_id: context.task?.taskId,
    decider: input.decider,
    stop,
    pending_approval_id: platform.runtime.pendingApproval(context.traceId),
    deliverable,
    budget: guard.snapshot(),
    message_count: messages.length,
    final_answer: finalAnswer,
  };
}

interface RequestTraceState {
  requestSeq: number;
  seenFirstToken: boolean;
}

const PREVIEW_MAX_CHARS = 4000;

function sanitizePreview(text: string): string {
  const clipped = text.length > PREVIEW_MAX_CHARS ? `${text.slice(0, PREVIEW_MAX_CHARS)}…[truncated]` : text;
  return clipped
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***");
}

function extractAssistantSummary(message: AssistantMessage): {
  textPreview: string;
  thinkingPreview: string;
  toolCalls: { id: string; name: string; args_preview: string }[];
} {
  const texts: string[] = [];
  const thinkings: string[] = [];
  const toolCalls: { id: string; name: string; args_preview: string }[] = [];
  for (const part of message.content as unknown as Record<string, unknown>[]) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "thinking" && typeof part.thinking === "string") {
      thinkings.push(part.thinking);
    } else if (part.type === "toolCall") {
      const id = typeof part.id === "string" ? part.id : "";
      const name = typeof part.name === "string" ? part.name : "";
      const argsRaw = JSON.stringify(part.arguments ?? {});
      toolCalls.push({ id, name, args_preview: sanitizePreview(argsRaw.slice(0, 500)) });
    }
  }
  return {
    textPreview: sanitizePreview(texts.join("")),
    thinkingPreview: sanitizePreview(thinkings.join("")),
    toolCalls,
  };
}

async function observeEvent(
  platform: Platform,
  context: ExecutionContext,
  guard: ReturnType<Platform["runtime"]["guardFor"]>,
  event: AgentEvent,
  traceState: RequestTraceState,
  modelId: string,
  onText?: (delta: string) => void,
): Promise<void> {
  if (event.type === "message_update") {
    const inner = event.assistantMessageEvent as { type?: string; delta?: string };
    if (inner.type === "text_delta" && typeof inner.delta === "string") {
      onText?.(inner.delta);
    }
    if (!traceState.seenFirstToken && typeof inner.delta === "string" && inner.delta.length > 0) {
      let firstKind: "text" | "thinking" | "toolcall" | null = null;
      if (inner.type === "text_delta") firstKind = "text";
      else if (inner.type === "thinking_delta") firstKind = "thinking";
      else if (inner.type === "toolcall_delta") firstKind = "toolcall";
      if (firstKind) {
        traceState.seenFirstToken = true;
        platform.store.addTrace({
          traceId: context.traceId,
          eventType: "pi.first_token",
          payload: {
            request_seq: traceState.requestSeq,
            role: "assistant",
            first_output_kind: firstKind,
            timestamp_ms: Date.now(),
          },
        });
      }
    }
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    guard.observeAssistantUsage({
      totalTokens: event.message.usage.totalTokens,
      costUsd: event.message.usage.cost.total,
    });
  }
  if (event.type === "turn_end") guard.observeTurn();
  if (event.type === "tool_execution_end" && event.isError && !platform.runtime.wasAudited(event.toolCallId)) {
    platform.runtime.recordPiImmediateFailure({
      context,
      toolCallId: event.toolCallId,
      modelName: event.toolName,
      args: {},
      message: event.result.content
        .map((part: { type: string; text?: string }) => (part.type === "text" ? part.text ?? "" : "[image]"))
        .join("\n"),
    });
  }
  platform.store.addTrace({
    traceId: context.traceId,
    eventType: `pi.${event.type}`,
    payload: summarizeEvent(event, traceState.requestSeq, modelId),
  });
}

function summarizeEvent(event: AgentEvent, requestSeq: number, modelId: string): Record<string, unknown> {
  if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
    return { tool_call_id: event.toolCallId, tool_name: event.toolName, is_error: "isError" in event ? event.isError : false };
  }
  if (event.type === "turn_end") return { tool_result_count: event.toolResults.length };
  if (event.type === "message_start") {
    const role = "message" in event && event.message ? (event.message as { role?: string }).role : undefined;
    return {
      request_seq: role === "assistant" ? requestSeq : undefined,
      role,
      model: role === "assistant" ? modelId : undefined,
    };
  }
  if (event.type === "message_end") {
    if (event.message.role === "assistant") {
      const assistant = event.message as AssistantMessage;
      const summary = extractAssistantSummary(assistant);
      const usage = assistant.usage as {
        input?: number;
        output?: number;
        totalTokens?: number;
        cost?: { total?: number };
      } | undefined;
      return {
        request_seq: requestSeq,
        role: "assistant",
        model: (assistant as unknown as { model?: string }).model ?? modelId,
        stop_reason: (assistant as unknown as { stopReason?: string }).stopReason ?? null,
        text_preview: summary.textPreview,
        thinking_preview: summary.thinkingPreview,
        tool_calls: summary.toolCalls,
        usage: usage
          ? {
              input: usage.input ?? 0,
              output: usage.output ?? 0,
              total: usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0),
              cost_usd: usage.cost?.total ?? 0,
            }
          : undefined,
      };
    }
    return { role: event.message.role };
  }
  return { type: event.type };
}

// pi 0.87.1 适配③（同基础工程）：convertToLlm 放行 system 首条消息。
function isLlmMessage(message: any): message is Message {
  return message.role === "system" || message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
