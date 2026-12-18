import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setupEnv, type TestEnv } from "./test-support.js";
import { runMockScript } from "../../src/pi/decider.js";

function writeScript(env: TestEnv, name: string, body: string): string {
  const path = join(env.configDir, `${name}.yaml`);
  writeFileSync(path, body, "utf8");
  return path;
}

describe("案例一：参数错误，工具有没有提前执行", () => {
  it("write_file 缺 content → 结构化错误（started:false + 调用编号回带 + 字段明细），handler 不执行、文件不变", async () => {
    const env = setupEnv();
    try {
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case1-missing-content",
        modelName: "repo__write_file",
        args: { path: "artifacts/out.md" }, // 缺 content
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("INVALID_ARGUMENT");
      const payload = result.content as {
        execution: { started: boolean };
        tool_call_id: string;
        error: { code: string; details: { field?: string } };
      };
      expect(payload.execution.started).toBe(false);
      expect(payload.tool_call_id).toBe("case1-missing-content");
      expect(payload.error.code).toBe("INVALID_ARGUMENT");
      expect(payload.error.details.field).toBe("content");
      // 文件不变：从未创建
      expect(existsSync(join(env.workdir, "artifacts/out.md"))).toBe(false);
      // 审计无 success 执行记录
      expect(
        env.platform.store.listAudit().some((row) => row.event_type === "tool_execution" && row.status === "success"),
      ).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it("修正参数后提交新调用 → 完整检查后正常执行一次", async () => {
    const env = setupEnv();
    try {
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case1-fixed",
        modelName: "repo__write_file",
        args: { path: "artifacts/out.md", content: "ok" },
        autoApprove: true,
      });
      expect(result.ok).toBe(true);
      expect(result.attempts).toBe(1);
      expect(readFileSync(join(env.workdir, "artifacts/out.md"), "utf8")).toBe("ok");
    } finally {
      env.cleanup();
    }
  });
});

describe("案例二：测试失败，执行结束不能当成任务完成", () => {
  const FAILING_TEST = `import { test } from "node:test";
import assert from "node:assert";
test("boom", () => assert.equal(1, 2));
`;

  it("run_test 执行成功（exit 1）但任务未完成：DELIVERABLE_INCOMPLETE 而非 COMPLETED", async () => {
    const env = setupEnv({
      files: { "tests/smoke.test.mjs": FAILING_TEST },
      gate: "none", // 本用例聚焦完成判定，免审批直跑
      deliverable: { type: "tests_pass", test_command: "node --test tests/smoke.test.mjs" },
    });
    const scriptPath = writeScript(
      env,
      "case2",
      `
name: case2
steps:
  - tool_calls:
      - name: repo.run_test
        args: {}
`,
    );
    try {
      const result = await runMockScript(env.platform, env.contextFor(), scriptPath);
      // 工具执行"成功"（进程正常结束、结果入库），但退出码 1 → 任务不能标记完成
      expect(result.steps?.[0].status).toBe("success");
      expect(result.stop.code).toBe("DELIVERABLE_INCOMPLETE");
      expect(result.stop.code).not.toBe("COMPLETED");
      expect(result.deliverable.missing.join()).toContain("退出码 1");
    } finally {
      env.cleanup();
    }
  });

  it("run_test 输出保留失败证据：failures 列表 + 尾部汇总 + 全量哈希", async () => {
    const env = setupEnv({
      files: {
        "tests/smoke.test.mjs": `import { test } from "node:test";
import assert from "node:assert";
test("noise", () => { console.log("${"x".repeat(200)}"); });
test("boom", () => assert.equal(1, 2));
`,
      },
      gate: "none",
    });
    try {
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case2-evidence",
        modelName: "repo__run_test",
        args: { target: "tests/smoke.test.mjs" },
      });
      expect(result.ok).toBe(true);
      const payload = result.content as {
        exit_code: number;
        failures: string[];
        stdout: string;
        stdout_truncated: boolean;
        stdout_sha256: string;
        stdout_full_chars: number;
      };
      expect(payload.exit_code).toBe(1);
      expect(payload.failures.length).toBeGreaterThan(0);
      expect(payload.failures[0]).toContain("boom");
      // 长输出被截断但尾部证据仍在（✖ / fail 汇总）
      expect(payload.stdout_truncated).toBe(true);
      expect(payload.stdout).toMatch(/✖|fail/);
      // 全量哈希与长度始终保留
      expect(payload.stdout_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(payload.stdout_full_chars).toBeGreaterThan(payload.stdout.length);
    } finally {
      env.cleanup();
    }
  });
});

