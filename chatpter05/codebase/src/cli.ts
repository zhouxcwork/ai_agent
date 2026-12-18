import { spawn } from "node:child_process";
import { Command } from "commander";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderContract } from "./contract.js";
import { buildPlatform, executionContext, type Platform } from "./platform.js";
import { loadConfig } from "./config.js";
import { runCodebaseAgent, type DeciderKind } from "./pi/agent-runner.js";
import { matchTask } from "./tasks.js";
import { toModelToolName } from "./name-mapping.js";
import { HitlClient } from "./hitl/client.js";

/** 项目根 .env 注入（对齐 Python 侧 load_dotenv 约定）：从本文件向上找首个 .env，已有环境变量不覆盖。
 *  不注入则 decider=real/auto 缺 DEEPSEEK_API_KEY，模型调用会静默返回空流（0 token 结束）。 */
function loadRootEnv(): void {
  // 监控后端受控启动时禁止向上自动加载上级 .env，只使用后端显式下发的最小白名单环境变量（解决 M03）
  if (process.env.TRACE_VIEWER_MANAGED === "1") return;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, ".env");
    if (existsSync(candidate)) {
      for (const line of readFileSync(candidate, "utf8").split("\n")) {
        const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!match) continue;
        const [, key, raw] = match;
        if (process.env[key] === undefined) {
          process.env[key] = raw.trim().replace(/^["']|["']$/g, "");
        }
      }
      return;
    }
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}
loadRootEnv();

interface GlobalOptions {
  config?: string;
  dir?: string;
}

interface AgentOptions extends GlobalOptions {
  task?: string;
  script?: string;
  route: boolean;
  decider: DeciderKind;
  roles: string;
  user?: string;
  tenant?: string;
  traceId?: string;
  autoApprove?: boolean;
  eventStream?: boolean;
  freshRun?: boolean;
}

interface InvokeOptions extends GlobalOptions {
  task?: string;
  roles: string;
  user: string;
  tenant: string;
}

interface ApprovalsOptions extends GlobalOptions {
  status?: string;
  actor: string;
  decision: "approve" | "reject";
  remark?: string;
  ticket?: boolean;
}

const program = new Command();

program
  .name("codebase-agent")
  .description("project3/v2：Codebase Agent（契约 / 沙箱 / 审批 / 预算受控的十三件工具：仓库十件 + 记忆两件 + 检索一件）")
  .option("--config <path>", "platform.yaml 路径（相对 v2 目录）", "config/platform.yaml")
  .option("--dir <workspace>", "覆盖本次打开的仓库目录")
  .allowUnknownOption(true)
  .argument("[args...]", "不带子命令时转交给 Pi 的参数")
  .action(async () => {
    await launchPi();
  });

program
  .command("tools")
  .description("列出策略可见的十三件工具")
  .option("--roles <roles>", "逗号分隔角色", "engineer")
  .action(async (options: { roles: string }, command) => {
    const global = command.parent.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      const context = defaultContext(platform, options.roles.split(","));
      const tools = platform.registry.snapshot(context, platform.policy);
      console.table(
        tools.map((tool) => ({
          internal_name: tool.metadata.internalName,
          model_name: tool.modelName,
          risk: tool.metadata.risk,
          approval: tool.metadata.requiresConfirmation ? "按任务策略" : "自动执行",
          permissions: tool.metadata.permissions.join(","),
        })),
      );
    });
  });

program
  .command("contract")
  .description("渲染十三件工具的参数契约表（输入应说明什么、输出包含什么）")
  .option("--model-name <name>", "只查看指定工具的契约")
  .action(async (options: { modelName?: string }, command) => {
    const global = command.parent.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      const tools = platform.registry.list();
      const picked = options.modelName
        ? tools.filter((tool) => tool.modelName === options.modelName || tool.metadata.internalName === options.modelName)
        : tools;
      if (options.modelName && picked.length === 0) throw new Error(`未找到工具：${options.modelName}`);
      console.log(renderContract(picked));
    });
  });

