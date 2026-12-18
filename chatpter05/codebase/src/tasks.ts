import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import type { ApprovalGate, ApprovalVia, TaskRuntimeInfo } from "./domain.js";

export interface TaskConfig extends TaskRuntimeInfo {
  /** 触发关键词（matchTask 命中数多者优先，平局长词优先）。 */
  match: string[];
  /** 离线决策脚本（config/scripts/ 下相对路径）。 */
  script?: string;
}

/** 任务解释器：tasks.yaml（每类任务一个条目）→ TaskConfig。 */
export function loadTasks(path: string): TaskConfig[] {
  const raw = parse(readFileSync(path, "utf8")) as any;
  const directory = resolve(path, "..");
  const tasks: TaskConfig[] = [];
  for (const [id, entry] of Object.entries<any>(raw.tasks ?? {})) {
    tasks.push({
      taskId: id,
      displayName: entry.display_name ?? id,
      match: (entry.match ?? []).map(String),
      workspaceRoot: resolve(directory, entry.workspace),
      script: entry.script ? resolve(directory, entry.script) : undefined,
      brief: entry.brief ?? "",
      deliverable: {
        type: entry.deliverable?.type === "tests_pass" ? "tests_pass" : "file",
        path: entry.deliverable?.path,
        testCommand: entry.deliverable?.test_command,
      },
      testCommand: entry.test_command,
      budget: {
        maxTurns: entry.budget?.max_turns,
        maxToolCalls: entry.budget?.max_tool_calls,
      },
      denyWriteExtra: (entry.deny_write_extra ?? []).map(String),
      allowWriteExtra: (entry.allow_write_extra ?? []).map(String),
      approval: {
        gate: parseTaskGate(entry.approval?.gate),
        via: entry.approval?.via === "auto" ? "auto" : "hitl",
        approvers: (entry.approval?.approvers ?? []).map(String),
      },
    });
  }
  return tasks;
}

function parseTaskGate(value: unknown): ApprovalGate {
  if (value === "auto" || value === "none") return value;
  if (Array.isArray(value)) return value.map(String);
  return "auto";
}

export type { ApprovalVia };

/** 关键词匹配：命中数多者优先；平局时关键词总长更长者优先（更具体的任务赢）。 */
export function matchTask(prompt: string, tasks: TaskConfig[]): TaskConfig | undefined {
  let best: { task: TaskConfig; hits: number; weight: number } | undefined;
  for (const task of tasks) {
    const matched = task.match.filter((keyword) => prompt.includes(keyword));
    if (matched.length === 0) continue;
    const weight = matched.reduce((total, keyword) => total + keyword.length, 0);
    if (!best || matched.length > best.hits || (matched.length === best.hits && weight > best.weight)) {
      best = { task, hits: matched.length, weight };
    }
  }
  return best?.task;
}
