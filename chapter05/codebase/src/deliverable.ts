import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TaskRuntimeInfo } from "./domain.js";

export interface DeliverableCheck {
  ok: boolean;
  missing: string[];
  detail?: string;
}

/** 交付物核对：file 型=存在且非空；tests_pass 型=test_command 退出码 0。 */
export function checkDeliverable(task: TaskRuntimeInfo | undefined): DeliverableCheck {
  if (!task) {
    return { ok: false, missing: ["未领取任务：没有交付物契约"] };
  }
  if (task.deliverable.type === "file") {
    const relativePath = task.deliverable.path;
    if (!relativePath) return { ok: false, missing: ["任务未配置交付物路径"] };
    const absolutePath = join(task.workspaceRoot, relativePath);
    if (!existsSync(absolutePath)) {
      return { ok: false, missing: [`交付物缺失：${relativePath}`] };
    }
    if (statSync(absolutePath).size === 0) {
      return { ok: false, missing: [`交付物为空文件：${relativePath}`] };
    }
    return { ok: true, missing: [], detail: `${relativePath}（${statSync(absolutePath).size} 字节）` };
  }
  const command = task.deliverable.testCommand ?? task.testCommand;
  if (!command) return { ok: false, missing: ["任务未配置 test_command"] };
  const [bin, ...argv] = command.trim().split(/\s+/);
  const result = spawnSync(bin, argv, {
    cwd: task.workspaceRoot,
    timeout: 120_000,
    encoding: "utf8",
  });
  if (result.status === 0) {
    return { ok: true, missing: [], detail: `${command} 退出码 0` };
  }
  const tail = (result.stdout ?? "").trim().split("\n").slice(-3).join(" / ");
  return {
    ok: false,
    missing: [`测试未全绿：${command} 退出码 ${result.status ?? "null"}`],
    detail: tail || undefined,
  };
}