program
  .command("tasks")
  .description("列出任务知识条目")
  .option("--match <text>", "用一段话试配任务")
  .action(async (options: { match?: string }, command) => {
    const global = command.parent.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      for (const task of platform.tasks) {
        console.log(
          `- ${task.taskId}（${task.displayName}）match=[${task.match.join(" / ")}] workspace=${task.workspaceRoot}`,
        );
        console.log(`  交付物：${task.deliverable.type === "file" ? task.deliverable.path : "测试全绿"}；审批 gate=${JSON.stringify(task.approval.gate)}`);
      }
      if (options.match) {
        const hit = matchTask(options.match, platform.tasks);
        console.log(`\n试配「${options.match}」→ ${hit ? hit.taskId : "（无命中）"}`);
      }
    });
  });

program
  .command("agent [prompt]")
  .description("跑一次 Codebase Agent")
  .option("--task <id|关键词>", "任务 ID 或用于 match 的文本")
  .option("--script <path>", "离线决策脚本（decider=mock 用；默认任务的 script）")
  .option("--decider <kind>", "决策器：real=真模型+人审 | auto=真模型+自批 | mock=脚本重放", "mock")
  .option("--no-route", "不挂任务直接跑（无任务语境与交付物契约，prompt 纯作问题，适合 RAG 问答）")
  .option("--roles <roles>", "逗号分隔角色", "engineer")
  .option("--user <id>", "业务用户 ID", "trainer-1")
  .option("--tenant <id>", "租户 ID", "tenant_lab")
  .option("--trace-id <id>", "外部注入的确定性 trace_id（供监控后端关联）")
  .option("--auto-approve", "为 mock 或受控执行显式开启预授权自动审批", false)
  .option("--event-stream", "将结构化流式增量事件输出至 stderr（__TRACE_EVT__: 前缀）", false)
  .option("--fresh-run", "独立新运行（不复用历史已完成工具调用的断点续跑记录）", false)
  .action(async (prompt: string | undefined, options: AgentOptions, command) => {
    const global = command.parent.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      let task = undefined;
      // commander 否定选项：options.route 默认 true，显式 --no-route 才为 false（不挂任务，prompt 纯作问题）。
      const taskKey = options.route ? (options.task ?? prompt ?? "") : "";
      if (taskKey) {
        task =
          platform.tasks.find((item) => item.taskId === taskKey) ??
          matchTask(taskKey, platform.tasks);
        if (!task) {
          // 课件 7.2 第一步：路由失败直接报错并指出可选任务，不默默兜底。
          console.error(
            `未匹配到任务（--task/prompt=「${taskKey}」）。可选任务：${platform.tasks
              .map((item) => item.taskId)
              .join("、")}`,
          );
          process.exitCode = 2;
          return;
        }
      } else if (options.route) {
        console.error(`缺少任务：请用 --task 指定，或用 --no-route 不挂任务直接跑。可选任务：${platform.tasks.map((item) => item.taskId).join("、")}`);
        process.exitCode = 2;
        return;
      }
      const scriptPath = options.script ?? task?.script;
      if (options.decider === "mock" && !scriptPath) {
        console.error("decider=mock 需要 --script 或任务自带 script");
        process.exitCode = 2;
        return;
      }
      const effectivePrompt =
        prompt ??
        (task
          ? `${task.displayName}：${task.brief}`
          : "（未领取任务）请描述你要处理的仓库工作");
      const emitEvent = (payload: Record<string, unknown>): void => {
        if (options.eventStream) {
          process.stderr.write(`__TRACE_EVT__:${JSON.stringify(payload)}\n`);
        }
      };
      const result = await runCodebaseAgent(platform, {
        traceId: options.traceId,
        prompt: effectivePrompt,
        decider: options.decider,
        roles: options.roles.split(",").map((item) => item.trim()).filter(Boolean),
        userId: options.user,
        tenantId: options.tenant,
        task,
        scriptPath,
        autoApproveAll: Boolean(options.autoApprove),
        freshRun: Boolean(options.freshRun),
        onText: (delta) => {
          if (options.eventStream) {
            emitEvent({ type: "text_delta", delta });
          } else {
            process.stdout.write(delta);
          }
        },
      });
      if (options.eventStream) {
        emitEvent({ type: "run_result", result });
      } else {
        console.log("");
        console.log(JSON.stringify(result, null, 2));
      }
      if (result.stop.code === "AWAITING_APPROVAL" && result.pending_approval_id) {
        console.error(
          `\n⏸ 停在人工审批（approval=${result.pending_approval_id}）。下一步：\n` +
            `  node --import tsx src/cli.ts approvals decide ${result.pending_approval_id} --decision approve --actor zxc\n` +
            `  node --import tsx src/cli.ts approvals execute ${result.pending_approval_id}\n` +
            `  然后重跑本命令继续未完成的步骤（已执行步骤自动跳过）。`,
        );
      }
    });
  });

