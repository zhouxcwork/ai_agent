import { Type } from "typebox";
import type { ManagedTool } from "../domain.js";
import { ToolRuntimeError } from "../domain.js";
import type { Sandbox } from "../sandbox.js";
import { optionalInteger, optionalString } from "./args.js";
import { workspaceOf } from "./fs-shared.js";
import { clipHeadTail, sha256Hex } from "./clip.js";

/** 两件执行工具：run_test / run_command（argv 直执行，不进 shell）。 */
export function createExecTools(sandbox: Sandbox, sandboxRoot: string, fallbackTestCommand: string): ManagedTool[] {
  const runTest: ManagedTool = {
    metadata: {
      internalName: "repo.run_test",
      version: "1.0.0",
      description:
        "运行测试。输入：可选的测试目标（.mjs/.js 测试文件相对路径，用 node --test 直跑；缺省=任务 test_command 原样执行）；输出：退出码、测试摘要（tests/pass/fail）、输出日志，是否超时。",
      parameters: Type.Object(
        {
          target: Type.Optional(
            Type.String({
              maxLength: 512,
              pattern: "\\.(mjs|cjs|js|ts)$",
              description: "测试文件相对路径（node --test）；缺省跑任务 test_command",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      risk: "execute",
      permissions: ["repo:execute"],
      requiresConfirmation: true,
      timeoutMs: 120_000,
      maxRetries: 0,
      idempotent: true,
      executionMode: "sequential",
    },
    async handler({ args, context }) {
      const { root } = workspaceOf(context, sandboxRoot);
      const target = optionalString(args, "target");
      const taskCommand = context.task?.testCommand ?? fallbackTestCommand;
      const argv = target ? ["node", "--test", target] : splitArgv(taskCommand);
      const result = await sandbox.runCommand(argv, { cwd: root });
      // 失败信息常在尾部（汇总/断言），展示保头保尾；全量哈希与长度始终保留。
      const clippedOut = clipHeadTail(result.stdout, sandbox.outputLimitChars());
      const clippedErr = clipHeadTail(result.stderr, sandbox.outputLimitChars());
      return {
        command: argv.join(" "),
        exit_code: result.exitCode,
        summary: summarizeTests(`${result.stdout}\n${result.stderr}`),
        failures: extractFailures(`${result.stdout}\n${result.stderr}`),
        stdout: clippedOut.content,
        stderr: clippedErr.content,
        stdout_truncated: result.stdoutTruncated || clippedOut.truncated,
        stderr_truncated: result.stderrTruncated || clippedErr.truncated,
        stdout_sha256: sha256Hex(result.stdout),
        stdout_full_chars: result.stdout.length,
        timed_out: result.timedOut,
      };
    },
  };

  const runCommand: ManagedTool = {
    metadata: {
      internalName: "repo.run_command",
      version: "1.0.0",
      description:
        "运行命令。输入：命令及参数（argv 数组，不经 shell）、工作目录（相对，默认根）、超时毫秒；输出：退出码、标准输出、标准错误，是否超时。",
      parameters: Type.Object(
        {
          command: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
            minItems: 1,
            maxItems: 32,
            description: "命令及参数（argv 数组）",
          }),
          cwd: Type.Optional(Type.String({ maxLength: 512, description: "相对工作目录，默认工作区根" })),
          timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 120_000, description: "超时毫秒" })),
        },
        { additionalProperties: false },
      ),
      risk: "execute",
      permissions: ["repo:execute"],
      requiresConfirmation: true,
      timeoutMs: 120_000,
      maxRetries: 0,
      idempotent: false,
      executionMode: "sequential",
    },
    async handler({ args, context }) {
      const { root } = workspaceOf(context, sandboxRoot);
      const command = args.command;
      if (!Array.isArray(command) || command.length === 0 || command.some((item) => typeof item !== "string")) {
        throw new ToolRuntimeError("INVALID_ARGUMENT", "command 必须是非空字符串数组");
      }
      const rawCwd = optionalString(args, "cwd") ?? ".";
      const cwd = sandbox.resolveWithin(root, rawCwd, "read");
      const result = await sandbox.runCommand(command, {
        cwd: cwd.absolutePath,
        timeoutMs: optionalInteger(args, "timeout_ms"),
      });
      const clippedOut = sandbox.clip(result.stdout);
      const clippedErr = sandbox.clip(result.stderr);
      return {
        command: command.join(" "),
        exit_code: result.exitCode,
        stdout: clippedOut.content,
        stderr: clippedErr.content,
        stdout_truncated: result.stdoutTruncated || clippedOut.truncated,
        stderr_truncated: result.stderrTruncated || clippedErr.truncated,
        stdout_sha256: sha256Hex(result.stdout),
        stdout_full_chars: result.stdout.length,
        timed_out: result.timedOut,
      };
    },
  };

  return [runTest, runCommand];
}

function splitArgv(command: string): string[] {
  const argv = command.trim().split(/\s+/);
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "")) {
    throw new ToolRuntimeError("TEST_COMMAND_INVALID", `test_command 无法解析为 argv：${command}`);
  }
  return argv;
}

/** 从 node --test / npm test 输出中提炼 tests/pass/fail 计数。 */
export function summarizeTests(output: string): string {
  const tests = /^ℹ tests (\d+)$/m.exec(output);
  const pass = /^ℹ pass (\d+)$/m.exec(output);
  const fail = /^ℹ fail (\d+)$/m.exec(output);
  if (tests) {
    return `tests ${tests[1]} / pass ${pass?.[1] ?? "?"} / fail ${fail?.[1] ?? "?"}`;
  }
  const npmFail = /(\d+) failing/m.exec(output);
  if (npmFail) return `failing ${npmFail[1]}`;
  return output.trim().split("\n").slice(-1)[0]?.slice(0, 120) ?? "";
}

/** 提取失败用例（node --test spec 的 ✖ 行与断言错误行），供审批与复盘看证据。 */
export function extractFailures(output: string, limit = 10): string[] {
  const failures: string[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("✖") || /^AssertionError\b/.test(trimmed)) {
      if (!failures.includes(trimmed)) failures.push(trimmed.slice(0, 200));
      if (failures.length >= limit) break;
    }
  }
  return failures;
}
