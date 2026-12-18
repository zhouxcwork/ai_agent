import { describe, expect, it } from "vitest";
import { applyContractRules, renderContract } from "../../src/contract.js";

describe("参数契约（补充规则 + 渲染）", () => {
  it("apply_patch：search 与 replace 相同 / 纯空白锚点 → 报错", () => {
    expect(applyContractRules("repo.apply_patch", { path: "src/a.ts", search: "x", replace: "x" }).join()).toContain(
      "补丁无变化",
    );
    expect(applyContractRules("repo.apply_patch", { path: "src/a.ts", search: "  ", replace: "y" }).join()).toContain(
      "search 不能为纯空白",
    );
  });

  it("run_command：首元素含空白或 shell 元字符 → 报错（无 shell 解析的统一口径）", () => {
    expect(applyContractRules("repo.run_command", { command: ["ls -la"] }).join()).toContain("command[0] 不能含空白");
    expect(applyContractRules("repo.run_command", { command: ["cat|x"] }).join()).toContain("command[0] 不能含 shell 元字符");
    expect(applyContractRules("repo.run_command", { command: ["node", "--test"] })).toEqual([]);
  });

  it("写入类工具：node_modules/ 与 dist/ 目标 → 契约层拒绝", () => {
    expect(applyContractRules("repo.write_file", { path: "node_modules/a.js", content: "x" }).join()).toContain(
      "只读目录",
    );
    expect(applyContractRules("repo.apply_patch", { path: "dist/a.js", search: "a", replace: "b" }).join()).toContain(
      "只读目录",
    );
  });

  it("控制字符参数被通用规则拒绝", () => {
    expect(applyContractRules("repo.read_file", { path: "a\u0000b" }).join()).toContain("控制字符");
  });

  it("renderContract 渲染十三件工具，risk 与审批列齐全", async () => {
    const { setupEnv } = await import("./test-support.js");
    const env = setupEnv();
    try {
      const table = renderContract(env.platform.registry.list());
      const tools = env.platform.registry.list();
      expect(tools).toHaveLength(13);
      for (const tool of tools) {
        expect(table).toContain(tool.metadata.internalName);
        expect(table).toContain(tool.modelName);
      }
      expect(table).toContain("repo.run_test");
      expect(table).toContain("execute");
      expect(table).toContain("按任务策略");
      expect(table).toContain("自动执行");
    } finally {
      env.cleanup();
    }
  });
});