program
  .command("invoke <tool> [args]")
  .description("测试身份直调一件工具（照常走契约→权限→预算→审批→执行的治理管线并落审计）")
  .option("--task <id>", "挂任务 ID（工作区与审批 gate 随任务；缺省用沙箱默认根）")
  .option("--roles <roles>", "逗号分隔角色", "engineer")
  .option("--user <id>", "业务用户 ID", "trainer-1")
  .option("--tenant <id>", "租户 ID", "tenant_lab")
  .action(async (tool: string, argsJson: string | undefined, options: InvokeOptions, command) => {
    const global = command.parent.opts() as GlobalOptions;
    let args: Record<string, unknown>;
    try {
      args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
    } catch {
      console.error("参数必须是合法 JSON 对象（如 '{\"path\":\"README.md\"}'）");
      process.exitCode = 2;
      return;
    }
    await withPlatform(global, async (platform) => {
      let task = undefined;
      if (options.task) {
        task =
          platform.tasks.find((item) => item.taskId === options.task) ??
          matchTask(options.task, platform.tasks);
        if (!task) {
          console.error(
            `未匹配到任务（--task=「${options.task}」）。可选任务：${platform.tasks
              .map((item) => item.taskId)
              .join("、")}`,
          );
          process.exitCode = 2;
          return;
        }
      }
      // 工具名兼容内部名（repo.read_file）与模型名（repo__read_file）两种写法。
      let modelName = tool;
      try {
        platform.registry.getByModelName(modelName);
      } catch {
        modelName = toModelToolName(tool);
      }
      const context = executionContext({
        traceId: randomUUID(),
        requestId: randomUUID(),
        userId: options.user,
        tenantId: options.tenant,
        roles: options.roles.split(",").map((item) => item.trim()).filter(Boolean),
        task,
      });
      const result = await platform.runtime.invoke({
        context,
        toolCallId: randomUUID(),
        modelName,
        args,
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.action === "confirm" && result.approvalId) {
        console.error(
          `\n⏸ 等待人工审批（approval=${result.approvalId}）。下一步：\n` +
            `  node --import tsx src/cli.ts approvals decide ${result.approvalId} --decision approve --actor trainer-1\n` +
            `  node --import tsx src/cli.ts approvals execute ${result.approvalId}`,
        );
        return;
      }
      if (!result.ok) process.exitCode = 1;
    });
  });

const approvals = program
  .command("approvals")
  .description("审批工单：list / tickets / decide / execute");

approvals
  .command("list")
  .description("列出本地账本中的审批记录")
  .option("--status <status>", "pending/approved/rejected/consumed/…")
  .action(async (options: ApprovalsOptions, command) => {
    const global = command.parent.parent?.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      const rows = platform.store.listApprovals(options.status);
      console.table(
        rows.map((row) => ({
          id: row.id.slice(0, 8),
          status: row.status,
          tool: row.tool_name,
          args: approvalArgsPreview(row.args_json),
          ticket: row.ticket_id ?? "-",
          decided_by: row.decided_by ?? "-",
          created_at: row.created_at,
        })),
      );
    });
  });

