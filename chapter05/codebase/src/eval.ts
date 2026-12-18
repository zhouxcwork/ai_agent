import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { buildPlatform, type Platform } from "./platform.js";
import { runCodebaseAgent } from "./pi/agent-runner.js";
import { loadTasks, type TaskConfig } from "./tasks.js";

export type EvalApprover = "manual" | "auto";

export interface EvalTaskReport {
  task_name: string;
  run_id: string;
  decider: string;
  approver: EvalApprover;
  /** 执行状态与停止原因（AWAITING_APPROVAL / COMPLETED / DELIVERABLE_INCOMPLETE / …）。 */
  status: string;
  status_reason: string;
  /** 验收结论与执行状态分别判断：待审批不得计为完成。 */
  acceptance: "pass" | "pending_approval" | "fail";
  acceptance_detail: string;
  tool_calls: number;
  approvals_total: number;
  approvals_auto: number;
  elapsed_ms: number;
  total_tokens: number;
  deliverable_ref: string;
  diff_summary: string;
  workspace_copy: string;
  database: string;
  not_covered: string[];
}

export interface EvalReport {
  started_at: string;
  approver: EvalApprover;
  tasks: EvalTaskReport[];
  json_path: string;
  markdown_path: string;
}

export interface EvalOptions {
  configPath?: string;
  taskIds?: string[];
  /** manual=跑到待审批即停（不自动批准）；auto=测试审批器（by:auto 预授权，全量落账）。 */
  approver?: EvalApprover;
  /** 覆盖评估输出目录（默认 artifacts/eval-runs/<时间戳>）。 */
  evalDir?: string;
}

/**
 * 评估入口：两类任务各用独立工作副本与独立账本跑一遍，汇总 JSON + Markdown 报告。
 * 待审批任务记为"待审批"，不计为完成；生成报告不等于自动批准。
 */
export async function runEval(options: EvalOptions = {}): Promise<EvalReport> {
  const approver = options.approver ?? "manual";
  const baseConfig = loadConfig(options.configPath);
  const evalDir = options.evalDir ?? `artifacts/eval-runs/${new Date().toISOString().replace(/[:.]/g, "-")}`;
  mkdirSync(evalDir, { recursive: true });

  const selected = options.taskIds?.length
    ? baseConfigTasks(baseConfig, options.taskIds)
    : allTasks(baseConfig);

  const reports: EvalTaskReport[] = [];
  for (const task of selected) {
    reports.push(await evalOneTask(baseConfig, task, approver, evalDir));
  }

  const jsonPath = join(evalDir, "eval_report.json");
  const markdownPath = "artifacts/eval_report.md";
  const report: EvalReport = {
    started_at: new Date().toISOString(),
    approver,
    tasks: reports,
    json_path: jsonPath,
    markdown_path: markdownPath,
  };
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  writeFileSync(join(evalDir, "eval_report.md"), renderMarkdown(report), "utf8");
  mkdirSync("artifacts", { recursive: true });
  writeFileSync(markdownPath, renderMarkdown(report), "utf8");
  return report;
}

function allTasks(config: ReturnType<typeof loadConfig>): TaskConfig[] {
  return loadTasks(config.tasks.file);
}

function baseConfigTasks(config: ReturnType<typeof loadConfig>, taskIds: string[]): TaskConfig[] {
  const tasks = allTasks(config).filter((task) => taskIds.includes(task.taskId));
  const missing = taskIds.filter((id) => !tasks.some((task) => task.taskId === id));
  if (missing.length > 0) throw new Error(`未知任务：${missing.join("、")}`);
  return tasks;
}

