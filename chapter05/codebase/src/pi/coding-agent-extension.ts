import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../config.js";
import { buildPlatform, executionContext, type Platform } from "../platform.js";
import { createModelProvider } from "./provider.js";
import { matchTask } from "../tasks.js";

/** pi CLI 交互式扩展：把十三件工具（仓库十件 + 记忆两件 + 检索一件）挂进 pi，全部经 Runtime 管线。 */
export default function codebaseAgentExtension(pi: ExtensionAPI): void {
  const initialConfig = loadConfig();
  pi.registerProvider(createModelProvider(initialConfig));
  pi.registerFlag("agent-user-id", { description: "业务用户 ID", type: "string", default: "trainer-1" });
  pi.registerFlag("agent-tenant-id", { description: "租户 ID", type: "string", default: "tenant_lab" });
  pi.registerFlag("agent-roles", { description: "逗号分隔角色", type: "string", default: "engineer" });
  pi.registerFlag("agent-task", { description: "任务 ID（understand-login / fix-session）", type: "string", default: "" });
  pi.registerFlag("agent-decider", { description: "审批通道：hitl | auto", type: "string", default: "hitl" });

  let platform: Platform | undefined;
  const traceId = randomUUID();

  pi.on("session_start", async (_event, ctx) => {
    platform = buildPlatform({ workspace: process.env.PLATFORM_WORKSPACE });
    const task = matchTask(String(pi.getFlag("agent-task")), platform.tasks) ?? undefined;
    const context = executionContext({
      traceId,
      requestId: randomUUID(),
      userId: String(pi.getFlag("agent-user-id")),
      tenantId: String(pi.getFlag("agent-tenant-id")),
      roles: String(pi.getFlag("agent-roles")).split(",").map((item) => item.trim()).filter(Boolean),
      task,
    });
    const autoApprove = String(pi.getFlag("agent-decider")) === "auto";

    for (const tool of platform.registry.snapshot(context, platform.policy)) {
      pi.registerTool({
        name: tool.modelName,
        label: tool.metadata.internalName,
        description: tool.metadata.description,
        promptSnippet: `${tool.metadata.internalName}（${tool.metadata.risk}）`,
        promptGuidelines: [`${tool.modelName} 的调用必须服从 Runtime 契约、权限、审批与预算结果。`],
        parameters: tool.metadata.parameters,
        executionMode: tool.metadata.executionMode,
        async execute(toolCallId, params) {
          const result = await platform!.runtime.invoke({
            context,
            toolCallId,
            modelName: tool.modelName,
            args: params as Record<string, unknown>,
            autoApprove,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            details: { governed: true, trace_id: traceId, code: result.code, approval_id: result.approvalId },
            isError: !result.ok,
          };
        },
      });
    }
    ctx.ui.notify(`Codebase Agent 已加载（task=${task?.taskId ?? "无"}，trace=${traceId}）`, "info");
  });

  pi.on("tool_result", (event) => {
    if (!platform || platform.runtime.wasAudited(event.toolCallId)) return;
    platform.store.addTrace({
      traceId,
      eventType: "pi-coding-agent.tool_result",
      payload: { tool_call_id: event.toolCallId, tool_name: event.toolName, is_error: event.isError },
    });
  });

  pi.on("session_shutdown", () => {
    platform?.close();
    platform = undefined;
  });
}