approvals
  .command("tickets")
  .description("列出 LangGraph 审批服务的工单（http 模式）")
  .action(async (_options, command) => {
    const global = command.parent.parent?.opts() as GlobalOptions;
    const config = loadConfig(global.config);
    if (config.hitl.mode !== "http") {
      console.error("hitl.mode=disabled：无远端工单；用 approvals list 查看本地审批。");
      process.exitCode = 2;
      return;
    }
    const client = new HitlClient(config.hitl.baseUrl, config.hitl.apiKeyEnv, config.hitl.timeoutMs);
    const tickets = await client.listTickets();
    console.table(tickets.map(({ ticket_id, status, tool_name, requested_by, decided_by }) => ({
      ticket_id,
      status,
      tool_name,
      requested_by,
      decided_by: decided_by ?? "-",
    })));
  });

approvals
  .command("decide <id>")
  .description("决定一条审批（默认按本地 approval id；--ticket 按 LangGraph 工单 id）")
  .requiredOption("--decision <decision>", "approve | reject")
  .requiredOption("--actor <actor>", "审批人（必须在任务 approvers 名单内）")
  .option("--remark <remark>", "备注")
  .option("--ticket", "把 <id> 当作 LangGraph 工单 id（经审批图校验谁能批/能否自批）")
  .action(async (id: string, options: ApprovalsOptions, command) => {
    const global = command.parent.parent?.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      if (options.ticket) {
        const client = new HitlClient(
          platform.config.hitl.baseUrl,
          platform.config.hitl.apiKeyEnv,
          platform.config.hitl.timeoutMs,
        );
        const view = await client.decide(id, {
          decision: options.decision,
          approver: options.actor,
          remark: options.remark,
        });
        console.log(JSON.stringify(view, null, 2));
        return;
      }
      const record = platform.store.decideApproval(id, options.decision, options.actor);
      console.log(
        `approval ${record.id.slice(0, 8)} → ${record.status}（by ${record.decided_by}）`,
      );
      if (record.status === "approved") {
        console.log(`下一步：node --import tsx src/cli.ts approvals execute ${record.id}`);
      }
    });
  });

approvals
  .command("execute <id>")
  .description("执行已批准的调用（digest 校验 + CAS 单次消费）")
  .action(async (id: string, _options, command) => {
    const global = command.parent.parent?.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      const result = await platform.runtime.executeApproval(id);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    });
  });

program
  .command("eval")
  .description("两类任务评估：独立工作副本 + 独立账本，输出 JSON 与 Markdown 报告")
  .option("--approver <mode>", "manual=跑到待审批即停（默认，不自动批准）| auto=测试审批器（by:auto 预授权）", "manual")
  .option("--tasks <ids>", "逗号分隔任务 ID（默认全部任务）")
  .option("--case <ids...>", "按任务 ID 选择评估用例，可指定多个")
  .option("--out <dir>", "评估输出目录（默认 artifacts/eval-runs/<时间戳>）")
  .action(async (options: { approver: string; tasks?: string; case?: string[]; out?: string }, command) => {
    const global = command.parent.opts() as GlobalOptions;
    const { runEval } = await import("./eval.js");
    const report = await runEval({
      configPath: global.config,
      approver: options.approver === "auto" ? "auto" : "manual",
      taskIds: options.case ?? options.tasks?.split(",").map((item) => item.trim()).filter(Boolean),
      evalDir: options.out,
    });
    console.log(JSON.stringify(report, null, 2));
    console.error(`\n报告：${report.markdown_path}（JSON：${report.json_path}）`);
    if (report.tasks.some((task) => task.acceptance !== "pass")) process.exitCode = 1;
  });

