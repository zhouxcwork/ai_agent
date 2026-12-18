import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { checkDeliverable } from "../deliverable.js";
import type { ExecutionContext } from "../domain.js";
import { toModelToolName } from "../name-mapping.js";
import type { Platform } from "../platform.js";
import type { AgentRunResult } from "./agent-runner.js";

export interface ScriptToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ScriptStep {
  text?: string;
  tool_calls: ScriptToolCall[];
}

export interface DecisionScript {
  name: string;
  steps: ScriptStep[];
}

/** 离线决策脚本（config/scripts/*.yaml）可逐字重跑。 */
export function loadScript(path: string): DecisionScript {
  const raw = parse(readFileSync(path, "utf8")) as any;
  const steps: ScriptStep[] = (raw.steps ?? []).map((step: any) => ({
    text: step.text,
    tool_calls: (step.tool_calls ?? []).map((call: any) => ({
      name: String(call.name),
      args: call.args ?? {},
    })),
  }));
  return { name: String(raw.name ?? "script"), steps };
}

/** 确定性 tool_call_id：重跑同一脚本时可按账本跳过已执行步骤（断点续跑）。 */
export function scriptToolCallId(scriptName: string, stepIndex: number, callIndex: number): string {
  return `mock:${scriptName}:${stepIndex}:${callIndex}`;
}

/**
 * mock 决策器：逐字重放脚本，全程不调模型。
 * 遇审批（disabled 模式）停在 AWAITING_APPROVAL；已成功执行过的调用直接跳过。
 */
export async function runMockScript(
  platform: Platform,
  context: ExecutionContext,
  scriptPath: string,
  autoApproveAll = false,
  resumeEnabled = true,
): Promise<AgentRunResult> {
  const script = loadScript(scriptPath);
  const guard = platform.runtime.guardFor(context);
  const steps: { tool_call_id: string; tool_name: string; status: string }[] = [];

  for (const [stepIndex, step] of script.steps.entries()) {
    platform.store.addTrace({
      traceId: context.traceId,
      eventType: "script.step",
      payload: { step: stepIndex + 1, total: script.steps.length, text: step.text ?? null },
    });
    guard.observeTurn();
    if (step.text) {
      platform.store.addTrace({
        traceId: context.traceId,
        eventType: "script.decision_text",
        payload: { step: stepIndex + 1, text: step.text },
      });
    }
    for (const [callIndex, call] of step.tool_calls.entries()) {
      const baseCallId = scriptToolCallId(script.name, stepIndex, callIndex);
      // 独立新运行（resumeEnabled=false）附加 traceId，彻底隔离跨会话的成功记录与待审批单（解决 V4 C01）
      const toolCallId = resumeEnabled ? baseCallId : `${baseCallId}:${context.traceId}`;
      const taskId = context.task?.taskId ?? "";
      if (resumeEnabled && taskId && platform.store.hasSucceededToolCall(toolCallId, taskId)) {
        platform.store.addTrace({
          traceId: context.traceId,
          eventType: "script.step_skipped",
          payload: { tool_call_id: toolCallId, reason: "该调用此前已成功执行（断点续跑）" },
        });
        steps.push({ tool_call_id: toolCallId, tool_name: call.name, status: "skipped" });
        continue;
      }
      const result = await platform.runtime.invoke({
        context,
        toolCallId,
        modelName: toModelToolName(call.name),
        args: call.args,
        autoApprove: autoApproveAll,
      });
      if (result.action === "confirm") {
        return mockResult(context, "AWAITING_APPROVAL", "工具调用正在等待人工审批", guard.snapshot(), steps, result.approvalId);
      }
      if (!result.ok) {
        return mockResult(context, result.code, String(result.content), guard.snapshot(), steps, result.approvalId);
      }
      steps.push({ tool_call_id: toolCallId, tool_name: call.name, status: "success" });
    }
  }

  const deliverable = checkDeliverable(context.task);
  platform.store.addTrace({
    traceId: context.traceId,
    eventType: "run.deliverable_checked",
    payload: { ok: deliverable.ok, missing: deliverable.missing, detail: deliverable.detail ?? null },
  });
  const stop = deliverable.ok
    ? { stop: true, code: "COMPLETED", reason: deliverable.detail ?? "交付物核对通过" }
    : { stop: true, code: "DELIVERABLE_INCOMPLETE", reason: deliverable.missing.join("；") };
  return { ...mockResult(context, stop.code, stop.reason, guard.snapshot(), steps), deliverable };
}

function mockResult(
  context: ExecutionContext,
  code: string,
  reason: string,
  budget: Record<string, number>,
  steps: { tool_call_id: string; tool_name: string; status: string }[],
  pendingApprovalId?: string,
): AgentRunResult {
  return {
    trace_id: context.traceId,
    task_id: context.task?.taskId,
    decider: "mock",
    stop: { stop: true, code, reason },
    pending_approval_id: pendingApprovalId,
    deliverable: { ok: false, missing: [reason] },
    budget,
    steps,
  };
}
