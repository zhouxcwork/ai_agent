import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
import type { ManagedTool } from "../domain.js";
import { ToolRuntimeError } from "../domain.js";
import type { Sandbox } from "../sandbox.js";
import { requiredString } from "./args.js";
import { assertReadable, assertWritable } from "./fs-shared.js";

/** 两件写入工具：write_file / apply_patch（锚点唯一替换 + 幂等重放）。 */
export function createWriteTools(sandbox: Sandbox, sandboxRoot: string): ManagedTool[] {
  const writeFile: ManagedTool = {
    metadata: {
      internalName: "repo.write_file",
      version: "1.0.0",
      description:
        "写入整个文件。输入：文件路径、写入内容、覆盖规则（error=已存在即拒绝 / overwrite=覆盖）；输出：写入路径、创建或覆盖结果与字节数。",
      parameters: Type.Object(
        {
          path: Type.String({ description: "工作区内相对文件路径" }),
          content: Type.String({ maxLength: 200_000, description: "写入内容" }),
          overwrite: Type.Optional(
            Type.Union([Type.Literal("error"), Type.Literal("overwrite")], {
              description: "覆盖规则，默认 error",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      risk: "write",
      permissions: ["repo:write"],
      requiresConfirmation: true,
      timeoutMs: 10_000,
      maxRetries: 0,
      idempotent: true,
      executionMode: "sequential",
    },
    async handler({ args, context }) {
      const rawPath = requiredString(args, "path");
      const content = requiredString(args, "content");
      const overwrite = args.overwrite === "overwrite";
      const resolved = assertWritable(sandbox, context, sandboxRoot, rawPath);
      const exists = existsSync(resolved.absolutePath);
      if (exists && !overwrite) {
        throw new ToolRuntimeError("OVERWRITE_DENIED", `文件已存在且未允许覆盖：${resolved.relativePath}`);
      }
      mkdirSync(dirname(resolved.absolutePath), { recursive: true });
      writeFileSync(resolved.absolutePath, content, "utf8");
      return {
        path: resolved.relativePath,
        result: exists ? "overwritten" : "created",
        bytes: Buffer.byteLength(content, "utf8"),
      };
    },
  };

  const applyPatch: ManagedTool = {
    metadata: {
      internalName: "repo.apply_patch",
      version: "1.0.0",
      description:
        "对目标文件做锚点唯一替换的最小补丁。输入：目标文件、补丁内容（search 待替换片段 + replace 替换结果）；输出：应用结果与变更摘要；锚点不唯一或未找到时说明匹配问题。",
      parameters: Type.Object(
        {
          path: Type.String({ description: "工作区内相对文件路径" }),
          search: Type.String({ minLength: 1, maxLength: 20_000, description: "待替换片段（必须在文件中唯一）" }),
          replace: Type.String({ maxLength: 20_000, description: "替换结果（可为空串=删除片段）" }),
        },
        { additionalProperties: false },
      ),
      risk: "write",
      permissions: ["repo:write"],
      requiresConfirmation: true,
      timeoutMs: 10_000,
      maxRetries: 0,
      idempotent: true,
      executionMode: "sequential",
    },
    async handler({ args, context }) {
      const rawPath = requiredString(args, "path");
      const search = requiredString(args, "search");
      const replace = typeof args.replace === "string" ? args.replace : "";
      const readable = assertReadable(sandbox, context, sandboxRoot, rawPath);
      const writable = assertWritable(sandbox, context, sandboxRoot, rawPath);
      let content: string;
      try {
        content = readFileSync(readable.absolutePath, "utf8");
      } catch {
        throw new ToolRuntimeError("TARGET_NOT_FOUND", `目标文件不存在：${readable.relativePath}`);
      }
      const occurrences = content.split(search).length - 1;
      if (occurrences === 0) {
        // 幂等重放：锚点已消失且替换结果已就位，按已生效放行（审计带 already_applied）。
        if (replace === "" || content.includes(replace)) {
          return {
            path: writable.relativePath,
            applied: true,
            already_applied: true,
            summary: `补丁先前已生效（幂等重放）：${writable.relativePath}`,
          };
        }
        throw new ToolRuntimeError("PATCH_ANCHOR_NOT_FOUND", `未找到待替换片段：${writable.relativePath}`);
      }
      if (occurrences > 1) {
        throw new ToolRuntimeError(
          "PATCH_ANCHOR_NOT_UNIQUE",
          `待替换片段出现 ${occurrences} 次，锚点必须唯一：${writable.relativePath}`,
        );
      }
      const updated = content.replace(search, replace);
      writeFileSync(writable.absolutePath, updated, "utf8");
      return {
        path: writable.relativePath,
        applied: true,
        already_applied: false,
        summary: `已替换 1 处（${search.split("\n").length} 行 → ${replace.split("\n").length} 行）：${writable.relativePath}`,
      };
    },
  };

  return [writeFile, applyPatch];
}
