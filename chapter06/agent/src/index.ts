import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGatewayModelRuntime,
  runPiAgent,
  type AgentConfig,
  type AgentExecutionResult,
  type RunPiAgentOptions,
} from "./agent.js";
import {
  createAgentMetrics,
  normalizeMetricTenant,
  parseAllowedTenants,
  type AgentMetrics,
} from "./metrics.js";
import { RunStore, type RunRecord } from "./store.js";

export type RunExecutor = (input: string, options?: RunPiAgentOptions) => Promise<AgentExecutionResult>;

export interface AppServerDeps {
  modelId: string;
  gatewayBaseUrl: string;
  store: RunStore;
  metrics: AgentMetrics;
  allowedTenants: Set<string>;
  executeRun: RunExecutor;
}

interface SseEvent {
  event: "status" | "delta" | "done";
  data: unknown;
}

interface RunChannel {
  history: SseEvent[];
  subscribers: Set<ServerResponse>;
  done: boolean;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function writeSseEvent(res: ServerResponse, evt: SseEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) {
      throw new Error("Request body exceeds 1MB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

export type AppServer = Server & {
  gracefulShutdown: (graceMs?: number) => Promise<void>;
};

export function createAppServer(deps: AppServerDeps): AppServer {
  const channels = new Map<string, RunChannel>();
  const activeControllers = new Map<string, AbortController>();
  const activePromises = new Map<string, Promise<unknown>>();

  function getOrCreateChannel(runId: string): RunChannel {
    let ch = channels.get(runId);
    if (!ch) {
      ch = { history: [], subscribers: new Set(), done: false };
      channels.set(runId, ch);
    }
    return ch;
  }

  function publish(runId: string, evt: SseEvent): void {
    const ch = getOrCreateChannel(runId);
    ch.history.push(evt);
    if (evt.event === "done") {
      ch.done = true;
    }
    for (const sub of ch.subscribers) {
      writeSseEvent(sub, evt);
      if (evt.event === "done" && !sub.writableEnded) {
        sub.end();
      }
    }
    if (evt.event === "done") {
      ch.subscribers.clear();
      // Keep finished channel briefly for immediate late SSE readers, then release
      setTimeout(() => channels.delete(runId), 60_000).unref();
    }
  }

  async function executeAndRecord(
    runId: string,
    input: string,
    tenant: string,
    createdAt: string,
    emitEvents: boolean,
    controller: AbortController,
  ): Promise<RunRecord> {
    const metricTenant = normalizeMetricTenant(tenant, deps.allowedTenants);
    const runningRecord: RunRecord = {
      run_id: runId,
      tenant,
      status: "running",
      output: "",
      duration_ms: 0,
      created_at: createdAt,
      updated_at: new Date().toISOString(),
    };
    deps.store.upsertActive(runningRecord);
    if (emitEvents) {
      publish(runId, { event: "status", data: { run_id: runId, status: "running" } });
    }

    const startedAt = performance.now();
    deps.metrics.agentRunsInFlight.inc();
    let status: "completed" | "failed" = "completed";
    let output = "";
    let errorMessage: string | undefined;

    let onAbort: (() => void) | undefined;
    try {
      if (controller.signal.aborted) {
        throw new Error("Agent run aborted: server shutting down");
      }
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("Agent run aborted: server shutting down"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
      const runOptions: RunPiAgentOptions = {
        signal: controller.signal,
        ...(emitEvents
          ? {
              onDelta(delta) {
                publish(runId, { event: "delta", data: { run_id: runId, delta } });
              },
            }
          : {}),
      };
      const result = await Promise.race([deps.executeRun(input, runOptions), abortPromise]);
      output = result.output;
    } catch (err) {
      status = "failed";
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      activeControllers.delete(runId);
      activePromises.delete(runId);
      deps.metrics.agentRunsInFlight.dec();
    }

    const durationMs = Math.round(performance.now() - startedAt);
    const terminal: RunRecord = {
      run_id: runId,
      tenant,
      status,
      output,
      ...(errorMessage ? { error: errorMessage } : {}),
      duration_ms: durationMs,
      created_at: createdAt,
      updated_at: new Date().toISOString(),
    };

    deps.metrics.agentRunsTotal.inc({ status, tenant: metricTenant });
    deps.metrics.agentRunDurationMs.observe({ status, tenant: metricTenant }, durationMs);
    deps.store.persistTerminal(terminal);

    if (status === "failed") {
      console.error(`[agent] run ${runId} failed (${durationMs}ms):`, errorMessage);
    }

    if (emitEvents) {
      publish(runId, { event: "status", data: { run_id: runId, status } });
      publish(runId, { event: "done", data: terminal });
    }
    return terminal;
  }

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";

    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        sendJson(res, 400, { error: "Invalid request URL" });
        return;
      }
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          model: deps.modelId,
          gateway: deps.gatewayBaseUrl,
        });
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        const metricsText = await deps.metrics.registry.metrics();
        res.writeHead(200, {
          "Content-Type": deps.metrics.registry.contentType,
          "Content-Length": Buffer.byteLength(metricsText),
        });
        res.end(metricsText);
        return;
      }

