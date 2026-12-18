import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import type { ApprovalGate, ApprovalVia } from "./domain.js";
import type { LoopBudgetConfig } from "./loop-guard.js";
import type { PolicyConfig } from "./domain.js";

export interface ContextBudgetConfig {
  keepRecentTurns: number;
  auditMaxLines: number;
  auditMaxChars: number;
}

export interface SandboxConfig {
  /** 沙箱默认根（相对 config 目录）；任务 workspace 会覆盖为具体样本目录。 */
  root: string;
  denyRead: string[];
  denyWrite: string[];
  maxReadChars: number;
  maxOutputChars: number;
  maxCaptureBytes: number;
  commandTimeoutMs: number;
  killGraceMs: number;
  secretEnvPattern: string;
}

export interface HitlConfig {
  mode: "disabled" | "http";
  gate: ApprovalGate;
  baseUrl: string;
  apiKeyEnv: string;
  approvers: string[];
  timeoutMs: number;
  waitTimeoutMs: number;
}

export interface MemoryConfig {
  /** 是否启用长期记忆（注册记忆工具 + 开跑自动回读注入）。 */
  enabled: boolean;
  /** OKF bundle 根目录（相对 config 目录解析后的绝对路径；在 sandbox.root 之外，仅经记忆工具触达）。 */
  bundle: string;
  /** 开跑注入的概念条数上限。 */
  recallLimit: number;
  /** 开跑注入摘要的字符上限。 */
  recallChars: number;
  /** memory.remember 是否需要人工审批（直接映射 requiresConfirmation）。 */
  requireConfirmation: boolean;
}

export interface RagConfig {
  /** 是否启用 RAG 查询；false 或整段缺省时工具仍注册，调用返回 RAG_DISABLED。 */
  enabled: boolean;
  /** RAG 根目录（含 query.py 与 storage/；相对 config 目录解析后的绝对路径，在 sandbox.root 之外）。 */
  dir: string;
  /** Python 解释器（装齐 RAG 依赖的 venv 绝对路径）。 */
  python: string;
  /** 子进程超时毫秒（工具 timeoutMs = 本值 + 15000，恒严格大于）。 */
  subprocessTimeoutMs: number;
  /** 默认引用条数。 */
  topK: number;
}

export interface PlatformConfig {
  gateway: {
    baseUrl: string;
    apiKeyEnv: string;
    promptName: string;
    promptVersion: string;
  };
  prompt: { source: "local" | "gateway"; file: string };
  model: {
    providerId: string;
    id: string;
    name: string;
    contextWindow: number;
    maxTokens: number;
    inputPerMillion: number;
    outputPerMillion: number;
    cacheReadPerMillion: number;
  };
  runtime: LoopBudgetConfig & {
    database: string;
    context: ContextBudgetConfig;
  };
  hitl: HitlConfig;
  policy: PolicyConfig;
  sandbox: SandboxConfig;
  memory: MemoryConfig;
  rag: RagConfig;
  tools: { testCommand: string };
  tasks: { file: string };
  /** config 文件所在目录（相对路径基准）。 */
  configDir: string;
}

export function loadConfig(path = process.env.PLATFORM_CONFIG ?? "config/platform.yaml"): PlatformConfig {
  const absolutePath = resolve(path);
  const directory = dirname(absolutePath);
  const raw = parse(readFileSync(absolutePath, "utf8")) as any;
  return {
    gateway: {
      baseUrl: process.env.GATEWAY_BASE_URL ?? raw.gateway.base_url,
      apiKeyEnv: raw.gateway.api_key_env,
      promptName: raw.gateway.prompt_name,
      promptVersion: raw.gateway.prompt_version,
    },
    prompt: {
      source: raw.prompt?.source ?? "local",
      file: resolve(directory, raw.prompt?.file ?? "prompts.yaml"),
    },
    model: {
      providerId: raw.model.provider_id,
      id: raw.model.id,
      name: raw.model.name,
      contextWindow: raw.model.context_window,
      maxTokens: raw.model.max_tokens,
      inputPerMillion: raw.model.input_per_million,
      outputPerMillion: raw.model.output_per_million,
      cacheReadPerMillion: raw.model.cache_read_per_million,
    },
    runtime: {
      database: resolve(directory, raw.runtime.database),
      maxTurns: raw.runtime.max_turns,
      maxToolCalls: raw.runtime.max_tool_calls,
      maxRepeatedCall: raw.runtime.max_repeated_call,
      maxTotalTokens: raw.runtime.max_total_tokens,
      maxCostUsd: raw.runtime.max_cost_usd,
      maxDurationMs: raw.runtime.max_duration_ms,
      context: {
        keepRecentTurns: raw.runtime.context?.keep_recent_turns ?? 4,
        auditMaxLines: raw.runtime.context?.audit_max_lines ?? 40,
        auditMaxChars: raw.runtime.context?.audit_max_chars ?? 4000,
      },
    },
    hitl: {
      mode: (process.env.HITL_MODE as "disabled" | "http" | undefined) ?? raw.hitl?.mode ?? "disabled",
      gate: parseGate(raw.hitl?.gate ?? "auto"),
      baseUrl: raw.hitl?.base_url ?? "http://127.0.0.1:8790",
      apiKeyEnv: raw.hitl?.api_key_env ?? "HITL_API_KEY",
      approvers: raw.hitl?.approvers ?? [],
      timeoutMs: raw.hitl?.timeout_ms ?? 5000,
      waitTimeoutMs: raw.hitl?.wait_timeout_ms ?? 300000,
    },
    policy: {
      rolePermissions: raw.policy.role_permissions,
      agentToolAllowlist: raw.policy.agent_tool_allowlist,
    },
    sandbox: {
      root: resolve(directory, raw.sandbox.root),
      denyRead: raw.sandbox.deny_read ?? [],
      denyWrite: raw.sandbox.deny_write ?? [],
      maxReadChars: raw.sandbox.max_read_chars,
      maxOutputChars: raw.sandbox.max_output_chars,
      maxCaptureBytes: raw.sandbox.max_capture_bytes,
      commandTimeoutMs: raw.sandbox.command_timeout_ms,
      killGraceMs: raw.sandbox.kill_grace_ms,
      secretEnvPattern: raw.sandbox.secret_env_pattern,
    },
    memory: {
      enabled: raw.memory?.enabled ?? true,
      bundle: resolve(directory, raw.memory?.bundle ?? "../memory/okf"),
      recallLimit: raw.memory?.recall_limit ?? 8,
      recallChars: raw.memory?.recall_chars ?? 1200,
      requireConfirmation: raw.memory?.require_confirmation ?? true,
    },
    rag: {
      enabled: raw.rag?.enabled ?? false,
      dir: resolve(directory, raw.rag?.dir ?? "../../../rag"),
      python: resolve(directory, raw.rag?.python ?? "../../../../../../.venv/bin/python"),
      subprocessTimeoutMs: raw.rag?.subprocess_timeout_ms ?? 150_000,
      topK: raw.rag?.top_k ?? 5,
    },
    tools: { testCommand: raw.tools?.test_command ?? "npm test" },
    tasks: { file: resolve(directory, raw.tasks?.file ?? "tasks.yaml") },
    configDir: directory,
  };
}

/** gate 解析：字符串 auto/none，或 YAML 数组（工具名单）。 */
export function parseGate(value: unknown): ApprovalGate {
  if (value === "auto" || value === "none") return value;
  if (Array.isArray(value)) return value.map(String);
  return "auto";
}

export type { ApprovalVia };
