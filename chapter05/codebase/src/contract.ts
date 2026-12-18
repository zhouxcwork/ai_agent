import type { RegisteredTool } from "./domain.js";

/**
 * 参数契约：typebox 之外的补充规则（跨字段/语义约束），在 validateToolArguments
 * 通过后、进入 handler 前执行；返回错误列表，非空即 INVALID_ARGUMENT，不进 handler。
 */
export function applyContractRules(internalName: string, args: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && /[\u0000-\u0008\u000b-\u001f]/.test(value)) {
      errors.push(`参数 ${key} 含控制字符`);
    }
  }
  switch (internalName) {
    case "repo.apply_patch": {
      const search = args.search;
      const replace = args.replace ?? "";
      if (typeof search === "string" && search === replace) errors.push("补丁无变化：search 与 replace 相同");
      if (typeof search === "string" && search.trim().length === 0) errors.push("search 不能为纯空白");
      errors.push(...writablePathRules(args));
      break;
    }
    case "repo.run_command": {
      const command = args.command;
      if (Array.isArray(command) && typeof command[0] === "string") {
        if (/\s/.test(command[0])) errors.push("command[0] 不能含空白（argv 直执行，无 shell 解析）");
        if (/[|;&`$<>]/.test(command[0])) errors.push("command[0] 不能含 shell 元字符");
      }
      break;
    }
    case "repo.write_file":
      errors.push(...writablePathRules(args));
      break;
    case "memory.remember": {
      if (typeof args.id === "string") errors.push(...memoryIdRules(args.id));
      if (typeof args.type === "string" && args.type.trim().length === 0) {
        errors.push("type 不能为纯空白（OKF 必填）");
      }
      break;
    }
    case "memory.recall":
      if (args.id !== undefined && args.query !== undefined) errors.push("id 与 query 只能提供一个");
      break;
    case "rag.query": {
      const question = args.question;
      if (typeof question === "string" && question.trim().length === 0) {
        errors.push("question 不能为纯空白（须为非空自然语言问题）");
      }
      break;
    }
    default:
      break;
  }
  return errors;
}

function writablePathRules(args: Record<string, unknown>): string[] {
  const path = args.path;
  if (typeof path === "string" && (path.startsWith("node_modules/") || path.startsWith("dist/"))) {
    return ["目标路径在只读目录内：node_modules/ 或 dist/"];
  }
  return [];
}

/** 记忆概念 ID 规则：非绝对路径、无 .. 穿越与空段、无保留名 index/log（契约层前置，MemoryStore 兜底复检）。 */
function memoryIdRules(id: string): string[] {
  const normalized = id.trim().replace(/\.md$/i, "");
  if (normalized.length === 0) return ["概念 id 不能为空"];
  if (id.startsWith("/") || /^[A-Za-z]:/.test(id) || id.includes("\\")) {
    return ["概念 id 必须是 bundle 内相对路径（禁止绝对路径）"];
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return ["概念 id 含非法路径段（.. 或空段）"];
  }
  const base = segments[segments.length - 1]?.toLowerCase() ?? "";
  if (base === "index" || base === "log") return ["概念 id 不能使用保留名 index/log"];
  return [];
}

/** CLI contract 子命令：渲染十三件工具的输入/输出契约表。 */
export function renderContract(tools: RegisteredTool[]): string {
  const header = "| 工具 | 模型名 | risk | 审批 | 输入 → 输出（必填加粗） |";
  const separator = "|---|---|---|---|---|";
  const rows = tools.map((tool) => {
    const schema = tool.metadata.parameters as { required?: string[] };
    const required = new Set(schema.required ?? []);
    const properties = ((tool.metadata.parameters as { properties?: Record<string, unknown> }).properties ?? {});
    const signature = Object.keys(properties)
      .map((name) => (required.has(name) ? `**${name}**` : name))
      .join(", ");
    const approval = tool.metadata.requiresConfirmation ? "按任务策略" : "自动执行";
    return `| ${tool.metadata.internalName} | ${tool.modelName} | ${tool.metadata.risk} | ${approval} | (${signature}) ${tool.metadata.description} |`;
  });
  return [header, separator, ...rows].join("\n");
}
