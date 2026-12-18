import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runEval } from "../../src/eval.js";
import { setupEnv } from "./test-support.js";

describe("评估入口 cli eval（独立副本 / 独立账本 / 报告字段）", () => {
  it("auto 测试审批器：任务完整跑完，报告字段齐全，副本与独立账本落盘", async () => {
    const env = setupEnv({ files: { "src/app.ts": "x" }, script: "flow.yaml" });
    const evalDir = join(env.configDir, "..", "eval-out");
    try {
      const report = await runEval({
        configPath: join(env.configDir, "platform.yaml"),
        approver: "auto",
        evalDir,
      });
      expect(report.tasks).toHaveLength(1);
      const [task] = report.tasks;
      expect(task.task_name).toBe("test-task");
      expect(task.status).toBe("COMPLETED");
      expect(task.acceptance).toBe("pass");
      expect(task.approver).toBe("auto");
      expect(task.tool_calls).toBeGreaterThanOrEqual(2);
      expect(task.approvals_auto).toBe(1); // write_file 一次审批，by:auto 预授权
      expect(task.approvals_total).toBe(1);
      expect(task.run_id).not.toBe("skipped");
      expect(task.elapsed_ms).toBeGreaterThanOrEqual(0);
      // 独立副本与独立账本
      expect(existsSync(join(task.workspace_copy, "src/app.ts"))).toBe(true);
      expect(existsSync(join(task.workspace_copy, "artifacts/report.md"))).toBe(true);
      expect(existsSync(task.database)).toBe(true);
      // 双输出
      expect(existsSync(report.json_path)).toBe(true);
      const markdown = readFileSync(report.markdown_path, "utf8");
      expect(markdown).toContain("| 任务 |");
      expect(markdown).toContain("test-task");
      expect(markdown).toContain("by:auto");
      // 未覆盖项如实标注
      expect(task.not_covered.join()).toContain("decider=mock");
    } finally {
      env.cleanup();
      rmSync(evalDir, { recursive: true, force: true });
    }
  });

  it("manual 人工模式：跑到待审批即停，记为待审批、不计为完成，副本无写副作用", async () => {
    const env = setupEnv({ files: { "src/app.ts": "x" }, script: "flow.yaml" });
    const evalDir = join(env.configDir, "..", "eval-out-manual");
    try {
      const report = await runEval({
        configPath: join(env.configDir, "platform.yaml"),
        approver: "manual",
        evalDir,
      });
      const [task] = report.tasks;
      expect(task.status).toBe("AWAITING_APPROVAL");
      expect(task.acceptance).toBe("pending_approval");
      expect(task.acceptance).not.toBe("pass");
      expect(task.approvals_auto).toBe(0);
      // 未批准不得写入：副本中交付物不存在
      expect(existsSync(join(task.workspace_copy, "artifacts/report.md"))).toBe(false);
      const markdown = readFileSync(report.markdown_path, "utf8");
      expect(markdown).toContain("不自动批准");
    } finally {
      env.cleanup();
      rmSync(evalDir, { recursive: true, force: true });
    }
  });

  it("未知任务 ID 直接报错（不默默跳过）", async () => {
    const env = setupEnv({ script: "flow.yaml" });
    try {
      await expect(
        runEval({ configPath: join(env.configDir, "platform.yaml"), taskIds: ["no-such-task"] }),
      ).rejects.toThrow(/未知任务/);
    } finally {
      env.cleanup();
    }
  });
});
