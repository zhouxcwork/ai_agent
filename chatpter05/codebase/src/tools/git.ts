import { Type } from "typebox";
import type { ManagedTool } from "../domain.js";
import type { Sandbox } from "../sandbox.js";
import { optionalString } from "./args.js";
import { workspaceOf } from "./fs-shared.js";

/** 两件 git 只读工具：git_diff / git_status（porcelain 解析，输出截断）。 */
export function createGitTools(sandbox: Sandbox, sandboxRoot: string): ManagedTool[] {
  const gitDiff: ManagedTool = {
    metadata: {
      internalName: "repo.git_diff",
      version: "1.0.0",
      description:
        "查看工作区差异。输入：可选的路径范围；输出：实际差异（unified diff）、涉及的文件（含未跟踪），是否截断。",
      parameters: Type.Object(
        { path: Type.Optional(Type.String({ maxLength: 512, description: "限定路径范围（相对）" })) },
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
      const { root } = workspaceOf(context, sandboxRoot);
      const scope = optionalString(args, "path");
      const diffArgv = ["git", "-C", root, "diff"];
      if (scope) diffArgv.push("--", scope);
      const [diffResult, untrackedResult] = await Promise.all([
        sandbox.runCommand(diffArgv, { cwd: root, timeoutMs: 10_000 }),
        sandbox.runCommand(["git", "-C", root, "ls-files", "--others", "--exclude-standard"], {
          cwd: root,
          timeoutMs: 10_000,
        }),
      ]);
      if (diffResult.exitCode !== 0 && diffResult.exitCode !== null) {
        return {
          diff: "",
          files: [],
          untracked: [],
          truncated: false,
          error: sandbox.clip(diffResult.stderr).content,
        };
      }
      const untracked = untrackedResult.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      const clipped = sandbox.clip(diffResult.stdout);
      return {
        diff: clipped.content,
        files: extractDiffFiles(diffResult.stdout),
        untracked,
        truncated: clipped.truncated,
        diff_sha256: clipped.sha256,
        full_chars: clipped.fullLength,
      };
    },
  };

  const gitStatus: ManagedTool = {
    metadata: {
      internalName: "repo.git_status",
      version: "1.0.0",
      description:
        "查看工作区状态。输入：可选的路径范围；输出：已修改、已暂存、未跟踪等文件状态分类列表。",
      parameters: Type.Object(
        { path: Type.Optional(Type.String({ maxLength: 512, description: "限定路径范围（相对）" })) },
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
      const { root } = workspaceOf(context, sandboxRoot);
      const scope = optionalString(args, "path");
      const argv = ["git", "-C", root, "status", "--porcelain"];
      if (scope) argvArgvPush(argv, scope);
      const result = await sandbox.runCommand(argv, { cwd: root, timeoutMs: 10_000 });
      if (result.exitCode !== 0 && result.exitCode !== null) {
        return { modified: [], staged: [], untracked: [], error: sandbox.clip(result.stderr).content };
      }
      const modified: string[] = [];
      const staged: string[] = [];
      const untracked: string[] = [];
      for (const line of result.stdout.split("\n")) {
        if (line.length < 4) continue;
        const xy = line.slice(0, 2);
        const file = line.slice(3).trim();
        if (xy === "??") untracked.push(file);
        else if (xy[0] !== " " && xy[0] !== "?") staged.push(file);
        if (xy[1] !== " " && xy[1] !== "?") modified.push(file);
      }
      return { modified, staged, untracked };
    },
  };

  return [gitDiff, gitStatus];
}

function argvArgvPush(argv: string[], scope: string): void {
  argv.push("--", scope);
}

/** 从 unified diff 提取涉及文件（+++ b/xxx）。 */
export function extractDiffFiles(diff: string): string[] {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) files.add(line.slice(6));
  }
  return [...files];
}
