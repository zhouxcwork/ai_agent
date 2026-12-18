import { createHash } from "node:crypto";

export interface ClippedText {
  content: string;
  truncated: boolean;
  sha256: string;
  fullLength: number;
}

/** 全量哈希永远保留（审计可核对），注入模型/日志的只剩截断后的预览。 */
export function clipText(text: string, maxChars: number): ClippedText {
  return {
    content: text.length <= maxChars ? text : text.slice(0, maxChars),
    truncated: text.length > maxChars,
    sha256: sha256Hex(text),
    fullLength: text.length,
  };
}

export function clipLines(text: string, maxLines: number): ClippedText {
  const lines = text.split("\n");
  return {
    content: lines.length <= maxLines ? text : lines.slice(0, maxLines).join("\n"),
    truncated: lines.length > maxLines,
    sha256: sha256Hex(text),
    fullLength: text.length,
  };
}

/** 保头保尾截断：失败信息常在尾部（汇总/断言），只保头会丢证据。 */
export function clipHeadTail(text: string, maxChars: number): ClippedText {
  if (text.length <= maxChars) {
    return { content: text, truncated: false, sha256: sha256Hex(text), fullLength: text.length };
  }
  const marker = `\n…[截断，全量 sha256:${sha256Hex(text).slice(0, 12)}]…\n`;
  const budget = maxChars - marker.length;
  const headLength = Math.floor(budget * 0.7);
  const tailLength = Math.max(budget - headLength, 0);
  return {
    content: text.slice(0, headLength) + marker + (tailLength > 0 ? text.slice(-tailLength) : ""),
    truncated: true,
    sha256: sha256Hex(text),
    fullLength: text.length,
  };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
