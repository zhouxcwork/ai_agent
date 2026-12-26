import { appendFileSync, createReadStream, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

export type RunStatus = "queued" | "running" | "completed" | "failed";

export interface RunRecord {
  run_id: string;
  tenant: string;
  status: RunStatus;
  output: string;
  error?: string;
  duration_ms: number;
  created_at: string;
  updated_at?: string;
}

export class RunStore {
  /** In-flight runs (queued / running) are never evicted by cache bounds. */
  private readonly activeRuns = new Map<string, RunRecord>();
  /** Bounded LRU cache for terminal runs (completed / failed). */
  private readonly terminalCache = new Map<string, RunRecord>();
  private readonly logPath: string;
  private readonly maxMemoryRuns: number;

  constructor(logPath: string, maxMemoryRuns = 1000) {
    if (!Number.isInteger(maxMemoryRuns) || maxMemoryRuns < 1) {
      throw new Error(`Invalid maxMemoryRuns: ${maxMemoryRuns} (must be a positive integer)`);
    }
    this.logPath = logPath;
    this.maxMemoryRuns = maxMemoryRuns;
    mkdirSync(dirname(logPath), { recursive: true });
  }

  private putTerminalLru(record: RunRecord): void {
    if (this.terminalCache.has(record.run_id)) {
      this.terminalCache.delete(record.run_id);
    }
    this.terminalCache.set(record.run_id, record);
    while (this.terminalCache.size > this.maxMemoryRuns) {
      const oldestKey = this.terminalCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.terminalCache.delete(oldestKey);
    }
  }

  async init(): Promise<void> {
    if (!existsSync(this.logPath)) return;
    let scanned = 0;
    try {
      const rl = createInterface({
        input: createReadStream(this.logPath, { encoding: "utf-8" }),
        crlfDelay: Infinity,
      });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const record = JSON.parse(trimmed) as RunRecord;
          if (record && typeof record.run_id === "string") {
            this.putTerminalLru(record);
            scanned += 1;
          }
        } catch {
          console.warn("[agent] skipped malformed line in runs.jsonl");
        }
      }
      if (scanned > 0) {
        console.log(
          `[agent] restored ${this.terminalCache.size} terminal run(s) into LRU cache (scanned ${scanned} line(s) from ${this.logPath})`,
        );
      }
    } catch (err) {
      console.warn("[agent] failed to read persisted runs:", err);
    }
  }

  upsertActive(record: RunRecord): void {
    this.activeRuns.set(record.run_id, record);
  }

  persistTerminal(record: RunRecord): void {
    this.activeRuns.delete(record.run_id);
    this.putTerminalLru(record);
    try {
      appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, "utf-8");
    } catch (err) {
      console.error("[agent] failed to persist run record:", err);
    }
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const active = this.activeRuns.get(runId);
    if (active) return active;

    const cached = this.terminalCache.get(runId);
    if (cached) {
      // Refresh LRU recency on cache hit
      this.terminalCache.delete(runId);
      this.terminalCache.set(runId, cached);
      return cached;
    }

    return this.findOnDisk(runId);
  }

  private async findOnDisk(runId: string): Promise<RunRecord | undefined> {
    if (!existsSync(this.logPath)) return undefined;
    let matched: RunRecord | undefined;
    try {
      const rl = createInterface({
        input: createReadStream(this.logPath, { encoding: "utf-8" }),
        crlfDelay: Infinity,
      });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.includes(runId)) continue;
        try {
          const parsed = JSON.parse(trimmed) as RunRecord;
          if (parsed.run_id === runId) {
            matched = parsed;
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch (err) {
      console.warn("[agent] failed to scan runs.jsonl:", err);
    }
    if (matched) {
      this.putTerminalLru(matched);
    }
    return matched;
  }

  get memorySize(): number {
    return this.terminalCache.size;
  }

  hasInTerminalCache(runId: string): boolean {
    return this.terminalCache.has(runId);
  }
}
