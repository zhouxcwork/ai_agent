import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parse } from "yaml";
import { ToolRuntimeError } from "./domain.js";

/** 概念摘要：list/search/digest 使用的轻量视图（不读正文）。 */
export interface MemoryConceptSummary {
  /** 概念 ID = bundle 内相对路径去 .md（posix 风格，如 concepts/login-flow）。 */
  id: string;
  type: string;
  /** 缺省回退 id 末段。 */
  title: string;
  /** 缺省回退空串。 */
  description: string;
  tags: string[];
  /** frontmatter generated.at；缺失/解析失败为 undefined。 */
  generatedAt?: string;
}

/** 概念全文：read(id) 返回的完整视图。 */
export interface MemoryConcept extends MemoryConceptSummary {
  resource?: string;
  status?: string;
  body: string;
  /** 文件原文（含 frontmatter）。 */
  raw: string;
}

/** remember 输入：写入或更新一个 OKF 概念。 */
export interface RememberInput {
  id: string;
  /** OKF 唯一必填字段，非空。 */
  type: string;
  title?: string;
  description?: string;
  tags?: string[];
  resource?: string;
  status?: string;
  sources?: { resource: string; id?: string; title?: string }[];
  body: string;
}

export interface RememberResult {
  id: string;
  /** bundle 相对路径（带 .md）。 */
  path: string;
  created: boolean;
}

/** 开跑自动回读的摘要块。 */
export interface MemoryDigest {
  text: string;
  concepts: number;
  chars: number;
  truncated: boolean;
}

export interface MemoryValidationIssue {
  path: string;
  rule: string;
  message: string;
}

interface ParsedDocument {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
}

/** OKF v0.2 长期记忆 bundle：概念文档读写 + 根 index.md/log.md 维护。路径边界自约束（bundle 在沙箱外，不经 fs 沙箱）。 */
export class MemoryStore {
  constructor(
    private readonly bundleRoot: string,
    private readonly actor: string = "codebase-agent-v2/1.0.0",
  ) {}

  /** 全部概念摘要；bundle 不存在返回空（读操作绝不建文件）。排序：generated.at 降序（缺失最后），同刻按 id 升序。 */
  list(): MemoryConceptSummary[] {
    return this.listFull().map(({ body, raw, ...summary }) => summary);
  }

