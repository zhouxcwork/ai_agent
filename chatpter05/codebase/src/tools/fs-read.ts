import { readdirSync, readFileSync, statSync } from "node:fs";
import { Type } from "typebox";
import type { ManagedTool } from "../domain.js";
import { ToolRuntimeError } from "../domain.js";
import type { Sandbox } from "../sandbox.js";
import { Limit, MatchPattern, optionalInteger, optionalString, requiredString } from "./args.js";
import { assertReadable, looksBinary, statType } from "./fs-shared.js";

const DEFAULT_IGNORES = new Set(["node_modules", ".git", "dist"]);

/** 四件只读工具：list_files / search_code / read_file / read_directory。 */
export function createReadTools(sandbox: Sandbox, sandboxRoot: string): ManagedTool[] {
  const listFiles: ManagedTool = {
    metadata: {
      internalName: "repo.list_files",
      version: "1.0.0",
      description:
        "列出工作区内匹配的文件。输入：相对目录（默认根）、匹配条件（路径子串，如 .ts）、数量上限；输出：文件路径列表与类型、是否截断。",
      parameters: Type.Object(
        {
          directory: Type.Optional(Type.String({ maxLength: 512, description: "相对目录，默认根目录" })),
          match: Type.Optional(MatchPattern()),
          limit: Type.Optional(Limit(500)),
        },
        { additionalProperties: false },
      ),
      risk: "read",
      permissions: ["repo:read"],
      requiresConfirmation: false,
      timeoutMs: 10_000,
      maxRetries: 1,
      idempotent: true,
    },
    async handler({ args, context }) {
      const base = optionalString(args, "directory") ?? "";
      const match = optionalString(args, "match");
      const limit = optionalInteger(args, "limit") ?? 100;
      const root = context.task?.workspaceRoot ?? sandboxRoot;
      // 以沙箱解析后的真实路径为基准（task workspace 可能是 /var 符号链接路径），
      // 否则相对路径计算会拿到整段绝对路径。
      const rootReal = sandbox.resolveWithin(root, ".", "read").absolutePath;
      const baseResolved = sandbox.resolveWithin(root, base === "" ? "." : base, "read");
      const files: { path: string; type: string }[] = [];
      let total = 0;
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (DEFAULT_IGNORES.has(entry.name)) continue;
          const absolute = `${dir}/${entry.name}`;
          if (entry.isDirectory()) {
            walk(absolute);
            continue;
          }
          const relativePath = relativeOf(rootReal, absolute);
          if (match && !relativePath.includes(match)) continue;
          total += 1;
          if (files.length < limit) files.push({ path: relativePath, type: entry.isFile() ? "file" : "other" });
        }
      };
      walk(baseResolved.absolutePath);
      return { files, total, truncated: total > files.length, base: base || "." };
    },
  };

  const searchCode: ManagedTool = {
    metadata: {
      internalName: "repo.search_code",
      version: "1.0.0",
      description:
        "在工作区内搜索文本。输入：搜索内容（子串）、搜索范围（相对目录，默认根）、结果上限；输出：命中文件、行号、代码片段，是否截断。",
      parameters: Type.Object(
        {
          query: Type.String({ minLength: 1, maxLength: 256, description: "搜索内容（子串）" }),
          directory: Type.Optional(Type.String({ maxLength: 512, description: "相对目录，默认根目录" })),
          limit: Type.Optional(Limit(200)),
        },
        { additionalProperties: false },
      ),
      risk: "read",
      permissions: ["repo:read"],
      requiresConfirmation: false,
      timeoutMs: 15_000,
      maxRetries: 1,
      idempotent: true,
    },
    async handler({ args, context }) {
      const query = requiredString(args, "query");
      const base = optionalString(args, "directory") ?? "";
      const limit = optionalInteger(args, "limit") ?? 20;
      const root = context.task?.workspaceRoot ?? sandboxRoot;
      const rootReal = sandbox.resolveWithin(root, ".", "read").absolutePath;
      const baseResolved = sandbox.resolveWithin(root, base === "" ? "." : base, "read");
      const matches: { path: string; line: number; snippet: string }[] = [];
      let total = 0;
      const textFiles: string[] = [];
      collectTextFiles(baseResolved.absolutePath, rootReal, textFiles, sandbox.readBudgetBytes());
      for (const file of textFiles) {
        const content = readFileSync(file, "utf8");
        const lines = content.split("\n");
        for (let index = 0; index < lines.length; index += 1) {
          if (!lines[index].includes(query)) continue;
          total += 1;
          if (matches.length < limit) {
            matches.push({
              path: relativeOf(rootReal, file),
              line: index + 1,
              snippet: sandbox.clip(lines[index].trim().slice(0, 200)).content,
            });
          }
        }
      }
      return { matches, total, truncated: total > matches.length };
    },
  };

  const readFile: ManagedTool = {
    metadata: {
      internalName: "repo.read_file",
      version: "1.0.0",
      description:
        "读取单个文本文件。输入：文件路径、可选起始行与读取行数；输出：文件内容、实际行号范围、总行数，是否截断。",
      parameters: Type.Object(
        {
          path: Type.String({ description: "工作区内相对文件路径" }),
          start_line: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000, description: "起始行（1 起）" })),
          max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "读取行数上限" })),
        },
        { additionalProperties: false },
      ),
      risk: "read",
      permissions: ["repo:read"],
      requiresConfirmation: false,
      timeoutMs: 10_000,
      maxRetries: 1,
      idempotent: true,
    },
    async handler({ args, context }) {
      const rawPath = requiredString(args, "path");
      const startLine = optionalInteger(args, "start_line") ?? 1;
      const maxLines = optionalInteger(args, "max_lines") ?? 400;
      const resolved = assertReadable(sandbox, context, sandboxRoot, rawPath);
      let info;
      try {
        info = statSync(resolved.absolutePath);
      } catch {
        throw notFoundTarget(resolved.relativePath);
      }
      if (!info.isFile()) throw new ToolRuntimeError("TARGET_NOT_FILE", `不是普通文件：${resolved.relativePath}`);
      const buffer = readFileSync(resolved.absolutePath);
      if (looksBinary(buffer)) {
        throw new ToolRuntimeError("BINARY_FILE_DENIED", `二进制文件不注入上下文：${resolved.relativePath}`);
      }
      const allLines = buffer.toString("utf8").split("\n");
      const totalLines = allLines.length;
      const begin = Math.min(startLine, totalLines);
      const slice = allLines.slice(begin - 1, begin - 1 + maxLines);
      const content = slice.join("\n");
      const clipped = sandbox.clip(content);
      return {
        path: resolved.relativePath,
        content: clipped.content,
        start_line: begin,
        end_line: begin - 1 + slice.length,
        total_lines: totalLines,
        truncated: clipped.truncated || begin - 1 + maxLines < totalLines,
        content_sha256: clipped.sha256,
      };
    },
  };

  const readDirectory: ManagedTool = {
    metadata: {
      internalName: "repo.read_directory",
      version: "1.0.0",
      description: "读取目录的直接子项。输入：目录路径（默认根）；输出：当前目录的直接子项及类型（file/directory）。",
      parameters: Type.Object(
        { path: Type.Optional(Type.String({ maxLength: 512, description: "相对目录，默认根目录" })) },
        { additionalProperties: false },
      ),
      risk: "read",
      permissions: ["repo:read"],
      requiresConfirmation: false,
      timeoutMs: 10_000,
      maxRetries: 1,
      idempotent: true,
    },
    async handler({ args, context }) {
      const rawPath = optionalString(args, "path") ?? ".";
      const resolved = assertReadable(sandbox, context, sandboxRoot, rawPath);
      let entries;
      try {
        entries = readdirSync(resolved.absolutePath, { withFileTypes: true });
      } catch {
        throw notFoundTarget(resolved.relativePath);
      }
      return {
        path: resolved.relativePath,
        entries: entries
          .filter((entry) => !DEFAULT_IGNORES.has(entry.name) || entry.name === ".git")
          .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      };
    },
  };

  return [listFiles, searchCode, readFile, readDirectory];
}

function collectTextFiles(dir: string, root: string, sink: string[], budget: number): void {
  if (sink.length > 2000) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (DEFAULT_IGNORES.has(entry.name)) continue;
    const absolute = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      collectTextFiles(absolute, root, sink, budget);
      continue;
    }
    try {
      if (statSync(absolute).size > budget) continue;
      if (looksBinary(readFileSync(absolute).subarray(0, 4096))) continue;
      sink.push(absolute);
    } catch {
      // 单文件读取失败（权限等）不影响整体搜索。
    }
  }
}

function relativeOf(root: string, absolutePath: string): string {
  return absolutePath.startsWith(`${root}/`) ? absolutePath.slice(root.length + 1) : absolutePath;
}

function notFoundTarget(path: string): ToolRuntimeError {
  return new ToolRuntimeError("TARGET_NOT_FOUND", `目标不存在：${path}`);
}
