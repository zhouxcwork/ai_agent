import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExecutionContext, TaskRuntimeInfo } from "../../src/domain.js";
import { buildPlatform, executionContext, type Platform } from "../../src/platform.js";
import type { TaskConfig } from "../../src/tasks.js";

export interface TestEnv {
  platform: Platform;
  configDir: string;
  workdir: string;
  /** RAG fixture 目录（默认模板指向这里；kg_rag 向其中写假 query.py）。 */
  ragDir: string;
  task: TaskConfig;
  contextFor(extra?: Partial<Parameters<typeof executionContext>[0]>): ExecutionContext;
  cleanup(): void;
}

export interface SetupOptions {
  /** 写入任务工作区的文件（相对 workdir）。 */
  files?: Record<string, string>;
  /** 任务 approval gate；默认 auto。 */
  gate?: "auto" | "none" | string[];
  /** 任务 deny_write_extra。 */
  denyWriteExtra?: string[];
  /** 任务 allow_write_extra（受控写入例外）。 */
  allowWriteExtra?: string[];
  /** 交付物：默认 file 型 artifacts/report.md。 */
  deliverable?: { type: "file" | "tests_pass"; path?: string; test_command?: string };
  testCommand?: string;
  hitlMode?: "disabled" | "http";
  budgetPatch?: string;
  /** 给任务注入离线决策脚本（相对 configDir 的 scripts/ 下）。 */
  script?: string;
  /** 记忆 bundle 根（默认临时目录内 memory/okf；跨会话用例显式传同一绝对路径）。 */
  memoryBundle?: string;
  /** RAG 配置覆盖：null=模板不写 rag 段（测缺省 → RAG_DISABLED）；缺省=启用段指向临时 ragDir（node 充当 python）。 */
  rag?: { enabled?: boolean; dir?: string; python?: string; subprocessTimeoutMs?: number; topK?: number } | null;
}

/** 临时目录 + 隔离配置（独立 platform.db / sandbox root / 任务）。 */
export function setupEnv(options: SetupOptions = {}): TestEnv {
  const root = mkdtempSync(join(tmpdir(), "kg-v2-"));
  const configDir = join(root, "config");
  const workdir = join(root, "workspace");
  const ragDir = join(root, "rag");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  mkdirSync(ragDir, { recursive: true });
  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    const absolute = join(workdir, relativePath);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  if (options.script) {
    mkdirSync(join(configDir, "scripts"), { recursive: true });
    writeFileSync(
      join(configDir, "scripts", options.script),
      `
name: eval-flow
steps:
  - tool_calls:
      - name: repo.read_directory
        args: { path: . }
  - tool_calls:
      - name: repo.write_file
        args:
          path: artifacts/report.md
          content: "# eval"
`,
      "utf8",
    );
  }
  writeFileSync(
    join(configDir, "platform.yaml"),
    `
gateway:
  base_url: http://127.0.0.1:1
  api_key_env: TEST_API_KEY
  prompt_name: codebase-agent
  prompt_version: v1
prompt:
  source: local
  file: prompts.yaml
model:
  provider_id: test
  id: test-model
  name: Test Model
  context_window: 32000
  max_tokens: 1024
  input_per_million: 0
  output_per_million: 0
  cache_read_per_million: 0
runtime:
  database: ${join(root, "data", "platform.db")}
  max_turns: 8
  max_tool_calls: 20
  max_repeated_call: 3
  max_total_tokens: 50000
  max_cost_usd: 1
  max_duration_ms: 60000
  context:
    keep_recent_turns: 2
    audit_max_lines: 10
    audit_max_chars: 500
hitl:
  mode: ${options.hitlMode ?? "disabled"}
  gate: auto
  base_url: http://127.0.0.1:8790
  api_key_env: HITL_API_KEY
  approvers: [zxc]
  timeout_ms: 2000
  wait_timeout_ms: 3000
policy:
  role_permissions:
    engineer: [repo:read, repo:write, repo:execute, memory:read, memory:write, rag:read]
    viewer: [repo:read, rag:read]
  agent_tool_allowlist:
    codebase-agent: [repo.*, memory.*, rag.query]
sandbox:
  root: ${workdir}
  deny_read: [".env*", "**/.env*", ".git/**"]
  deny_write: [".env*", "**/.env*", ".git/**", "node_modules/**", "dist/**"]
  max_read_chars: 2000
  max_output_chars: 500
  max_capture_bytes: 4000
  command_timeout_ms: 5000
  kill_grace_ms: 300
  secret_env_pattern: "^(DEEPSEEK|GATEWAY|HITL)_.+|.+_API_KEY$"
memory:
  enabled: true
  bundle: ${options.memoryBundle ?? join(root, "memory", "okf")}
  recall_limit: 8
  recall_chars: 1200
  require_confirmation: true
${options.rag === null ? "" : `rag:
  enabled: ${options.rag?.enabled ?? true}
  dir: ${options.rag?.dir ?? ragDir}
  python: ${options.rag?.python ?? process.execPath}
  subprocess_timeout_ms: ${options.rag?.subprocessTimeoutMs ?? 5000}
  top_k: ${options.rag?.topK ?? 5}
`}
tools:
  test_command: ${options.testCommand ?? "node --test tests/smoke.test.mjs"}
tasks:
  file: tasks.yaml
${options.budgetPatch ?? ""}
`,
    "utf8",
  );
  writeFileSync(
    join(configDir, "prompts.yaml"),
    `
prompts:
  codebase-agent:
    active_version: v1
    versions:
      v1:
        required_variables: [tenant_id, user_id, agent_name, task_name, task_brief, deliverable]
        template: |
          {{agent_name}} @ {{tenant_id}} / {{user_id}}
          任务：{{task_name}}；简报：{{task_brief}}；交付物：{{deliverable}}
`,
    "utf8",
  );
  const gate = options.gate ?? "auto";
  writeFileSync(
    join(configDir, "tasks.yaml"),
    `
tasks:
  test-task:
    display_name: 测试任务
    match: [测试]
    workspace: ${workdir}
    brief: 单测用任务
    deliverable:
      type: ${options.deliverable?.type ?? "file"}
      path: ${options.deliverable?.path ?? "artifacts/report.md"}
      test_command: ${options.deliverable?.test_command ?? options.testCommand ?? "node --test tests/smoke.test.mjs"}
    test_command: ${options.testCommand ?? "node --test tests/smoke.test.mjs"}
    budget:
      max_turns: 8
      max_tool_calls: 20
    deny_write_extra: ${JSON.stringify(options.denyWriteExtra ?? [])}
    allow_write_extra: ${JSON.stringify(options.allowWriteExtra ?? [])}
    approval:
      gate: ${JSON.stringify(gate)}
      via: hitl
      approvers: [zxc]
    ${options.script ? `script: ${join(configDir, "scripts", options.script)}` : ""}
`,
    "utf8",
  );
  const platform = buildPlatform({ configPath: join(configDir, "platform.yaml") });
  const task = platform.tasks[0];
  return {
    platform,
    configDir,
    workdir,
    ragDir,
    task,
    contextFor(extra = {}) {
      return executionContext({
        traceId: extra.traceId ?? randomUUID(),
        requestId: randomUUID(),
        userId: extra.userId ?? "tester",
        tenantId: extra.tenantId ?? "tenant_test",
        roles: extra.roles ?? ["engineer"],
        task: extra.task ?? task,
      });
    },
    cleanup() {
      platform.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function asTask(info: TaskRuntimeInfo): TaskConfig {
  return { ...info, match: [], script: undefined };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
