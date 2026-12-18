import { statSync } from "node:fs";
import type { ExecutionContext } from "../domain.js";
import { ToolRuntimeError } from "../domain.js";
import type { Sandbox } from "../sandbox.js";

export interface WorkspacePaths {
  root: string;
  denyWriteExtra: string[];
  allowWriteExtra: string[];
}

/** 从执行上下文取工作区；未领任务时退回沙箱默认根（只读兜底）。 */
export function workspaceOf(context: ExecutionContext, sandboxRoot: string): WorkspacePaths {
  if (context.task) {
    return {
      root: context.task.workspaceRoot,
      denyWriteExtra: context.task.denyWriteExtra,
      allowWriteExtra: context.task.allowWriteExtra,
    };
  }
  return { root: sandboxRoot, denyWriteExtra: [], allowWriteExtra: [] };
}

export function assertReadable(sandbox: Sandbox, context: ExecutionContext, sandboxRoot: string, rawPath: string): {
  absolutePath: string;
  relativePath: string;
} {
  const { root } = workspaceOf(context, sandboxRoot);
  return sandbox.resolveWithin(root, rawPath, "read");
}

export function assertWritable(
  sandbox: Sandbox,
  context: ExecutionContext,
  sandboxRoot: string,
  rawPath: string,
): { absolutePath: string; relativePath: string } {
  const { root, denyWriteExtra, allowWriteExtra } = workspaceOf(context, sandboxRoot);
  return sandbox.resolveWithin(root, rawPath, "write", denyWriteExtra, allowWriteExtra);
}

/** 二进制内容不注入模型：按扩展名 + NUL 字节探测。 */
export function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  return buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0);
}

export function statType(absolutePath: string): "file" | "directory" | "symlink" | "other" {
  const info = statSync(absolutePath);
  if (info.isFile()) return "file";
  if (info.isDirectory()) return "directory";
  if (info.isSymbolicLink()) return "symlink";
  return "other";
}

export function notFound(what: string, path: string): ToolRuntimeError {
  return new ToolRuntimeError("TARGET_NOT_FOUND", `${what}不存在：${path}`);
}