async function evalOneTask(
  baseConfig: ReturnType<typeof loadConfig>,
  task: TaskConfig,
  approver: EvalApprover,
  evalDir: string,
): Promise<EvalTaskReport> {
  const taskDir = join(evalDir, task.taskId);
  const workspaceCopy = join(taskDir, "workspace");
  cpSync(task.workspaceRoot, workspaceCopy, { recursive: true });

  // 独立账本 + 副本沙箱根，任务 workspace 指向副本（互不污染）。
  const platform: Platform = buildPlatform({
    configOverride: {
      ...baseConfig,
      runtime: { ...baseConfig.runtime, database: join(taskDir, "platform.db") },
      sandbox: { ...baseConfig.sandbox, root: workspaceCopy },
    },
  });
  const taskCopy: TaskConfig = {
    ...platform.tasks.find((item) => item.taskId === task.taskId)!,
    workspaceRoot: workspaceCopy,
  };
  const notCovered: string[] = [];
  if (!taskCopy.script) notCovered.push("任务无离线决策脚本，已跳过执行");
  notCovered.push("decider=mock（真实模型链路未在评估中验证）");

  const run = taskCopy.script
    ? await runCodebaseAgent(platform, {
        prompt: `${taskCopy.displayName}：${taskCopy.brief}`,
        decider: "mock",
        roles: ["engineer"],
        task: taskCopy,
        scriptPath: taskCopy.script,
        autoApproveAll: approver === "auto",
      })
    : {
        trace_id: "skipped",
        task_id: task.taskId,
        decider: "mock" as const,
        stop: { stop: true, code: "SKIPPED_NO_SCRIPT", reason: "任务未配置 script" },
        pending_approval_id: undefined,
        deliverable: { ok: false, missing: ["未执行"] },
        budget: { turns: 0, tool_calls: 0, total_tokens: 0, cost_usd: 0, elapsed_ms: 0 },
      };

  const audits = platform.store.listAudit(run.trace_id === "skipped" ? undefined : run.trace_id);
  const toolCalls = audits.filter((row) => row.event_type === "tool_execution" && row.status === "success").length;
  const approvals = platform.store.listApprovals();
  const acceptance: EvalTaskReport["acceptance"] =
    run.stop.code === "COMPLETED"
      ? "pass"
      : run.stop.code === "AWAITING_APPROVAL"
        ? "pending_approval"
        : "fail";

  const report: EvalTaskReport = {
    task_name: task.taskId,
    run_id: run.trace_id,
    decider: run.decider,
    approver,
    status: run.stop.code,
    status_reason: run.stop.reason,
    acceptance,
    acceptance_detail: run.deliverable.ok ? (run.deliverable.detail ?? "交付物核对通过") : run.deliverable.missing.join("；"),
    tool_calls: toolCalls,
    approvals_total: approvals.length,
    approvals_auto: approvals.filter((row) => row.decided_by === "auto").length,
    elapsed_ms: Number(run.budget.elapsed_ms ?? 0),
    total_tokens: Number(run.budget.total_tokens ?? 0),
    deliverable_ref: run.deliverable.detail ?? "-",
    diff_summary: diffSummary(workspaceCopy),
    workspace_copy: workspaceCopy,
    database: platform.config.runtime.database,
    not_covered: notCovered,
  };
  platform.close();
  return report;
}

function diffSummary(workspace: string): string {
  if (!existsSync(join(workspace, ".git"))) return "（非 git 工作区，无差异）";
  const diff = spawnSync("git", ["-C", workspace, "diff", "--stat"], { encoding: "utf8", timeout: 15_000 });
  const status = spawnSync("git", ["-C", workspace, "status", "--short"], { encoding: "utf8", timeout: 15_000 });
  const diffText = (diff.stdout ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
  const untracked = (status.stdout ?? "")
    .split("\n")
    .filter((line) => line.startsWith("??"))
    .map((line) => line.slice(3).trim());
  const parts = [diffText, untracked.length > 0 ? `未跟踪：${untracked.join("、")}` : ""].filter(Boolean);
  return parts.join(" | ") || "（无差异）";
}

function renderMarkdown(report: EvalReport): string {
  const header = [
    "# eval 评估报告",
    "",
    `- 时间：${report.started_at}`,
    `- 审批方式：${report.approver === "auto" ? "测试审批器（by:auto 预授权，全量落账）" : "人工（跑到待审批即停，不自动批准）"}`,
    "",
    "| 任务 | Run ID | 状态 | 验收结论 | 工具调用 | 审批(auto/总) | 耗时 ms | Token | 差异 |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  const rows = report.tasks.map(
    (task) =>
      `| ${task.task_name} | ${task.run_id.slice(0, 8)} | ${task.status} | ${task.acceptance} | ${task.tool_calls} | ${task.approvals_auto}/${task.approvals_total} | ${task.elapsed_ms} | ${task.total_tokens} | ${task.diff_summary.slice(0, 60)} |`,
  );
  const sections = report.tasks.flatMap((task) => [
    "",
    `## ${task.task_name}`,
    "",
    `- 停止原因：${task.status_reason}`,
    `- 验收明细：${task.acceptance_detail}`,
    `- 交付物：${task.deliverable_ref}`,
    `- 工作副本：\`${task.workspace_copy}\`（独立账本：\`${task.database}\`）`,
    `- 未覆盖项：${task.not_covered.join("；")}`,
  ]);
  const footer = [
    "",
    "（待审批不计为完成；自动生成报告不等于自动批准。）",
    "",
  ];
  return [...header, ...rows, ...sections, ...footer].join("\n");
}
