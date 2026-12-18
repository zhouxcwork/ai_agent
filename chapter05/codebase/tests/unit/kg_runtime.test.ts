import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupEnv, type TestEnv } from "./test-support.js";

async function invokeWrite(env: TestEnv, extraArgs: Record<string, unknown> = {}, options = {}) {
  return env.platform.runtime.invoke({
    context: env.contextFor(options as never),
    toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`,
    modelName: "repo__write_file",
    args: { path: "artifacts/out.md", content: "# hi", ...extraArgs },
    ...(options as object),
  });
}

describe("运行时管线：校验 → 权限 → 预算 → 审批 → 执行", () => {
  it("参数错误的调用不进入 handler（typebox 先拦，审计留 INVALID_ARGUMENT）", async () => {
    const env = setupEnv({ files: {} });
    try {
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "bad-args-1",
        modelName: "repo__write_file",
        args: { content: 12345 }, // path 缺失且 content 类型错误
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("INVALID_ARGUMENT");
      const audits = env.platform.store.listAudit();
      const deny = audits.find((row) => row.code === "INVALID_ARGUMENT");
      expect(deny).toBeDefined();
      // handler 从未执行：不存在 tool_execution/success 记录
      expect(audits.some((row) => row.event_type === "tool_execution" && row.status === "success")).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it("RBAC：viewer 缺 repo:write → 写工具被拒且无副作用", async () => {
    const env = setupEnv();
    try {
      const result = await invokeWrite(env, {}, { roles: ["viewer"] });
      expect(result.code).toBe("RBAC_DENIED");
      expect(result.ok).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it("审批闭环：confirm → approve → execute 落盘；重复执行与篡改参数都被拒", async () => {
    const env = setupEnv();
    try {
      const confirm = await invokeWrite(env);
      expect(confirm.ok).toBe(false);
      expect(confirm.action).toBe("confirm");
      expect(confirm.approvalId).toBeDefined();

      // 未批准就执行 → 不可执行
      const early = await env.platform.runtime.executeApproval(confirm.approvalId!);
      expect(early.code).toBe("APPROVAL_NOT_EXECUTABLE");

      env.platform.store.decideApproval(confirm.approvalId!, "approve", "zxc");
      const executed = await env.platform.runtime.executeApproval(confirm.approvalId!);
      expect(executed.ok).toBe(true);
      expect(readFileSync(join(env.workdir, "artifacts/out.md"), "utf8")).toContain("# hi");

      // CAS 单次消费
      const again = await env.platform.runtime.executeApproval(confirm.approvalId!);
      expect(again.code).toBe("APPROVAL_NOT_EXECUTABLE");

      // digest 绑定：换参数执行旧审批 → MISMATCH
      const confirm2 = await invokeWrite(env, { content: "# changed" });
      env.platform.store.decideApproval(confirm2.approvalId!, "approve", "zxc");
      const tampered = await env.platform.runtime.executeApproval(confirm2.approvalId!, {
        path: "artifacts/out.md",
        content: "# tampered",
      });
      expect(tampered.code).toBe("APPROVAL_BINDING_MISMATCH");
    } finally {
      env.cleanup();
    }
  });

  it("审批被拒：不执行写操作，文件不落盘", async () => {
    const env = setupEnv();
    try {
      const confirm = await invokeWrite(env, {}, {});
      env.platform.store.decideApproval(confirm.approvalId!, "reject", "zxc");
      const result = await env.platform.runtime.executeApproval(confirm.approvalId!);
      expect(result.ok).toBe(false);
      expect(result.code).toBe("APPROVAL_NOT_EXECUTABLE");
    } finally {
      env.cleanup();
    }
  });

  it("decider=auto（by:auto 预授权）：直接执行且审批全量入账（decided_by=auto → consumed）", async () => {
    const env = setupEnv();
    try {
      const result = await invokeWrite(env, { path: "artifacts/auto.md" }, { autoApprove: true });
      expect(result.ok).toBe(true);
      expect(readFileSync(join(env.workdir, "artifacts/auto.md"), "utf8")).toContain("# hi");
      const approvals = env.platform.store.listApprovals();
      const approval = approvals.find((row) => row.decided_by === "auto");
      expect(approval).toBeDefined();
      expect(approval!.status).toBe("consumed");
    } finally {
      env.cleanup();
    }
  });

  it("越界路径经 runtime 入口被拒：类型正确仍被工作区边界拦下（错误来自沙箱层）", async () => {
    const env = setupEnv();
    try {
      // 工作区外放一个诱饵文件，验证其内容绝不被读进结果
      const { writeFileSync: writeOutside } = await import("node:fs");
      writeOutside(join(env.workdir, "..", "outside.txt"), "SECRET-OUTSIDE", "utf8");
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "escape-1",
        modelName: "repo__read_file",
        args: { path: "../../outside.txt" }, // 类型合法：契约层放行，沙箱层拒绝
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("SANDBOX_PATH_DENIED");
      expect(JSON.stringify(result.content)).not.toContain("SECRET-OUTSIDE");
      const audits = env.platform.store.listAudit();
      expect(audits.some((row) => row.code === "SANDBOX_PATH_DENIED")).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("审计入库截断：长输出只存 preview，full_sha256/full_chars 保留（AC-5）", async () => {
    const env = setupEnv();
    try {
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "audit-clip-1",
        modelName: "repo__run_command",
        args: { command: ["echo", "a".repeat(400), "b".repeat(400)] },
        autoApprove: true,
      });
      expect(result.ok).toBe(true);
      const rows = env.platform.store.listAudit();
      const executed = rows.find((row) => row.event_type === "tool_execution" && row.status === "success");
      expect(executed).toBeDefined();
      const stored = JSON.parse(String(executed!.output_json)) as {
        data?: string;
        truncated?: boolean;
        full_sha256?: string;
        full_chars?: number;
      };
      expect(stored.truncated).toBe(true);
      expect(stored.full_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.full_chars).toBeGreaterThan(500);
      expect(String(stored.data).length).toBeLessThanOrEqual(500);
    } finally {
      env.cleanup();
    }
  });

  it("输出脱敏：结构化敏感键被遮蔽，嵌套递归生效", async () => {
    const { redact } = await import("../../src/runtime.js");
    const masked = redact({
      access_token: "sekret-token",
      nested: { api_key: "sekret-key", keep: "plain" },
      list: [{ password: "p" }],
    });
    expect(JSON.stringify(masked)).not.toContain("sekret");
    expect(masked).toEqual({
      access_token: "***",
      nested: { api_key: "***", keep: "plain" },
      list: [{ password: "***" }],
    });

    // 审计侧：工具执行成功的 output 走同一 redact 管线
    const env = setupEnv();
    try {
      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "redact-1",
        modelName: "repo__run_command",
        args: { command: ["echo", "ok"] },
        autoApprove: true,
      });
      expect(result.ok).toBe(true);
      const audits = env.platform.store.listAudit();
      expect(audits.some((row) => row.event_type === "tool_execution" && row.status === "success")).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});
