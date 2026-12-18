import { Type } from "typebox";
import type { MemoryConfig } from "../config.js";
import { ToolRuntimeError, type ManagedTool } from "../domain.js";
import { MemoryStore } from "../memory.js";
import { optionalString, requiredString } from "./args.js";

/** 两件长期记忆工具装配：recall（读）+ remember（写）。路径边界由 MemoryStore 自约束（bundle 在沙箱外，不经 fs 沙箱）。 */
export function createMemoryTools(memory: MemoryConfig): ManagedTool[] {
  if (!memory.enabled) return [];
  const store = new MemoryStore(memory.bundle);

  const recall: ManagedTool = {
    metadata: {
      internalName: "memory.recall",
      version: "1.0.0",
      description:
        "回读长期记忆（OKF 概念库，跨 Run 持久）。输入：id 精确取单个概念全文，或 query 关键词检索（命中标题/描述/标签/ID/正文），两者互斥；都不提供则列出全部概念摘要。输出：概念列表（每条含概念 ID、标题、一句描述）或单个概念的 frontmatter 字段与正文。",
      parameters: Type.Object(
        {
          query: Type.Optional(
            Type.String({ minLength: 1, maxLength: 256, description: "检索关键词（对标题/描述/标签/ID/正文做不区分大小写的匹配，可多词空格分隔）" }),
          ),
          id: Type.Optional(
            Type.String({ minLength: 1, maxLength: 256, description: "概念 ID（bundle 内相对路径去 .md，如 concepts/login-flow），返回该概念全文" }),
          ),
        },
        { additionalProperties: false },
      ),
      risk: "read",
      permissions: ["memory:read"],
      requiresConfirmation: false,
      timeoutMs: 10_000,
      maxRetries: 1,
      idempotent: true,
    },
    async handler({ args }) {
      const id = optionalString(args, "id");
      const query = optionalString(args, "query");
      if (id) {
        const concept = store.read(id);
        if (!concept) throw new ToolRuntimeError("MEMORY_CONCEPT_NOT_FOUND", `概念不存在：${id}`);
        return {
          mode: "read",
          id: concept.id,
          type: concept.type,
          title: concept.title,
          description: concept.description,
          tags: concept.tags,
          resource: concept.resource ?? null,
          status: concept.status ?? null,
          generated_at: concept.generatedAt ?? null,
          body: concept.body,
        };
      }
      if (query) {
        const concepts = store.search(query);
        return { mode: "search", query, concepts, total: concepts.length };
      }
      const concepts = store.list();
      return { mode: "list", concepts, total: concepts.length };
    },
  };

  const remember: ManagedTool = {
    metadata: {
      internalName: "memory.remember",
      version: "1.0.0",
      description:
        "写入或更新一个长期记忆概念（OKF v0.2 文档，落盘记忆 bundle 并同步维护 index.md 与 log.md；bundle 在沙箱外，路径由本工具自约束）。输入：概念 ID、type（OKF 必填非空）与标题/描述/标签/正文等字段；输出：落盘相对路径与创建/更新结果。只写实际读到的代码事实；与当前代码冲突时以代码为准并更新记忆。",
      parameters: Type.Object(
        {
          id: Type.String({
            minLength: 1,
            maxLength: 256,
            description: "概念 ID：bundle 内相对路径（禁止绝对路径、.. 穿越与保留名 index/log）",
          }),
          type: Type.String({ minLength: 1, maxLength: 64, description: "概念类型（OKF 必填非空，如 Code Concept / Decision / Pitfall）" }),
          title: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "概念标题" })),
          description: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "一句话描述（index 与回读摘要使用）" })),
          tags: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 32 }), { minItems: 1, maxItems: 12, description: "标签列表" }),
          ),
          resource: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "关联资源（文件路径或 URI，可选）" })),
          status: Type.Optional(
            Type.Union([Type.Literal("draft"), Type.Literal("stable"), Type.Literal("deprecated")], {
              description: "生命周期状态（OKF：draft/stable/deprecated，可选）",
            }),
          ),
          body: Type.String({ minLength: 1, maxLength: 100_000, description: "概念正文（Markdown，写清结论依据与出处文件）" }),
        },
        { additionalProperties: false },
      ),
      risk: "write",
      permissions: ["memory:write"],
      requiresConfirmation: memory.requireConfirmation,
      timeoutMs: 10_000,
      maxRetries: 0,
      idempotent: true,
      executionMode: "sequential",
    },
    async handler({ args }) {
      const result = store.remember({
        id: requiredString(args, "id"),
        type: requiredString(args, "type"),
        title: optionalString(args, "title"),
        description: optionalString(args, "description"),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        resource: optionalString(args, "resource"),
        status: optionalString(args, "status"),
        body: requiredString(args, "body"),
      });
      return { ...result, index_updated: true, log_updated: true };
    },
  };

  return [recall, remember];
}
