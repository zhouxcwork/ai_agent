import { createHash } from "node:crypto";
import type { ContextBudgetConfig } from "./config.js";

export interface ContextBudgetReport {
  compressedTurns: number;
  beforeChars: number;
  afterChars: number;
}

interface AnyMessage {
  role: string;
  content?: unknown;
  toolName?: unknown;
  toolCallId?: unknown;
  isError?: unknown;
}

/**
 * 上下文预算：近期轮保留原文，更早轮的工具结果原地压成一行摘要
 * （工具名 + 状态 + 全量内容 sha256 短前缀），超长文本按 auditMaxChars 截断。
 * 沿用 harness_agent 的「原地改写」约定：不追加新消息、不移动数组，
 * 只改写既有消息对象的 content，避免 pi 会话历史出现分叉副本。
 */
export function compressHistory(
  messages: readonly AnyMessage[],
  budget: ContextBudgetConfig,
): ContextBudgetReport {
  const beforeChars = countChars(messages);
  // 轮界：assistant 消息开启一轮（其后的 toolResult 归属该轮）。
  const assistantIndexes = messages
    .map((message, index) => (message.role === "assistant" ? index : -1))
    .filter((index) => index >= 0);
  const keepFrom =
    assistantIndexes.length > budget.keepRecentTurns
      ? assistantIndexes[assistantIndexes.length - budget.keepRecentTurns]
      : 0;

  let compressedTurns = 0;
  let turnSeenCompressed = false;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "assistant") turnSeenCompressed = false;
    if (index >= keepFrom) {
      // 近期轮：只对异常巨大的文本做上限截断。
      clipMessageText(message, budget.auditMaxChars * 2);
      continue;
    }
    if (message.role === "toolResult") {
      if (!turnSeenCompressed) {
        compressedTurns += 1;
        turnSeenCompressed = true;
      }
      compressToolResult(message);
    } else if (message.role === "assistant") {
      clipMessageText(message, budget.auditMaxChars);
    }
  }
  return { compressedTurns, beforeChars, afterChars: countChars(messages) };
}

/** 单条 toolResult → 一行摘要；全量哈希前缀保留，原文可经审计核对。 */
function compressToolResult(message: AnyMessage): void {
  const parts = normalizeContentParts(message.content);
  const fullText = parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
  const digest = createHash("sha256").update(fullText, "utf8").digest("hex").slice(0, 12);
  const isError = message.isError === true;
  const toolName = typeof message.toolName === "string" ? message.toolName : String(message.toolCallId ?? "tool");
  const firstLine = fullText.trim().split("\n")[0]?.slice(0, 80) ?? "";
  const summary = `[压缩] ${toolName} → ${isError ? "FAILED" : "OK"} ${firstLine} (sha256:${digest})`;
  message.content = [{ type: "text", text: summary }];
}

function clipMessageText(message: AnyMessage, maxChars: number): void {
  const parts = normalizeContentParts(message.content);
  let changed = false;
  const updated = parts.map((part) => {
    if (typeof part.text !== "string" || part.text.length <= maxChars) return part;
    changed = true;
    const digest = createHash("sha256").update(part.text, "utf8").digest("hex").slice(0, 12);
    return {
      ...part,
      text: `${part.text.slice(0, maxChars)}\n[截断 sha256:${digest}]`,
    };
  });
  if (changed) message.content = updated;
}

function normalizeContentParts(content: unknown): Record<string, unknown>[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content as Record<string, unknown>[];
}

function countChars(messages: readonly AnyMessage[]): number {
  return messages.reduce((total, message) => {
    return total + normalizeContentParts(message.content).reduce((sum, part) => {
      return sum + (typeof part.text === "string" ? part.text.length : 0);
    }, 0);
  }, 0);
}

/** 渲染给模型的审计注入：行数与字符双上限（audit_max_lines / audit_max_chars）。 */
export function clipAuditBlock(lines: string[], budget: ContextBudgetConfig): { text: string; truncated: boolean } {
  const keptLines = lines.slice(0, budget.auditMaxLines);
  let text = keptLines.join("\n");
  let truncated = lines.length > keptLines.length;
  if (text.length > budget.auditMaxChars) {
    text = text.slice(0, budget.auditMaxChars);
    truncated = true;
  }
  return { text, truncated };
}
