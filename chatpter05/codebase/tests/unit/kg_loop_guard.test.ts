import { describe, expect, it } from "vitest";
import { LoopGuard, type LoopBudgetConfig } from "../../src/loop-guard.js";

const base: LoopBudgetConfig = {
  maxTurns: 3,
  maxToolCalls: 5,
  maxRepeatedCall: 2,
  maxTotalTokens: 1000,
  maxCostUsd: 0.5,
  maxDurationMs: 60_000,
};

describe("Loop 护栏（预算与重复调用）", () => {
  it("轮数预算：达 maxTurns 即停", () => {
    const guard = new LoopGuard(base);
    guard.observeTurn();
    guard.observeTurn();
    expect(guard.shouldStop().stop).toBe(false);
    guard.observeTurn();
    expect(guard.shouldStop().code).toBe("MAX_TURNS");
  });

  it("工具调用预算：beforeToolCall 拒绝并停", () => {
    const guard = new LoopGuard(base);
    for (let index = 0; index < 5; index += 1) {
      expect(guard.beforeToolCall(`repo.read_file#${index}`, {}).allow).toBe(true);
    }
    const denied = guard.beforeToolCall("repo.read_file#extra", {});
    expect(denied.allow).toBe(false);
    expect(denied.code).toBe("MAX_TOOL_CALLS");
    expect(guard.shouldStop().code).toBe("MAX_TOOL_CALLS");
  });

  it("重复调用熔断：同工具同参数超过 maxRepeatedCall 拒绝", () => {
    const guard = new LoopGuard(base);
    const args = { path: "src/a.ts" };
    expect(guard.beforeToolCall("repo.read_file", args).allow).toBe(true);
    expect(guard.beforeToolCall("repo.read_file", args).allow).toBe(true);
    const denied = guard.beforeToolCall("repo.read_file", args);
    expect(denied.code).toBe("REPEATED_TOOL_CALL");
    // 参数不同不算重复
    expect(guard.beforeToolCall("repo.read_file", { path: "src/b.ts" }).allow).toBe(true);
  });

  it("Token 与 Cost 预算", () => {
    const tokenGuard = new LoopGuard(base);
    tokenGuard.observeAssistantUsage({ totalTokens: 1200, costUsd: 0.1 });
    expect(tokenGuard.shouldStop().code).toBe("MAX_TOKENS");

    const costGuard = new LoopGuard(base);
    costGuard.observeAssistantUsage({ totalTokens: 100, costUsd: 0.6 });
    expect(costGuard.shouldStop().code).toBe("MAX_COST");
  });

  it("总时限预算", () => {
    const guard = new LoopGuard({ ...base, maxDurationMs: 0 });
    expect(guard.beforeToolCall("repo.read_file", {}).code).toBe("MAX_DURATION");
    expect(guard.shouldStop().code).toBe("MAX_DURATION");
  });

  it("AWAITING_APPROVAL 优先于一切预算判定", () => {
    const guard = new LoopGuard({ ...base, maxTurns: 1 });
    guard.observeTurn();
    expect(guard.shouldStop("approval-1").code).toBe("AWAITING_APPROVAL");
  });

  it("任务预算覆盖：更小的 maxTurns 生效", () => {
    const guard = new LoopGuard(base, { maxTurns: 1, maxToolCalls: 2 });
    guard.observeTurn();
    expect(guard.shouldStop().code).toBe("MAX_TURNS");
    expect(guard.beforeToolCall("a", {}).allow).toBe(true);
    expect(guard.beforeToolCall("b", {}).allow).toBe(true);
    expect(guard.beforeToolCall("c", {}).code).toBe("MAX_TOOL_CALLS");
  });
});
