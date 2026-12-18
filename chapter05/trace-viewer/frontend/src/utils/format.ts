export interface HighlightSegment {
  text: string;
  matched: boolean;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)} ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(2)} 秒`;
  const mins = Math.floor(safe / 60_000);
  const secs = ((safe % 60_000) / 1000).toFixed(1);
  return `${mins} 分 ${secs} 秒`;
}

export function formatDurationShort(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  return `${(safe / 1000).toFixed(2)}s`;
}

export function formatTimestampMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '进行中';
  const d = new Date(ms);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function formatOffset(startMs: number, sessionStartMs: number): string {
  const delta = Math.max(0, startMs - sessionStartMs);
  if (delta < 1000) return `+${Math.round(delta)}ms`;
  return `+${(delta / 1000).toFixed(2)}s`;
}

export function formatTokens(count: number | null | undefined): string {
  if (count === null || count === undefined || Number.isNaN(count)) return '—';
  return `${count.toLocaleString()} tok`;
}

export function formatThroughput(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || Number.isNaN(tps)) return '—';
  return `${tps.toFixed(1)} tok/s`;
}

/**
 * 安全关键词高亮分段（M08）：绝不拼接 HTML，返回纯文本片段供 Vue 模板安全渲染 <mark>。
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const q = query.trim();
  if (!q) return [{ text, matched: false }];
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  let idx = lowerText.indexOf(lowerQ, cursor);
  while (idx !== -1) {
    if (idx > cursor) {
      segments.push({ text: text.slice(cursor, idx), matched: false });
    }
    segments.push({ text: text.slice(idx, idx + q.length), matched: true });
    cursor = idx + q.length;
    idx = lowerText.indexOf(lowerQ, cursor);
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), matched: false });
  }
  return segments;
}
