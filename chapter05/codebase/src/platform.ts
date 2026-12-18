import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "./domain.js";
import { loadConfig, type PlatformConfig } from "./config.js";
import { PolicyEngine } from "./policy.js";
import { ToolRegistry } from "./registry.js";
import { ToolRuntime } from "./runtime.js";
import { PlatformStore } from "./store.js";
import { Sandbox } from "./sandbox.js";
import { createCodebaseTools } from "./tools/index.js";
import { createHitlClient } from "./hitl/client.js";
import { loadTasks, type TaskConfig } from "./tasks.js";

export interface Platform {
  config: PlatformConfig;
  store: PlatformStore;
  sandbox: Sandbox;
  registry: ToolRegistry;
  policy: PolicyEngine;
  runtime: ToolRuntime;
  tasks: TaskConfig[];
  close(): void;
}

/** 装配根：config / sandbox / store / registry / policy / runtime。configOverride 优先于 configPath（eval 用独立库/副本）。 */
export function buildPlatform(options: { configPath?: string; configOverride?: PlatformConfig; workspace?: string } = {}): Platform {
  const baseConfig = options.configOverride ?? loadConfig(options.configPath);
  const workspaceRoot = options.workspace ? resolve(options.workspace) : undefined;
  const config = workspaceRoot
    ? { ...baseConfig, sandbox: { ...baseConfig.sandbox, root: workspaceRoot } }
    : baseConfig;
  const dbPathOverride = process.env.PLATFORM_DB_PATH ? resolve(process.env.PLATFORM_DB_PATH) : undefined;
  const store = new PlatformStore(dbPathOverride ?? config.runtime.database, config.runtime.context);
  const sandbox = new Sandbox(config.sandbox);
  const policy = new PolicyEngine(config.policy);
  const registry = new ToolRegistry();
  for (const tool of createCodebaseTools(sandbox, config.sandbox.root, config.tools.testCommand, config.memory, config.rag)) {
    registry.register(tool);
  }
  const hitlClient = createHitlClient(config.hitl);
  const runtime = new ToolRuntime(registry, policy, store, config.runtime, config.hitl, hitlClient);
  const tasks = loadTasks(config.tasks.file).map((task) =>
    workspaceRoot ? { ...task, workspaceRoot } : task,
  );
  return {
    config,
    store,
    sandbox,
    registry,
    policy,
    runtime,
    tasks,
    close() {
      store.close();
    },
  };
}

export function executionContext(input: {
  traceId: string;
  requestId: string;
  userId: string;
  tenantId: string;
  roles: string[];
  agentName?: string;
  task?: TaskConfig;
}): ExecutionContext {
  return {
    traceId: input.traceId,
    requestId: input.requestId,
    userId: input.userId,
    tenantId: input.tenantId,
    roles: input.roles,
    agentName: input.agentName ?? "codebase-agent",
    task: input.task,
  };
}

export function newTraceId(): string {
  return randomUUID();
}
