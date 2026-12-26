import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export interface AgentMetrics {
  registry: Registry;
  agentRunsTotal: Counter<"status" | "tenant">;
  agentRunDurationMs: Histogram<"status" | "tenant">;
  agentRunsInFlight: Gauge;
}

export function parseAllowedTenants(raw?: string): Set<string> {
  const source = raw?.trim() || "demo,default,staging,prod";
  return new Set(
    source
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

/**
 * Low-cardinality guard for Prometheus tenant labels:
 * allowlisted tenants pass through; arbitrary values collapse to "other".
 * Original tenant names remain preserved in runs.jsonl for audit/debugging.
 */
export function normalizeMetricTenant(rawTenant: string, allowedTenants: Set<string>): string {
  return allowedTenants.has(rawTenant) ? rawTenant : "other";
}

export function createAgentMetrics(
  includeDefaultMetrics = true,
  allowedTenants: Set<string> = parseAllowedTenants(),
): AgentMetrics {
  const registry = new Registry();

  if (includeDefaultMetrics) {
    collectDefaultMetrics({
      register: registry,
      prefix: "agent_process_",
    });
  }

  const agentRunsTotal = new Counter({
    name: "agent_runs_total",
    help: "Total number of PI Agent runs partitioned by status and tenant",
    labelNames: ["status", "tenant"] as const,
    registers: [registry],
  });

  const agentRunDurationMs = new Histogram({
    name: "agent_run_duration_ms",
    help: "Duration of PI Agent runs in milliseconds",
    labelNames: ["status", "tenant"] as const,
    buckets: [100, 300, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 90000],
    registers: [registry],
  });

  const agentRunsInFlight = new Gauge({
    name: "agent_runs_in_flight",
    help: "Current number of in-flight PI Agent runs",
    registers: [registry],
  });

  // Pre-initialize counter series with 0 so the very first failure/success increase() is observable
  const metricTenants = new Set([...allowedTenants, "other"]);
  for (const tenant of metricTenants) {
    agentRunsTotal.inc({ status: "completed", tenant }, 0);
    agentRunsTotal.inc({ status: "failed", tenant }, 0);
  }

  return { registry, agentRunsTotal, agentRunDurationMs, agentRunsInFlight };
}