      if (method === "POST" && pathname === "/v1/runs") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }

        const input = typeof body.input === "string" ? body.input.trim() : "";
        const tenant = typeof body.tenant === "string" && body.tenant.trim() ? body.tenant.trim() : "default";
        const isAsync = body.async === true || url.searchParams.get("async") === "true";
        if (!input) {
          sendJson(res, 400, { error: "Field 'input' is required and must be a non-empty string" });
          return;
        }

        const runId = `run-${randomUUID()}`;
        const createdAt = new Date().toISOString();

        const controller = new AbortController();
        activeControllers.set(runId, controller);

        if (isAsync) {
          const queuedRecord: RunRecord = {
            run_id: runId,
            tenant,
            status: "queued",
            output: "",
            duration_ms: 0,
            created_at: createdAt,
            updated_at: createdAt,
          };
          deps.store.upsertActive(queuedRecord);
          publish(runId, { event: "status", data: { run_id: runId, status: "queued" } });
          const runPromise = new Promise<RunRecord>((resolve) => {
            setImmediate(() => {
              void executeAndRecord(runId, input, tenant, createdAt, true, controller).then(resolve);
            });
          });
          activePromises.set(runId, runPromise);
          sendJson(res, 202, queuedRecord);
          return;
        }

        const runPromise = executeAndRecord(runId, input, tenant, createdAt, false, controller);
        activePromises.set(runId, runPromise);
        const terminal = await runPromise;
        sendJson(res, terminal.status === "completed" ? 200 : 502, terminal);
        return;
      }

      const eventsMatch = method === "GET" ? pathname.match(/^\/v1\/runs\/([^/]+)\/events$/) : null;
      if (eventsMatch) {
        let runId: string;
        try {
          runId = decodeURIComponent(eventsMatch[1]);
        } catch {
          sendJson(res, 400, { error: "Invalid run_id encoding" });
          return;
        }
        const record = await deps.store.get(runId);
        if (!record) {
          sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const ch = channels.get(runId);
        if (ch) {
          for (const evt of ch.history) {
            writeSseEvent(res, evt);
          }
          if (ch.done) {
            res.end();
            return;
          }
          ch.subscribers.add(res);
          req.on("close", () => {
            ch.subscribers.delete(res);
          });
          return;
        }

        // Terminal record loaded from disk after restart
        writeSseEvent(res, { event: "status", data: { run_id: runId, status: record.status } });
        writeSseEvent(res, { event: "done", data: record });
        res.end();
        return;
      }

      const runMatch = method === "GET" ? pathname.match(/^\/v1\/runs\/([^/]+)$/) : null;
      if (runMatch) {
        let runId: string;
        try {
          runId = decodeURIComponent(runMatch[1]);
        } catch {
          sendJson(res, 400, { error: "Invalid run_id encoding" });
          return;
        }
        const record = await deps.store.get(runId);
        if (!record) {
          sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }
        sendJson(res, 200, record);
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      console.error("[agent] unhandled error:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal Server Error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }) as AppServer;

  server.gracefulShutdown = async (graceMs = 5000): Promise<void> => {
    const closePromise = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections?.();

    if (activePromises.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...activePromises.values()]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    if (activeControllers.size > 0) {
      for (const ctrl of activeControllers.values()) {
        ctrl.abort();
      }
      await Promise.allSettled([...activePromises.values()]);
    }

    server.closeAllConnections?.();
    await closePromise;
  };

  return server;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid environment variable ${name}=${raw} (must be a positive integer)`);
  }
  return parsed;
}

async function main() {
  const port = parsePositiveIntEnv("PORT", 8080);
  const host = process.env.HOST ?? "0.0.0.0";
  const dataDir = process.env.AGENT_DATA_DIR ?? "/app/data";
  const maxMemoryRuns = parsePositiveIntEnv("AGENT_MAX_MEMORY_RUNS", 1000);

  const agentConfig: AgentConfig = {
    gatewayBaseUrl: requiredEnv("GATEWAY_BASE_URL"),
    gatewayApiKey: requiredEnv("GATEWAY_API_KEY"),
    modelId: process.env.AGENT_MODEL?.trim() || "deepseek-flash",
    agentDir: join(dataDir, "pi-agent-dir"),
    workDir: join(dataDir, "workspace"),
    timeoutMs: parsePositiveIntEnv("AGENT_RUN_TIMEOUT_MS", 90000),
  };

  const store = new RunStore(join(dataDir, "runs.jsonl"), maxMemoryRuns);
  await store.init();
  const allowedTenants = parseAllowedTenants(process.env.ALLOWED_METRIC_TENANTS);
  const metrics = createAgentMetrics(true, allowedTenants);
  const runtimeState = await createGatewayModelRuntime(agentConfig);

  const server = createAppServer({
    modelId: agentConfig.modelId,
    gatewayBaseUrl: agentConfig.gatewayBaseUrl,
    store,
    metrics,
    allowedTenants,
    executeRun: (input, options) => runPiAgent(input, agentConfig, runtimeState, options),
  });

  server.listen(port, host, () => {
    console.log(`[agent] listening on http://${host}:${port} (model=${agentConfig.modelId})`);
  });

  const shutdownGraceMs = parsePositiveIntEnv("AGENT_SHUTDOWN_GRACE_MS", 5000);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[agent] shutting down...");
    void server.gracefulShutdown(shutdownGraceMs).finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  main().catch((err) => {
    console.error("[agent] fatal startup error:", err);
    process.exit(1);
  });
}