describe("案例三：审批中断，恢复后会不会错用旧授权", () => {
  it("审批期间目标文件被改 → APPROVAL_FILE_CHANGED，旧授权失效", async () => {
    const env = setupEnv();
    try {
      const context = env.contextFor();
      const confirm = await env.platform.runtime.invoke({
        context,
        toolCallId: "case3-file-changed",
        modelName: "repo__write_file",
        args: { path: "artifacts/x.md", content: "v1" },
      });
      expect(confirm.action).toBe("confirm");
      // 中断期间目标文件被外部修改
      mkdirSync(join(env.workdir, "artifacts"), { recursive: true });
      writeFileSync(join(env.workdir, "artifacts/x.md"), "tampered", "utf8");
      env.platform.store.decideApproval(confirm.approvalId!, "approve", "zxc");
      const executed = await env.platform.runtime.executeApproval(confirm.approvalId!);
      expect(executed.ok).toBe(false);
      expect(executed.code).toBe("APPROVAL_FILE_CHANGED");
      expect(readFileSync(join(env.workdir, "artifacts/x.md"), "utf8")).toBe("tampered");
    } finally {
      env.cleanup();
    }
  });

  it("同一调用重复提交不重复建单：复用 pending 审批", async () => {
    const env = setupEnv();
    try {
      const first = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case3-reuse",
        modelName: "repo__write_file",
        args: { path: "artifacts/y.md", content: "v1" },
      });
      const second = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case3-reuse",
        modelName: "repo__write_file",
        args: { path: "artifacts/y.md", content: "v1" },
      });
      expect(first.approvalId).toBeDefined();
      expect(second.approvalId).toBe(first.approvalId);
      const rows = env.platform.store
        .listApprovals()
        .filter((row) => row.tool_call_id === "case3-reuse");
      expect(rows).toHaveLength(1);
    } finally {
      env.cleanup();
    }
  });

  it("执行消费后，同调用的其余 open 单被作废（superseded）", async () => {
    const env = setupEnv();
    try {
      const first = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case3-supersede",
        modelName: "repo__write_file",
        args: { path: "artifacts/z.md", content: "v1" },
      });
      // 人批了第一张并执行
      env.platform.store.decideApproval(first.approvalId!, "approve", "zxc");
      const executed = await env.platform.runtime.executeApproval(first.approvalId!);
      expect(executed.ok).toBe(true);
      // 再查同调用：无未完结单
      expect(env.platform.store.findOpenApproval("case3-supersede", ["pending", "approved"])).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });
});

describe("案例四：文件已修改但执行结果没保存（在途恢复）", () => {
  it("write_file 已生效：补记事实（RECOVERED_ALREADY_APPLIED）并继续，不重复写入", async () => {
    const env = setupEnv();
    try {
      const context = env.contextFor();
      const confirm = await env.platform.runtime.invoke({
        context,
        toolCallId: "case4-write",
        modelName: "repo__write_file",
        args: { path: "artifacts/w.md", content: "written" },
      });
      expect(confirm.action).toBe("confirm");
      // 模拟：审批被批、claim 后进程崩溃——文件已写入但无 success 审计
      env.platform.store.decideApproval(confirm.approvalId!, "approve", "zxc");
      expect(env.platform.store.claimApproval(confirm.approvalId!)).toBe(true);
      mkdirSync(join(env.workdir, "artifacts"), { recursive: true });
      writeFileSync(join(env.workdir, "artifacts/w.md"), "written", "utf8");

      // 重跑同一调用：executing 残留 → 现场核对已生效 → 补记 + 消费
      const recovered = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case4-write",
        modelName: "repo__write_file",
        args: { path: "artifacts/w.md", content: "written" },
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.code).toBe("RECOVERED_ALREADY_APPLIED");
      expect(readFileSync(join(env.workdir, "artifacts/w.md"), "utf8")).toBe("written");
      const [approval] = env.platform.store.listApprovals().filter((row) => row.id === confirm.approvalId);
      expect(approval.status).toBe("consumed");
      expect(
        env.platform.store
          .listAudit()
          .some((row) => row.code === "RECOVERED_ALREADY_APPLIED" && row.status === "success"),
      ).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("apply_patch 未生效：旧授权作废（superseded），重新走新审批", async () => {
    const env = setupEnv({
      files: { "src/p.ts": "export function f() {\n  return 1;\n}\n" },
    });
    try {
      const confirm = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case4-patch",
        modelName: "repo__apply_patch",
        args: { path: "src/p.ts", search: "return 1;", replace: "return 2;" },
      });
      expect(confirm.action).toBe("confirm");
      // 模拟崩溃：claim 后未执行（文件未变）
      env.platform.store.decideApproval(confirm.approvalId!, "approve", "zxc");
      expect(env.platform.store.claimApproval(confirm.approvalId!)).toBe(true);

      const retry = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case4-patch",
        modelName: "repo__apply_patch",
        args: { path: "src/p.ts", search: "return 1;", replace: "return 2;" },
      });
      // 现场显示未生效 → 旧单作废 → 重新建单等待审批
      expect(retry.action).toBe("confirm");
      expect(retry.approvalId).not.toBe(confirm.approvalId);
      const [old] = env.platform.store.listApprovals().filter((row) => row.id === confirm.approvalId);
      expect(old.status).toBe("superseded");
      expect(readFileSync(join(env.workdir, "src/p.ts"), "utf8")).toContain("return 1;");
    } finally {
      env.cleanup();
    }
  });

  it("run_test 结果不明：停止（RUN_RESULT_UNKNOWN）并保留现场交人工", async () => {
    const env = setupEnv({
      files: { "tests/smoke.test.mjs": 'import { test } from "node:test";\ntest("ok", () => {});\n' },
    });
    try {
      const confirm = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "case4-runtest",
        modelName: "repo__run_test",
        args: {},
      });
      expect(confirm.action).toBe("confirm");
      env.platform.store.decideApproval(confirm.approvalId!, "approve", "zxc");
      expect(env.platform.store.claimApproval(confirm.approvalId!)).toBe(true);

      const context = env.contextFor();
      const retry = await env.platform.runtime.invoke({
        context,
        toolCallId: "case4-runtest",
        modelName: "repo__run_test",
        args: {},
      });
      expect(retry.ok).toBe(false);
      expect(retry.code).toBe("RUN_RESULT_UNKNOWN");
      // 审批保留 executing 供人工核查
      const [approval] = env.platform.store.listApprovals().filter((row) => row.id === confirm.approvalId);
      expect(approval.status).toBe("executing");
      expect(env.platform.runtime.forcedStop(context.traceId)?.code).toBe("RUN_RESULT_UNKNOWN");
    } finally {
      env.cleanup();
    }
  });
});
