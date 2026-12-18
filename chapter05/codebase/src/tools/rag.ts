import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { RagConfig } from "../config.js";
import { ToolRuntimeError, type ManagedTool } from "../domain.js";
import type { Sandbox } from "../sandbox.js";
import { optionalInteger, optionalString, requiredString } from "./args.js";
import { clipHeadTail, clipText } from "./clip.js";

/** 后端 --json 契约（字段全宽松，逐项运行时收口，不做强类型断言）。 */
interface RagBackendCitation {
  index?: unknown;
  file?: unknown;
  heading?: unknown;
  score?: unknown;
  snippet?: unknown;
}

interface RagBackendPayload {
  question?: unknown;
  mode?: unknown;
  top_k?: unknown;
  answer?: unknown;
  llm_error?: unknown;
  citations?: unknown;
  error?: unknown;
}

/** 一件 RAG 检索工具装配：rag.query（只读）。无条件注册——enabled=false 或段缺省时调用返回 RAG_DISABLED，契约与权限始终对齐。 */
export function createRagTools(sandbox: Sandbox, rag: RagConfig): ManagedTool[] {
  const ragQuery: ManagedTool = {
    metadata: {
      internalName: "rag.query",
      version: "1.0.0",
      description:
        "查询外部 RAG 知识库（千问向量 + BM25 混合检索），返回「答案 + 带编号的来源追溯」。输入：question 必填（非空自然语言问题，纯空白会被拒绝）；mode 检索方式（hybrid/vector/bm25，默认 hybrid）；top_k 引用条数（整数 1-20，缺省取配置）；doc_type 按语料类型过滤（doc/code/web/table/pdf，缺省不过滤）；no_llm 只检索不生成（默认 false）。输出：answer（可空）与 citations[]（每条含 index/file/heading/score/snippet），编号与答案里的 [n] 一一对应；no_llm 或 LLM 失败时答案为空并附 answer_note 说明，引用追溯照常完整返回。",
      parameters: Type.Object(
        {
          question: Type.String({
            minLength: 1,
            maxLength: 2000,
            description: "自然语言问题（必填非空；仅空白会在契约规则层被拒绝）",
          }),
          mode: Type.Optional(
            Type.Union([Type.Literal("hybrid"), Type.Literal("vector"), Type.Literal("bm25")], {
              description: "检索方式：hybrid=向量+BM25 各路召回 RRF 融合（默认）/ vector=仅向量 / bm25=仅关键词",
            }),
          ),
          top_k: Type.Optional(
            Type.Integer({ minimum: 1, maximum: 20, description: "返回引用条数（整数 1-20；缺省取配置 rag.top_k）" }),
          ),
          doc_type: Type.Optional(
            Type.Union(
              [Type.Literal("doc"), Type.Literal("code"), Type.Literal("web"), Type.Literal("table"), Type.Literal("pdf")],
              { description: "按语料类型过滤（与加载器 EXT_TO_TYPE 值域一致）；缺省不过滤" },
            ),
          ),
          no_llm: Type.Optional(
            Type.Boolean({ description: "true=只检索、不调 LLM 生成（answer 为 null，citations 照常完整返回）；默认 false" }),
          ),
        },
        { additionalProperties: false },
      ),
      risk: "read",
      permissions: ["rag:read"],
      requiresConfirmation: false,
      // 严格大于子进程超时（rag.subprocessTimeoutMs），给进程留出收尾余量。
      timeoutMs: rag.subprocessTimeoutMs + 15_000,
      maxRetries: 0,
      idempotent: true,
      executionMode: "sequential",
    },
    async handler({ args, signal }) {
      if (!rag.enabled) {
        throw new ToolRuntimeError(
          "RAG_DISABLED",
          "RAG 查询未启用：config 的 rag.enabled=false 或缺省 rag 段（工具保持注册，契约与权限不变）",
        );
      }
      const scriptPath = join(rag.dir, "query.py");
      if (!existsSync(scriptPath)) {
        throw new ToolRuntimeError(
          "RAG_SCRIPT_NOT_FOUND",
          `RAG 目录下未找到 query.py：${scriptPath}（检查 rag.dir 配置与 ingest 入库）`,
        );
      }
      const question = requiredString(args, "question");
      const mode = optionalString(args, "mode") ?? "hybrid";
      const topK = optionalInteger(args, "top_k") ?? Math.min(Math.max(rag.topK, 1), 20);
      const docType = optionalString(args, "doc_type");
      const noLlm = args.no_llm === true;

      // argv 直传（无 shell）；脚本用绝对路径，与 cwd 无关（RAG 目录在沙箱外）。
      const argv = [rag.python, scriptPath, "--json", "-q", question, "--mode", mode, "--top-k", String(topK)];
      if (docType) argv.push("--doc-type", docType);
      if (noLlm) argv.push("--no-llm");

      const result = await sandbox.runCommand(argv, { cwd: rag.dir, timeoutMs: rag.subprocessTimeoutMs, signal });
      if (result.timedOut) {
        throw new ToolRuntimeError(
          "RAG_TIMEOUT",
          `RAG 查询子进程超时（${rag.subprocessTimeoutMs}ms）：${rag.python} ${scriptPath}`,
        );
      }
      if (result.spawnFailed) {
        throw new ToolRuntimeError(
          "RAG_SPAWN_FAILED",
          `无法启动 RAG 子进程（python=${rag.python}）：${clipHeadTail(result.stderr, 300).content}`,
        );
      }

      // 必须尝试解析 stdout：后端 storage 缺失时 exit=1 仍输出合法 JSON，而 QWEN 环境缺失时 exit=1 只有 stderr——不能只看退出码。
      let parsed: RagBackendPayload;
      try {
        const raw: unknown = JSON.parse(result.stdout.trim());
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
        parsed = raw as RagBackendPayload;
      } catch {
        const truncatedNote = result.stdoutTruncated ? "（stdout 已被限流截断）" : "";
        throw new ToolRuntimeError(
          "RAG_BACKEND_ERROR",
          `RAG 后端输出不是合法 JSON（exit=${result.exitCode}）${truncatedNote}：stdout「${clipHeadTail(result.stdout, 300).content}」stderr「${clipHeadTail(result.stderr, 300).content}」`,
        );
      }
      if (typeof parsed.error === "string" && parsed.error.length > 0) {
        throw new ToolRuntimeError("RAG_BACKEND_ERROR", `RAG 后端返回错误（exit=${result.exitCode}）：${parsed.error}`);
      }
      if (!Array.isArray(parsed.citations)) {
        throw new ToolRuntimeError(
          "RAG_BACKEND_ERROR",
          `RAG 后端输出结构不合法：citations 缺失或不是数组（exit=${result.exitCode}）`,
        );
      }

      // citations 防御式归一：编号对齐是可追溯性硬要求，index 非法时按位置兜底（与后端 enumerate(hits, 1) 一致）。
      const citations = (parsed.citations as RagBackendCitation[]).map((citation, position) => ({
        index:
          typeof citation.index === "number" && Number.isInteger(citation.index) && citation.index >= 1
            ? citation.index
            : position + 1,
        file: typeof citation.file === "string" ? citation.file : "?",
        heading: typeof citation.heading === "string" && citation.heading ? citation.heading : "(正文)",
        score: typeof citation.score === "number" && Number.isFinite(citation.score) ? citation.score : null,
        snippet: (typeof citation.snippet === "string" ? citation.snippet : "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 240),
      }));

      // answer 缺失时工具层补说明（后端 --no-llm 没有任何说明字段，llm_error 只在 LLM 失败时有值）。
      const answerRaw = typeof parsed.answer === "string" ? parsed.answer : null;
      const llmError = typeof parsed.llm_error === "string" ? parsed.llm_error : null;
      let answerNote: string | null = null;
      if (noLlm) {
        answerNote = "本次调用 no_llm=true：只检索、未调用 LLM 生成，答案恒为空；citations 为完整召回结果，编号即检索命中顺序。";
      } else if (answerRaw === null && llmError) {
        answerNote = `LLM 生成答案失败（答案缺失，引用追溯不受影响）：${llmError}`;
      } else if (answerRaw === null) {
        answerNote = "后端未返回答案且未给出 llm_error 原因（引用追溯照常返回）。";
      }
      const clipped = answerRaw === null ? null : clipText(answerRaw, sandbox.outputLimitChars());

      return {
        question: typeof parsed.question === "string" ? parsed.question : question,
        mode: typeof parsed.mode === "string" ? parsed.mode : mode,
        top_k: typeof parsed.top_k === "number" ? parsed.top_k : topK,
        answer: clipped === null ? null : clipped.content,
        answer_truncated: clipped === null ? false : clipped.truncated,
        answer_note: answerNote,
        llm_error: llmError,
        citations,
        citation_count: citations.length,
      };
    },
  };

  return [ragQuery];
}
