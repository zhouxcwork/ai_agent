const SENSITIVE_KEY_PATTERN = /(api[_-]?key|token|secret|password|passwd|authorization|cookie|credential)/i;

const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-***'],
  [/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer ***'],
  [
    /((?:DEEPSEEK|OPENAI|ANTHROPIC|HITL|GATEWAY)_[A-Z0-9_]*\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;]+)/g,
    '$1***',
  ],
  [/("(?:api_key|apiKey|authorization|password|secret|access_token|token)"\s*:\s*")((?:\\.|[^"\\])+)(")/gi, '$1***$3'],
];

const ABS_PATH_PATTERNS: Array<[RegExp, string]> = [
  [/\/Users\/[^/\s"'`<>]+\/[^\s"'`<>]*/g, '<workspace-path>'],
  [/\/home\/[^/\s"'`<>]+\/[^\s"'`<>]*/g, '<workspace-path>'],
  [/\/private\/var\/folders\/[^\s"'`<>]*/g, '<temp-workspace>'],
  [/[A-Za-z]:\\Users\\[^\\\s"'`<>]+(?:\\[^\s"'`<>]*)*/g, '<workspace-path>'],
];

export function sanitizeString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  for (const [pattern, replacement] of ABS_PATH_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function sanitizeValue<T>(value: T, depth = 0): T {
  if (depth > 20) {
    return '[truncated: max depth exceeded]' as unknown as T;
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1)) as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key) && typeof item === 'string' && item.length > 0) {
        out[key] = '***';
      } else {
        out[key] = sanitizeValue(item, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * 边界感知的流式脱敏器（彻底解决 C01 与 T21）：
 * 仅在明确闭合的安全边界（换行，或远离敏感前缀的空白/分隔符）处切出已完整闭合的前缀进行脱敏；
 * 未闭合的尾部始终保留原文在缓冲区中，绝不提前替换导致后半截密钥脱离前缀泄露。
 */
export class StreamingSanitizer {
  private rawBuf = '';

  push(chunk: string): string {
    if (!chunk) return '';
    this.rawBuf += chunk;

    const splitIdx = this.findSafeSplitIndex(this.rawBuf);
    if (splitIdx <= 0) {
      return '';
    }
    const safePrefix = this.rawBuf.slice(0, splitIdx);
    this.rawBuf = this.rawBuf.slice(splitIdx);
    return sanitizeString(safePrefix);
  }

  flush(): string {
    if (!this.rawBuf) return '';
    const remaining = sanitizeString(this.rawBuf);
    this.rawBuf = '';
    return remaining;
  }

  private findSafeSplitIndex(buf: string): number {
    for (let idx = buf.length - 1; idx >= 0; idx -= 1) {
      const ch = buf[idx];
      const isWhitespace = /\s/.test(ch);
      const isCjkBoundary = /[，。！？；：、）》」』】\u4e00-\u9fff]/.test(ch);
      if (isWhitespace || isCjkBoundary) {
        const prefix = buf.slice(0, idx + 1);
        if (!this.isUnsafePrefix(prefix, isWhitespace)) {
          return idx + 1;
        }
      }
    }
    return 0;
  }

  private isUnsafePrefix(prefix: string, endsWithWhitespace: boolean): boolean {
    // 1. Bearer 后尚未跟完整 token
    if (/\bBearer\s+$/i.test(prefix)) return true;
    // 2. 环境变量赋值尚未闭合（如 "DEEPSEEK_API_KEY "、"DEEPSEEK_API_KEY = " 或含转义的未闭合引号值）
    if (
      /(?:DEEPSEEK|OPENAI|ANTHROPIC|HITL|GATEWAY)_[A-Z0-9_]*\s*(?:[=:]\s*(?:"(?:\\.|[^"\\])*\\?|'(?:\\.|[^'\\])*\\?)?)?$/.test(
        prefix,
      )
    ) {
      return true;
    }
    // 3. JSON 敏感键等待冒号/值，或处于含转义引号的未闭合值内部（如 '{"password":"FAKE\" '）
    if (/"(?:api_key|apiKey|authorization|password|secret|access_token|token)"\s*:?\s*$/i.test(prefix)) {
      return true;
    }
    if (
      /"(?:api_key|apiKey|authorization|password|secret|access_token|token)"\s*:\s*"(?:\\.|[^"\\])*\\?$/i.test(prefix)
    ) {
      return true;
    }
    // 4. 非空白边界（如中文字符）需额外避开未闭合的无引号环境变量值或绝对路径（如 /Users/张三/app）
    if (!endsWithWhitespace) {
      if (/(?:DEEPSEEK|OPENAI|ANTHROPIC|HITL|GATEWAY)_[A-Z0-9_]*\s*[=:]\s*[^\s"',;]+$/.test(prefix)) {
        return true;
      }
      if (/(?:\/Users\/|\/home\/|\/private\/var\/folders\/|[A-Za-z]:\\Users\\)[^\s"'`<>]*$/.test(prefix)) {
        return true;
      }
    }
    return false;
  }
}
