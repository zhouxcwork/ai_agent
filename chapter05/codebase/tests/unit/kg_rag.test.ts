import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyContractRules } from "../../src/contract.js";
import { setupEnv, type TestEnv } from "./test-support.js";

/**
 * 假 RAG 后端：写在临时 ragDir 的 query.py（node 执行，与后端 --json 协议同构）。
 * 按 question 关键词分流：默认（合法答案+引用）/ 无LLM / LLM失败 / 报错（error 字段，exit 1）/
 * 垃圾（非 JSON）/ 崩溃（仅 stderr，exit 1）/ 睡眠（挂起测超时）。
 */
function writeFixture(env: TestEnv): void {
  writeFileSync(
    join(env.ragDir, "query.py"),
    `
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const q = arg("-q") ?? "";
const mode = arg("--mode") ?? "hybrid";
const topK = Number(arg("--top-k") ?? 5);
const noLlm = args.includes("--no-llm");
// 不用 process.exit()：管道输出下立即退出可能丢 stdout/stderr，用 exitCode 自然退出。
const emit = (obj, code) => { console.log(JSON.stringify(obj)); process.exitCode = code ?? 0; };
const c1 = { index: 1, file: "docs/session-rules.md", heading: "会话有效期", score: 0.0328, snippet: "会话自登录起 30 分钟内有效，超时后需重新认证。" };
const c2 = { index: 2, file: "app/config.py", heading: "(正文)", score: 0.021, snippet: "   会话\\n\\n超时\\t\\t30 分钟   " + "x".repeat(300) };
const c3 = { index: 3, file: "history/decision.md", heading: "登录方案", score: 0.015, snippet: "会话与登录的历史决策记录。" };
if (q.includes("垃圾")) { console.log("Traceback 内部细节：这不是 JSON 输出……"); process.exitCode = 0; return; }
if (q.includes("报错")) { emit({ question: q, mode, top_k: topK, answer: null, llm_error: null, citations: [], error: "存储目录不存在或未入库：/tmp/fixture/storage；请先运行 ingest.py" }, 1); return; }
if (q.includes("崩溃")) { console.error("Traceback (most recent call last):\\nKeyError: 'QWEN_EMBEDDING_MODEL'"); process.exitCode = 1; return; }
if (q.includes("睡眠")) { setTimeout(() => console.log("late"), 60000); return; }
if (q.includes("LLM失败")) { emit({ question: q, mode, top_k: topK, answer: null, llm_error: "ConnectionError('qwen api timeout')", citations: [c1, c2] }, 0); return; }
if (noLlm || q.includes("无LLM")) { emit({ question: q, mode, top_k: topK, answer: null, llm_error: null, citations: [c1, c2, c3] }, 0); return; }
emit({ question: q, mode, top_k: topK, answer: "会话有效期为 30 分钟 [1]，超时后需重新登录 [2]。", llm_error: null, citations: [c1, c2] }, 0);
`,
    "utf8",
  );
}

interface RagCitation {
  index: number;
  file: string;
  heading: string;
  score: number | null;
  snippet: string;
}

interface RagPayload {
  question: string;
  mode: string;
  top_k: number;
  answer: string | null;
  answer_truncated: boolean;
  answer_note: string | null;
  llm_error: string | null;
  citations: RagCitation[];
  citation_count: number;
}

async function call(env: TestEnv, args: Record<string, unknown>, roles: string[] = ["engineer"]) {
  return env.platform.runtime.invoke({
    context: env.contextFor({ roles }),
    toolCallId: `r-${Math.random().toString(36).slice(2, 8)}`,
    modelName: "rag__query",
    args,
  });
}

