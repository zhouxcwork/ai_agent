import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { MemoryStore } from "../../src/memory.js";
import { renderSystemPrompt } from "../../src/pi/prompt-client.js";
import { runCodebaseAgent } from "../../src/pi/agent-runner.js";
import { setupEnv, type TestEnv } from "./test-support.js";

const REMEMBER_ARGS = {
  id: "concepts/login-flow",
  type: "Code Concept",
  title: "登录调用链",
  description: "从路由到内存假库的登录主链",
  tags: ["auth"],
  body: "# 调用链\n路由 → Service → 仓储（内存假库）。",
};

async function call(env: TestEnv, model: string, args: Record<string, unknown>, autoApprove = true) {
  return env.platform.runtime.invoke({
    context: env.contextFor(),
    toolCallId: `m-${Math.random().toString(36).slice(2, 8)}`,
    modelName: model,
    args,
    autoApprove,
  });
}

function utcDate(daysAgo = 0): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

describe("长期记忆（OKF v0.2 bundle，跨 Run 持久）", () => {
  it("remember 落盘为合法 OKF 概念：frontmatter type 非空、generated 由 actor 补全", async () => {
    const env = setupEnv();
    try {
      const result = await call(env, "memory__remember", REMEMBER_ARGS);
      expect(result.ok).toBe(true);
      expect((result.content as { created: boolean }).created).toBe(true);

      const root = env.platform.config.memory.bundle;
      const raw = readFileSync(join(root, "concepts/login-flow.md"), "utf8");
      expect(raw.startsWith("---\n")).toBe(true);
      expect(raw).toContain('type: "Code Concept"');
      expect(raw).toContain('title: "登录调用链"');
      expect(raw).toContain('tags: ["auth"]');
      expect(raw).toContain('by: "codebase-agent-v2/1.0.0"');
      expect(raw).toMatch(/at: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/);
      expect(raw).toContain("# 调用链");
      expect(new MemoryStore(root).validate().ok).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("index.md 与 log.md 同步：分组链接、okf_version、当日 UTC 组、二次写变 Update、日期新在前", async () => {
    const env = setupEnv();
    try {
      const root = env.platform.config.memory.bundle;
      await call(env, "memory__remember", REMEMBER_ARGS);

      const index = readFileSync(join(root, "index.md"), "utf8");
      expect(index.startsWith('---\nokf_version: "0.2"\n---')).toBe(true);
      expect(index).toContain("## concepts");
      expect(index).toContain("[登录调用链](/concepts/login-flow.md)");
      expect(index).toContain(" - 从路由到内存假库的登录主链");

      const log = readFileSync(join(root, "log.md"), "utf8");
      expect(log.startsWith("# ")).toBe(true);
      expect(log).not.toContain("---");
      expect(log).toContain(`## ${utcDate()}`);
      expect(log).toContain("**Create**: concepts/login-flow");

      // 预置昨日组后再写：今日组仍在前（新在前）
      writeFileSync(
        join(root, "log.md"),
        `# 记忆更新日志\n\n## ${utcDate(1)}\n\n* **Create**: old/one —— 旧概念（by codebase-agent-v2/1.0.0）\n`,
        "utf8",
      );
      const updated = await call(env, "memory__remember", { ...REMEMBER_ARGS, body: "# 更新后的调用链" });
      expect((updated.content as { created: boolean }).created).toBe(false);
      const log2 = readFileSync(join(root, "log.md"), "utf8");
      expect(log2.indexOf(`## ${utcDate()}`)).toBeLessThan(log2.indexOf(`## ${utcDate(1)}`));
      expect(log2).toContain("**Update**: concepts/login-flow");

      // 不同顶层目录的第二概念 → index 出现第二组
      await call(env, "memory__remember", {
        id: "decisions/in-mem-repo",
        type: "Decision",
        title: "采用内存假库",
        body: "教学样例不做持久化。",
      });
      const index2 = readFileSync(join(root, "index.md"), "utf8");
      expect(index2).toContain("## decisions");
      expect(new MemoryStore(root).validate().ok).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("recall：按 query 检索与按 id 取全文；未命中返回空、不存在报错", async () => {
    const env = setupEnv();
    try {
      await call(env, "memory__remember", REMEMBER_ARGS);

      const search = await call(env, "memory__recall", { query: "登录" });
      expect(search.ok).toBe(true);
      const hits = (search.content as { concepts: { id: string }[] }).concepts;
      expect(hits.map((concept) => concept.id)).toContain("concepts/login-flow");

      const read = await call(env, "memory__recall", { id: "concepts/login-flow" });
      const payload = read.content as { mode: string; body: string; type: string };
      expect(payload.mode).toBe("read");
      expect(payload.body).toContain("# 调用链");
      expect(payload.type).toBe("Code Concept");

      const miss = await call(env, "memory__recall", { query: "完全不存在也没有语义关联的词" });
      expect((miss.content as { concepts: unknown[] }).concepts).toHaveLength(0);

      const missing = await call(env, "memory__recall", { id: "concepts/nope" });
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe("MEMORY_CONCEPT_NOT_FOUND");

      const both = await call(env, "memory__recall", { id: "concepts/login-flow", query: "登录" });
      expect(both.ok).toBe(false);
      expect(both.code).toBe("INVALID_ARGUMENT");
    } finally {
      env.cleanup();
    }
  });

  it("路径与字段边界：.. 穿越 / 保留名 index / 空白 type 被拒（契约层 + MemoryStore 兜底）", async () => {
    const env = setupEnv();
    try {
      const traversal = await call(env, "memory__remember", { ...REMEMBER_ARGS, id: "../escape" });
      expect(traversal.ok).toBe(false);
      expect(traversal.code).toBe("INVALID_ARGUMENT");

      const absolute = await call(env, "memory__remember", { ...REMEMBER_ARGS, id: "/etc/passwd" });
      expect(absolute.ok).toBe(false);
      expect(absolute.code).toBe("INVALID_ARGUMENT");

      const reserved = await call(env, "memory__remember", { ...REMEMBER_ARGS, id: "concepts/index" });
      expect(reserved.ok).toBe(false);
      expect(reserved.code).toBe("INVALID_ARGUMENT");

      const blankType = await call(env, "memory__remember", { ...REMEMBER_ARGS, type: "  " });
      expect(blankType.ok).toBe(false);
      expect(blankType.code).toBe("INVALID_ARGUMENT");

      const store = new MemoryStore(env.platform.config.memory.bundle);
      expect(() => store.remember({ id: "a/../b", type: "T", body: "x" })).toThrowError(/非法路径段/);
      expect(() => store.remember({ id: "ok/one", type: " ", body: "x" })).toThrowError(/type/);
      expect(existsSync(join(env.platform.config.memory.bundle, "ok/one.md"))).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it("系统提示词自动回读：写入后注入摘要（标题＋ID＋描述），空 bundle 不注入但记账 0/0", async () => {
    const env = setupEnv();
    try {
      const empty = await renderSystemPrompt(env.platform.config, env.contextFor());
      expect(empty.memory).toEqual({ concepts: 0, chars: 0 });
      expect(empty.prompt).not.toContain("长期记忆（自动回读）");
      expect(empty.contentHash).toMatch(/^[0-9a-f]{64}$/);

      await call(env, "memory__remember", REMEMBER_ARGS);
      const injected = await renderSystemPrompt(env.platform.config, env.contextFor());
      expect(injected.prompt).toContain("## 长期记忆（自动回读）");
      expect(injected.prompt).toContain("[concepts/login-flow] 登录调用链");
      expect(injected.prompt).toContain("memory.recall");
      expect(injected.memory?.concepts).toBe(1);
      expect(injected.memory?.chars).toBeGreaterThan(0);
      expect(injected.contentHash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      env.cleanup();
    }
  });

  it("跨会话回读：同一 bundle，新 platform 实例（＝新 Run）取回上一会话写入的概念", async () => {
    const shared = mkdtempSync(join(tmpdir(), "kg-mem-shared-"));
    try {
      const env1 = setupEnv({ memoryBundle: join(shared, "okf") });
      try {
        const written = await call(env1, "memory__remember", REMEMBER_ARGS);
        expect(written.ok).toBe(true);
      } finally {
        env1.cleanup();
      }

      const env2 = setupEnv({ memoryBundle: join(shared, "okf") });
      try {
        const search = await call(env2, "memory__recall", { query: "登录" });
        const hits = (search.content as { concepts: { id: string }[] }).concepts;
        expect(hits.map((concept) => concept.id)).toContain("concepts/login-flow");
        expect(new MemoryStore(join(shared, "okf")).validate().ok).toBe(true);
      } finally {
        env2.cleanup();
      }
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  it("治理闭环：写风险停在审批（bundle 无落盘），decide + execute 后落盘且审批 consumed", async () => {
    const env = setupEnv();
    try {
      const pending = await call(env, "memory__remember", REMEMBER_ARGS, false);
      expect(pending.ok).toBe(false);
      expect(pending.action).toBe("confirm");
      expect(pending.approvalId).toBeDefined();
      const root = env.platform.config.memory.bundle;
      expect(existsSync(join(root, "concepts/login-flow.md"))).toBe(false);

      env.platform.store.decideApproval(pending.approvalId!, "approve", "zxc");
      const executed = await env.platform.runtime.executeApproval(pending.approvalId!);
      expect(executed.ok).toBe(true);
      expect(existsSync(join(root, "concepts/login-flow.md"))).toBe(true);
      expect(readFileSync(join(root, "log.md"), "utf8")).toContain("**Create**: concepts/login-flow");
      const approval = env.platform.store.listApprovals().find((row) => row.id === pending.approvalId);
      expect(approval?.status).toBe("consumed");
    } finally {
      env.cleanup();
    }
  });

  it("memory.recalled 记账：模型 Run 开跑即落事件，payload 说清概念数与字符数", async () => {
    const env = setupEnv();
    try {
      await call(env, "memory__remember", REMEMBER_ARGS);
      const faux = createFauxCore({ models: [{ id: "faux-1" }] });
      faux.setResponses([fauxAssistantMessage("done")]);
      const result = await runCodebaseAgent(env.platform, {
        prompt: "跑一趟验证记账",
        decider: "real",
        roles: ["engineer"],
        modelOverride: { model: faux.getModel(), streamSimple: faux.streamSimple },
      });
      const recalled = env.platform.store
        .getTrace(result.trace_id)
        .find((row) => row.event_type === "memory.recalled");
      expect(recalled).toBeDefined();
      const payload = JSON.parse(String(recalled?.payload_json ?? "{}")) as { concepts: number; chars: number };
      expect(payload.concepts).toBe(1);
      expect(payload.chars).toBeGreaterThan(0);
    } finally {
      env.cleanup();
    }
  });
});
