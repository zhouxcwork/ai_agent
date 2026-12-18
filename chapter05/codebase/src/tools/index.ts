import type { MemoryConfig, RagConfig } from "../config.js";
import type { ManagedTool } from "../domain.js";
import type { Sandbox } from "../sandbox.js";
import { createExecTools } from "./exec.js";
import { createGitTools } from "./git.js";
import { createMemoryTools } from "./memory.js";
import { createRagTools } from "./rag.js";
import { createReadTools } from "./fs-read.js";
import { createWriteTools } from "./fs-write.js";

/** 十三件工具装配：read×4 + write×2 + execute×2 + git×2 + memory×2 + rag×1。 */
export function createCodebaseTools(
  sandbox: Sandbox,
  sandboxRoot: string,
  fallbackTestCommand: string,
  memory: MemoryConfig,
  rag: RagConfig,
): ManagedTool[] {
  return [
    ...createReadTools(sandbox, sandboxRoot),
    ...createWriteTools(sandbox, sandboxRoot),
    ...createExecTools(sandbox, sandboxRoot, fallbackTestCommand),
    ...createGitTools(sandbox, sandboxRoot),
    ...createMemoryTools(memory),
    ...createRagTools(sandbox, rag),
  ];
}