describe("RAG 检索工具（rag.query，外部后端透传）", () => {
  it("透传与编号对齐：mode/top_k 回显、answer 带 [n]、citations index 逐条对应、snippet 压缩截断", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      const result = await call(env, { question: "会话的有效期是多少分钟？", mode: "bm25", top_k: 2 });
      expect(result.ok).toBe(true);
      const payload = result.content as RagPayload;
      expect(payload.mode).toBe("bm25");
      expect(payload.top_k).toBe(2);
      expect(payload.answer).toContain("[1]");
      expect(payload.answer).toContain("[2]");
      expect(payload.citations.map((citation) => citation.index)).toEqual([1, 2]);
      expect(payload.citations[0].file).toBe("docs/session-rules.md");
      expect(payload.citations[1].snippet.length).toBeLessThanOrEqual(240);
      expect(payload.citations[1].snippet).not.toContain("\n");
      expect(payload.answer_note).toBeNull();
      expect(payload.citation_count).toBe(2);
    } finally {
      env.cleanup();
    }
  });

  it("no_llm：answer 为空但 citations 照常完整返回，并说明答案为何缺失", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      const result = await call(env, { question: "无LLM 场景的问题", no_llm: true });
      expect(result.ok).toBe(true);
      const payload = result.content as RagPayload;
      expect(payload.answer).toBeNull();
      expect(payload.citation_count).toBe(3);
      expect(payload.answer_note).toContain("只检索");
    } finally {
      env.cleanup();
    }
  });

  it("LLM 失败：answer 为空、llm_error 透传、引用追溯不受影响", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      const result = await call(env, { question: "LLM失败 场景的问题" });
      expect(result.ok).toBe(true);
      const payload = result.content as RagPayload;
      expect(payload.answer).toBeNull();
      expect(payload.llm_error).toContain("ConnectionError");
      expect(payload.citation_count).toBe(2);
      expect(payload.answer_note).toContain("ConnectionError");
    } finally {
      env.cleanup();
    }
  });

  it("后端带 error 字段（exit 1，如 storage 缺失）→ RAG_BACKEND_ERROR，不假装成功", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      const result = await call(env, { question: "报错 场景的问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_BACKEND_ERROR");
      expect(String(result.content)).toContain("存储目录");
    } finally {
      env.cleanup();
    }
  });

  it("后端输出非 JSON → RAG_BACKEND_ERROR，附 stdout/stderr 末尾诊断", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      const result = await call(env, { question: "垃圾 场景的问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_BACKEND_ERROR");
      expect(String(result.content)).toContain("不是合法 JSON");
      expect(String(result.content)).toContain("Traceback 内部细节");
    } finally {
      env.cleanup();
    }
  });

  it("仅 stderr traceback 无 stdout（exit 1）→ RAG_BACKEND_ERROR（证明 try-parse 而非只看退出码）", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      const result = await call(env, { question: "崩溃 场景的问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_BACKEND_ERROR");
      expect(String(result.content)).toContain("QWEN_EMBEDDING_MODEL");
    } finally {
      env.cleanup();
    }
  });

  it("rag 目录缺 query.py → RAG_SCRIPT_NOT_FOUND", async () => {
    const env = setupEnv();
    try {
      const result = await call(env, { question: "正常问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_SCRIPT_NOT_FOUND");
    } finally {
      env.cleanup();
    }
  });

  it("enabled=false → 工具仍注册（十三件），调用返回 RAG_DISABLED", async () => {
    const env = setupEnv({ rag: { enabled: false } });
    try {
      expect(env.platform.registry.list()).toHaveLength(13);
      expect(env.platform.registry.get("rag.query").metadata.internalName).toBe("rag.query");
      const result = await call(env, { question: "正常问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_DISABLED");
    } finally {
      env.cleanup();
    }
  });

  it("rag 段整体缺省 → 同样注册 + RAG_DISABLED（缺省安全）", async () => {
    const env = setupEnv({ rag: null });
    try {
      const result = await call(env, { question: "正常问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_DISABLED");
      expect(env.platform.config.rag.enabled).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  it("契约规则：纯空白 question 在发起检索之前被拒（INVALID_ARGUMENT）", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      expect(applyContractRules("rag.query", { question: "   " }).join()).toContain("不能为纯空白");
      const result = await call(env, { question: "   " });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("INVALID_ARGUMENT");
    } finally {
      env.cleanup();
    }
  });

  it("schema 越界拒绝：top_k>20 / 非法 mode / 未知字段", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      expect((await call(env, { question: "正常问题", top_k: 21 })).code).toBe("INVALID_ARGUMENT");
      expect((await call(env, { question: "正常问题", mode: "dense" })).code).toBe("INVALID_ARGUMENT");
      expect((await call(env, { question: "正常问题", foo: 1 })).code).toBe("INVALID_ARGUMENT");
    } finally {
      env.cleanup();
    }
  });

  it("viewer 只读角色：rag.query 白名单可见且 rag:read 可调；写工具被 RBAC 拒（可见≠有权限）", async () => {
    const env = setupEnv();
    try {
      writeFixture(env);
      // 白名单是 Agent 级（viewer 也"看得见"写工具），角色的只读边界发生在 RBAC 权限层。
      const visible = env.platform.registry
        .snapshot(env.contextFor({ roles: ["viewer"] }), env.platform.policy)
        .map((tool) => tool.metadata.internalName);
      expect(visible).toContain("rag.query");
      const result = await call(env, { question: "正常问题" }, ["viewer"]);
      expect(result.ok).toBe(true);
      expect((result.content as RagPayload).citation_count).toBe(2);
      const denied = await env.platform.runtime.invoke({
        context: env.contextFor({ roles: ["viewer"] }),
        toolCallId: "r-viewer-write",
        modelName: "repo__write_file",
        args: { path: "x.txt", content: "x" },
        autoApprove: true,
      });
      expect(denied.ok).toBe(false);
      expect(denied.code).toBe("RBAC_DENIED");
    } finally {
      env.cleanup();
    }
  });

  it("子进程超时 → RAG_TIMEOUT；且工具 timeoutMs 严格大于子进程超时", async () => {
    const env = setupEnv({ rag: { subprocessTimeoutMs: 800 } });
    try {
      writeFixture(env);
      const tool = env.platform.registry.get("rag.query");
      expect(tool.metadata.timeoutMs).toBeGreaterThan(800);
      const startedAt = Date.now();
      const result = await call(env, { question: "睡眠 场景的问题" });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("RAG_TIMEOUT");
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      env.cleanup();
    }
  });
});
