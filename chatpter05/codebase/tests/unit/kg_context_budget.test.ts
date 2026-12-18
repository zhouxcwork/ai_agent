import { describe, expect, it } from "vitest";
import { clipAuditBlock, compressHistory } from "../../src/context-budget.js";
import { clipText, sha256Hex } from "../../src/tools/clip.js";
import type { ContextBudgetConfig } from "../../src/config.js";

const budget: ContextBudgetConfig = { keepRecentTurns: 2, auditMaxLines: 10, auditMaxChars: 500 };

interface TestMessage {
  role: string;
  content?: unknown;
  toolName?: string;
  isError?: boolean;
}

function turn(index: number, resultLength = 50): TestMessage[] {
  return [
    { role: "assistant", content: [{ type: "text", text: `第${index}轮结论` }] },
    {
      role: "toolResult",
      toolName: `repo.read_file`,
      content: [{ type: "text", text: `R${index}-${"x".repeat(resultLength)}` }],
    },
  ];
}

describe("上下文预算（渲染与压缩）", () => {
  it("旧步骤压成一行摘要：带工具名、状态与全量哈希短前缀", () => {
    const messages: TestMessage[] = [];
    for (let index = 1; index <= 4; index += 1) messages.push(...turn(index, 300));
    messages.push(...turn(5, 300)); // 近 2 轮 = 第4、5轮保留
    const report = compressHistory(messages as never, budget);

    const oldResult = messages[1] as TestMessage; // 第1轮 toolResult → 已压缩
    const summary = JSON.stringify(oldResult.content);
    expect(summary).toContain("[压缩]");
    expect(summary).toContain("repo.read_file");
    expect(summary).toMatch(/sha256:[0-9a-f]{12}/);
    // 一行摘要远小于原文（原文 300+ 字符只保留 80 字符预览）
    expect(summary.length).toBeLessThan(200);

    const recentResult = messages[messages.length - 1] as TestMessage; // 第5轮 → 原文
    expect(JSON.stringify(recentResult.content)).toContain("R5-");
    expect(report.compressedTurns).toBe(3);
    expect(report.afterChars).toBeLessThan(report.beforeChars);
  });

  it("失败结果的一行摘要带 FAILED 标记", () => {
    const messages: TestMessage[] = [
      ...turn(1),
      { role: "assistant", content: [{ type: "text", text: "重试" }] },
      {
        role: "toolResult",
        toolName: "repo.run_test",
        isError: true,
        content: [{ type: "text", text: "exit 1\nboom" }],
      },
      ...turn(2),
      ...turn(3),
    ];
    compressHistory(messages as never, { ...budget, keepRecentTurns: 1 });
    const failed = messages.find(
      (message) => message.role === "toolResult" && message.toolName === "repo.run_test",
    ) as TestMessage;
    expect(JSON.stringify(failed.content)).toContain("FAILED");
  });

  it("近期轮的超长文本也会被截断（带 [截断 sha256:] 标记）", () => {
    const messages: TestMessage[] = [
      ...turn(1, 20),
      { role: "assistant", content: [{ type: "text", text: "长回复".repeat(400) }] },
      ...turn(2, 20),
    ];
    compressHistory(messages as never, { ...budget, auditMaxChars: 200 });
    const longAssistant = messages.find((message) => JSON.stringify(message.content).includes("长回复")) as TestMessage;
    const text = JSON.stringify(longAssistant.content);
    expect(text).toContain("[截断 sha256:");
    expect(text.length).toBeLessThan(600);
  });

  it("clipText：截断时保留全量 sha256 与原长（AC-5 审计留全量哈希）", () => {
    const clipped = clipText("hello world!", 5);
    expect(clipped).toMatchObject({ content: "hello", truncated: true, fullLength: 12 });
    expect(clipped.sha256).toBe(sha256Hex("hello world!"));
    expect(clipText("short", 100).truncated).toBe(false);
  });

  it("clipAuditBlock：行数与字符双上限", () => {
    const lines = Array.from({ length: 30 }, (_item, index) => `line-${index}`);
    const clipped = clipAuditBlock(lines, budget);
    expect(clipped.text.split("\n")).toHaveLength(10);
    expect(clipped.truncated).toBe(true);

    const wide = ["x".repeat(300), "y".repeat(300)];
    const clippedWide = clipAuditBlock(wide, budget);
    expect(clippedWide.text.length).toBeLessThanOrEqual(500);
    expect(clippedWide.truncated).toBe(true);
  });
});