  /** 关键词检索：按空白切 token 不区分大小写，命中字段计分（title=4/tags=3/description=2/id=2/type=1/body=1），总分降序、平局 id 升序。 */
  search(query: string): MemoryConceptSummary[] {
    const tokens = query.toLowerCase().split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length === 0) return [];
    const scored: { summary: MemoryConceptSummary; score: number }[] = [];
    for (const concept of this.listFull()) {
      const fields: [string, number][] = [
        [concept.title.toLowerCase(), 4],
        [concept.tags.join(" ").toLowerCase(), 3],
        [concept.description.toLowerCase(), 2],
        [concept.id.toLowerCase(), 2],
        [concept.type.toLowerCase(), 1],
        [concept.body.toLowerCase(), 1],
      ];
      let score = 0;
      for (const token of tokens) {
        for (const [field, weight] of fields) {
          if (field.includes(token)) score += weight;
        }
      }
      if (score > 0) {
        const { body, raw, ...summary } = concept;
        scored.push({ summary, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.summary.id.localeCompare(b.summary.id));
    return scored.map((entry) => entry.summary);
  }

  /** 按 id 取概念全文；不存在返回 undefined，frontmatter 坏/type 空 → MEMORY_TYPE_REQUIRED（显式暴露坏文件）。 */
  read(id: string): MemoryConcept | undefined {
    const path = this.conceptPath(id);
    if (!existsSync(path)) return undefined;
    const raw = readFileSync(path, "utf8");
    const document = parseDocument(raw);
    const type = typeof document.data.type === "string" ? document.data.type : "";
    if (!document.hasFrontmatter || type.trim().length === 0) {
      throw new ToolRuntimeError("MEMORY_TYPE_REQUIRED", `概念文件 frontmatter 缺失或 type 为空：${this.normalizeId(id)}`);
    }
    return {
      id: this.normalizeId(id),
      type,
      title: readString(document.data.title) ?? lastSegment(this.normalizeId(id)),
      description: readString(document.data.description) ?? "",
      tags: readTags(document.data.tags),
      generatedAt: readGeneratedAt(document.data.generated),
      resource: readString(document.data.resource),
      status: readString(document.data.status),
      body: document.body,
      raw,
    };
  }

  /** 写入/更新概念，并同步维护根 index.md（全量重建）与 log.md（当日组增量，新在前）。 */
  remember(input: RememberInput): RememberResult {
    const id = this.normalizeId(input.id);
    const path = this.conceptPath(input.id);
    const type = input.type.trim();
    if (type.length === 0) {
      throw new ToolRuntimeError("MEMORY_TYPE_REQUIRED", "概念 type 必须是非空字符串（OKF 唯一必填字段）");
    }
    const at = new Date().toISOString();
    const created = !existsSync(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, serializeConcept(input, type, this.actor, at), "utf8");
    const all = this.listFull();
    this.rebuildIndex(all);
    const title = input.title ?? lastSegment(id);
    this.updateLog(created, id, title, input.description ?? "", at);
    return { id, path: `${id}.md`, created };
  }

  /** 开跑注入用摘要块：标题＋概念 ID＋一句描述，受 chars 预算约束（含头尾说明行）。 */
  digest(limit: number, chars: number): MemoryDigest {
    const items = this.list().slice(0, limit);
    if (items.length === 0) return { text: "", concepts: 0, chars: 0, truncated: false };
    const header = "## 长期记忆（自动回读）";
    const footer = "（全文按需取回：memory.recall 传 id；记忆与当前代码冲突时，以代码为准并更新记忆。）";
    const available = chars - header.length - footer.length - 4; // 两个空行
    const included: string[] = [];
    let used = 0;
    let truncated = false;
    for (const item of items) {
      const line = `- [${item.id}] ${item.title} — ${item.description || item.type}`;
      if (used + line.length + 1 > available) {
        truncated = true;
        break;
      }
      included.push(line);
      used += line.length + 1;
    }
    if (included.length === 0) return { text: "", concepts: 0, chars: 0, truncated: true };
    const text = `${header}\n\n${included.join("\n")}\n\n${footer}`;
    return { text, concepts: included.length, chars: text.length, truncated };
  }

  /** 本地镜像 pi-okf validate 的 hard 规则：概念 frontmatter/type、根 index/log 结构、日期新在前。 */
  validate(): { ok: boolean; errors: MemoryValidationIssue[] } {
    const errors: MemoryValidationIssue[] = [];
    if (!existsSync(this.bundleRoot)) return { ok: true, errors };
    for (const file of walkBundle(this.bundleRoot)) {
      const base = file.relative.split("/").pop() ?? "";
      if (base === "index.md" || base === "log.md") {
        if (file.relative.includes("/")) {
          errors.push({ path: file.relative, rule: "reserved-location", message: "保留名 index.md/log.md 只能出现在 bundle 根" });
        }
        continue;
      }
      const document = parseDocument(readFileSync(file.absolute, "utf8"));
      const type = typeof document.data.type === "string" ? document.data.type : "";
      if (!document.hasFrontmatter || type.trim().length === 0) {
        errors.push({ path: file.relative, rule: "type-required", message: "frontmatter 缺失或 type 为空（OKF 硬要求）" });
      }
    }
    const indexPath = join(this.bundleRoot, "index.md");
    if (existsSync(indexPath)) {
      const raw = readFileSync(indexPath, "utf8");
      const document = parseDocument(raw);
      const version = readString(document.data.okf_version);
      if (!document.hasFrontmatter || (version ?? "").length === 0) {
        errors.push({ path: "index.md", rule: "index-okf-version", message: "根 index.md 需带非空 okf_version frontmatter" });
      }
      if (!/^\s*[-*]\s+\[.+\]\((.+)\)/m.test(document.body)) {
        errors.push({ path: "index.md", rule: "index-links", message: "根 index.md 至少应有一条概念链接列表项" });
      }
    }
    const logPath = join(this.bundleRoot, "log.md");
    if (existsSync(logPath)) {
      const raw = readFileSync(logPath, "utf8");
      if (raw.startsWith("---")) {
        errors.push({ path: "log.md", rule: "log-no-frontmatter", message: "log.md 不允许 frontmatter" });
      }
      const lines = raw.split("\n");
      if (!lines.some((line) => line.startsWith("# "))) {
        errors.push({ path: "log.md", rule: "log-title", message: "log.md 需以 # 标题开头" });
      }
      const groupLines = lines
        .map((line, index) => ({ line, index }))
        .filter((entry) => /^## (\d{4}-\d{2}-\d{2})\s*$/.test(entry.line));
      for (const group of groupLines) {
        const date = /^## (\d{4}-\d{2}-\d{2})\s*$/.exec(group.line)?.[1] ?? "";
        if (Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
          errors.push({ path: "log.md", rule: "log-date-format", message: `日期组 ${date} 不是合法日期` });
        }
      }
      for (let i = 1; i < groupLines.length; i++) {
        const earlier = /^## (\d{4}-\d{2}-\d{2})/.exec(groupLines[i - 1].line)?.[1] ?? "";
        const later = /^## (\d{4}-\d{2}-\d{2})/.exec(groupLines[i].line)?.[1] ?? "";
        if (earlier <= later) {
          errors.push({ path: "log.md", rule: "log-date-order", message: `日期组需新在前：${earlier} 不早于 ${later}` });
        }
      }
      groupLines.forEach((group, i) => {
        const end = i + 1 < groupLines.length ? groupLines[i + 1].index : lines.length;
        const hasEntry = lines.slice(group.index + 1, end).some((line) => /^\s*[-*]\s+\S+/.test(line));
        if (!hasEntry) {
          errors.push({ path: "log.md", rule: "log-group-entry", message: `日期组 ${/^## (.+)\s*$/.exec(group.line)?.[1]} 至少需要一条列表项` });
        }
      });
    }
    return { ok: errors.length === 0, errors };
  }

  /** 概念 ID 归一：去首尾空白与尾部 .md，并做路径合法性校验（拒绝对路径/.. 穿越与保留名）。 */
  private normalizeId(id: string): string {
    const normalized = id.trim().replace(/\.md$/i, "");
    if (normalized.length === 0) {
      throw new ToolRuntimeError("MEMORY_PATH_INVALID", "概念 id 不能为空");
    }
    if (id.startsWith("/") || /^[A-Za-z]:/.test(id) || id.includes("\\")) {
      throw new ToolRuntimeError("MEMORY_PATH_INVALID", `概念 id 必须是 bundle 内相对路径（禁止绝对路径）：${id}`);
    }
    const segments = normalized.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new ToolRuntimeError("MEMORY_PATH_INVALID", `概念 id 含非法路径段（.. 或空段）：${id}`);
    }
    const base = (segments[segments.length - 1] ?? "").toLowerCase();
    if (base === "index" || base === "log") {
      throw new ToolRuntimeError("MEMORY_RESERVED_NAME", `概念 id 不能使用 OKF 保留名 index/log：${id}`);
    }
    return normalized;
  }

  private conceptPath(id: string): string {
    return `${join(this.bundleRoot, this.normalizeId(id))}.md`;
  }

  /** 全量读取（含正文）；bundle 不存在返回空。 */
  private listFull(): MemoryConcept[] {
    if (!existsSync(this.bundleRoot)) return [];
    const concepts: MemoryConcept[] = [];
    for (const file of walkBundle(this.bundleRoot)) {
      const base = file.relative.split("/").pop() ?? "";
      if (base === "index.md" || base === "log.md") continue;
      const id = file.relative.replace(/\.md$/i, "");
      const raw = readFileSync(file.absolute, "utf8");
      const document = parseDocument(raw);
      const type = typeof document.data.type === "string" ? document.data.type : "";
      concepts.push({
        id,
        type,
        title: readString(document.data.title) ?? lastSegment(id),
        description: readString(document.data.description) ?? "",
        tags: readTags(document.data.tags),
        generatedAt: readGeneratedAt(document.data.generated),
        resource: readString(document.data.resource),
        status: readString(document.data.status),
        body: document.body,
        raw,
      });
    }
    concepts.sort((a, b) => {
      const at = a.generatedAt ?? "";
      const bt = b.generatedAt ?? "";
      if (at === bt) return a.id.localeCompare(b.id);
      if (!at) return 1;
      if (!bt) return -1;
      return bt.localeCompare(at);
    });
    return concepts;
  }

  /** 全量重建根 index.md：frontmatter 仅 okf_version，正文按 id 首段分组（根级归「根级」），组内 id 升序。 */
  private rebuildIndex(concepts: MemoryConcept[]): void {
    const groups = new Map<string, { id: string; title: string; description: string }[]>();
    for (const concept of concepts) {
      const key = concept.id.includes("/") ? concept.id.split("/")[0] : "根级";
      const bucket = groups.get(key) ?? [];
      bucket.push({ id: concept.id, title: concept.title, description: concept.description });
      groups.set(key, bucket);
    }
    const sections = [...groups.keys()]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => {
        const items = (groups.get(name) ?? []).sort((a, b) => a.id.localeCompare(b.id));
        const lines = items.map(
          (item) => `* [${item.title.replace(/[[\]]/g, "")}](/${item.id}.md)${item.description ? ` - ${item.description}` : ""}`,
        );
        return [`## ${name}`, "", ...lines, ""].join("\n");
      })
      .join("\n");
    writeFileSync(join(this.bundleRoot, "index.md"), `---\nokf_version: "0.2"\n---\n\n# 概念索引\n\n${sections}`, "utf8");
  }

  /** 增量更新根 log.md：当日（UTC，与 generated.at 同源）组追加条目，否则新建组插到最前；整体保持日期新在前。 */
  private updateLog(created: boolean, id: string, title: string, description: string, at: string): void {
    const entry = `* **${created ? "Create" : "Update"}**: ${id} —— ${title}${description ? `：${description}` : ""}（by ${this.actor}）`;
    const today = at.slice(0, 10);
    const logPath = join(this.bundleRoot, "log.md");
    const groups: { date: string; entries: string[] }[] = [];
    if (existsSync(logPath)) {
      let current: { date: string; entries: string[] } | null = null;
      for (const line of readFileSync(logPath, "utf8").split("\n")) {
        const match = /^## (\d{4}-\d{2}-\d{2})\s*$/.exec(line);
        if (match) {
          current = { date: match[1], entries: [] };
          groups.push(current);
          continue;
        }
        const trimmed = line.trim();
        if (current && (trimmed.startsWith("* ") || trimmed.startsWith("- "))) current.entries.push(trimmed);
      }
    }
    const todayGroup = groups.find((group) => group.date === today);
    if (todayGroup) todayGroup.entries.push(entry);
    else groups.push({ date: today, entries: [entry] });
    groups.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const body = groups
      .filter((group) => group.entries.length > 0)
      .map((group) => [`## ${group.date}`, "", ...group.entries, ""].join("\n"))
      .join("\n");
    writeFileSync(logPath, `# 记忆更新日志\n\n${body}`, "utf8");
  }
}

/** 递归收集 bundle 内 .md 文件（跳过 node_modules/.git/dist），返回相对（posix）与绝对路径。 */
function walkBundle(root: string): { relative: string; absolute: string }[] {
  const files: { relative: string; absolute: string }[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
        visit(join(directory, entry.name));
        continue;
      }
      if (!entry.name.endsWith(".md")) continue;
      const absolute = join(directory, entry.name);
      files.push({ relative: relative(root, absolute).split(sep).join("/"), absolute });
    }
  };
  visit(root);
  return files.sort((a, b) => a.relative.localeCompare(b.relative));
}