program
  .command("audit")
  .description("查看审计账本（谁调了什么、结果与耗时）")
  .option("--trace-id <traceId>", "按 trace 过滤")
  .action(async (options: { traceId?: string }, command) => {
    const global = command.parent.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      const rows = platform.store.listAudit(options.traceId);
      console.table(
        rows.map((row) => ({
          time: String(row.created_at).slice(11, 23),
          trace: String(row.trace_id).slice(0, 8),
          task: row.task_id || "-",
          tool: row.tool_name,
          status: row.status,
          code: row.code,
          latency_ms: row.latency_ms,
        })),
      );
    });
  });

program
  .command("trace <traceId>")
  .description("查看一次运行的事件时间线")
  .action(async (traceId: string, _options, command) => {
    const global = command.parent.opts() as GlobalOptions;
    await withPlatform(global, async (platform) => {
      const rows = platform.store.getTrace(traceId);
      for (const row of rows) {
        const payload = String(row.payload_json);
        console.log(
          `${String(row.created_at).slice(11, 23)}  ${String(row.event_type).padEnd(26)} ${payload.slice(0, 160)}`,
        );
      }
    });
  });

/** 审批列表的参数摘要：展示将要执行的内容（如 run_test 的命令、write_file 的目标）。 */
function approvalArgsPreview(argsJson: string): string {
  try {
    const args = JSON.parse(argsJson) as Record<string, unknown>;
    if (Array.isArray(args.command)) return `command: ${args.command.join(" ").slice(0, 50)}`;
    if (typeof args.target === "string" && args.target) return `target: ${args.target.slice(0, 50)}`;
    if (typeof args.path === "string") return `path: ${args.path.slice(0, 50)}`;
    return JSON.stringify(args).slice(0, 60);
  } catch {
    return String(argsJson).slice(0, 60);
  }
}

function defaultContext(platform: Platform, roles: string[]) {
  return executionContext({
    traceId: randomUUID(),
    requestId: randomUUID(),
    userId: "trainer-1",
    tenantId: "tenant_lab",
    roles,
  });
}

async function withPlatform(
  global: GlobalOptions,
  action: (platform: Platform) => Promise<void>,
): Promise<void> {
  const platform = buildPlatform({ configPath: global.config, workspace: global.dir });
  try {
    await action(platform);
  } finally {
    platform.close();
  }
}

async function launchPi(): Promise<void> {
  const { config, dir } = program.opts();
  const forwarded: string[] = [];
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i];
    if (arg === "--config" || arg === "--dir") {
      i += 1; // 连同它后面的值一起丢掉，下面按 pi 的旗标补回去
      continue;
    }
    if (arg.startsWith("--config=") || arg.startsWith("--dir=")) continue;
    forwarded.push(arg);
  }
  const extension = fileURLToPath(new URL("./pi/coding-agent-extension.ts", import.meta.url));
  // 关掉 pi 的扩展自动发现：全局 ~/.pi 里的扩展可能与这个版本不兼容，一条坏扩展就能让整场起不来。
  // 显式 --extension 不受影响，所以我们这份治理扩展照常挂上。
  const child = spawn(process.execPath, [piCliPath(), "--no-extensions", "--extension", extension, ...forwarded], {
    stdio: "inherit",
    env: {
      ...process.env,
      PLATFORM_CONFIG: resolve(config),
      PLATFORM_WORKSPACE: dir ? resolve(dir) : process.env.PLATFORM_WORKSPACE,
    },
  });
  process.exitCode = await new Promise<number>((settle) => {
    child.once("error", (error) => {
      process.stderr.write(`pi 启动失败：${error.message}\n`);
      settle(1);
    });
    child.once("exit", (code, signal) => settle(code ?? (signal ? 1 : 0)));
  });
}

/** 包的 exports 只开了 "import" 条件，所以按 ESM 解析到入口，再拼回 bin 那份 bundle。 */
function piCliPath(): string {
  const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  return resolve(dirname(entry), "bundle", "cli.js");
}

program.parseAsync(process.argv).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

export default program;
