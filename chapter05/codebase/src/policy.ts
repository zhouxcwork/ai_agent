import type {
  ApprovalGate,
  ExecutionContext,
  PolicyConfig,
  PolicyDecision,
  RegisteredTool,
} from "./domain.js";

export class PolicyEngine {
  constructor(private readonly config: PolicyConfig) {}

  permissionsFor(context: ExecutionContext): Set<string> {
    return new Set(context.roles.flatMap((role) => this.config.rolePermissions[role] ?? []));
  }

  isVisible(context: ExecutionContext, internalName: string): boolean {
    return (this.config.agentToolAllowlist[context.agentName] ?? []).some((pattern) =>
      pattern.endsWith("*") ? internalName.startsWith(pattern.slice(0, -1)) : internalName === pattern,
    );
  }

  /** 任务级审批 gate：auto=write/execute 全过审；none=不过审；名单=命中才过审。 */
  requiresApproval(context: ExecutionContext, tool: RegisteredTool): boolean {
    const gate: ApprovalGate = context.task?.approval.gate ?? "auto";
    if (gate === "none") return false;
    if (gate === "auto") return tool.metadata.risk !== "read";
    return gate.includes(tool.metadata.internalName);
  }

  evaluate(
    context: ExecutionContext,
    tool: RegisteredTool,
    _args: Record<string, unknown>,
    options: { approvalSatisfied?: boolean } = {},
  ): PolicyDecision {
    if (!this.isVisible(context, tool.metadata.internalName)) {
      return { action: "deny", code: "TOOL_NOT_VISIBLE", reason: "工具不在当前 Agent 白名单中" };
    }

    const permissions = this.permissionsFor(context);
    const missing = tool.metadata.permissions.filter((permission) => !permissions.has(permission));
    if (missing.length > 0) {
      return { action: "deny", code: "RBAC_DENIED", reason: `缺少权限: ${missing.join(", ")}` };
    }

    if (tool.metadata.requiresConfirmation && this.requiresApproval(context, tool) && !options.approvalSatisfied) {
      return { action: "confirm", code: "APPROVAL_REQUIRED", reason: "该动作必须绑定参数后由人确认" };
    }

    return { action: "allow", code: "OK", reason: "策略检查通过" };
  }
}