/** 解析 frontmatter：首行 --- 找闭合 ---，中段 YAML；无/坏 frontmatter 返回空 data 并保留全文为 body。 */
function parseDocument(raw: string): ParsedDocument {
  const lines = raw.split("\n");
  if ((lines[0] ?? "").trim() !== "---") return { data: {}, body: raw, hasFrontmatter: false };
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close === -1) return { data: {}, body: raw, hasFrontmatter: false };
  let data: Record<string, unknown> = {};
  try {
    const parsed = parse(lines.slice(1, close).join("\n")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    // YAML 坏 → 视为无 frontmatter，交给 validate()/read() 报 MEMORY_TYPE_REQUIRED
  }
  return { data, body: lines.slice(close + 1).join("\n").replace(/^\n+/, ""), hasFrontmatter: true };
}

/** 概念文件序列化：标量双引号（JSON.stringify 转义即合法 YAML），字段序固定，generated 补全。 */
function serializeConcept(input: RememberInput, type: string, actor: string, at: string): string {
  const lines: string[] = ["---", `type: ${JSON.stringify(type)}`];
  if (input.title) lines.push(`title: ${JSON.stringify(input.title)}`);
  if (input.description) lines.push(`description: ${JSON.stringify(input.description)}`);
  if (input.tags && input.tags.length > 0) lines.push(`tags: [${input.tags.map((tag) => JSON.stringify(tag)).join(", ")}]`);
  if (input.resource) lines.push(`resource: ${JSON.stringify(input.resource)}`);
  if (input.status) lines.push(`status: ${JSON.stringify(input.status)}`);
  if (input.sources && input.sources.length > 0) {
    lines.push("sources:");
    for (const source of input.sources) {
      lines.push(`  - resource: ${JSON.stringify(source.resource)}`);
      if (source.id) lines.push(`    id: ${JSON.stringify(source.id)}`);
      if (source.title) lines.push(`    title: ${JSON.stringify(source.title)}`);
    }
  }
  lines.push("generated:", `  by: ${JSON.stringify(actor)}`, `  at: ${JSON.stringify(at)}`, "---", "");
  return `${lines.join("\n")}${input.body.replace(/\s+$/, "")}\n`;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readTags(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string") : [];
}

function readGeneratedAt(value: unknown): string | undefined {
  if (value && typeof value === "object") {
    const at = (value as { at?: unknown }).at;
    return typeof at === "string" ? at : undefined;
  }
  return undefined;
}

function lastSegment(id: string): string {
  return id.split("/").pop() ?? id;
}
