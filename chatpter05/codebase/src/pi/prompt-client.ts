import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { ExecutionContext } from "../domain.js";
import type { PlatformConfig } from "../config.js";
import { MemoryStore } from "../memory.js";

export interface PromptBundle {
  prompt: string;
  version: string;
  contentHash: string;
  /** 长期记忆自动回读的记账信息（enabled 时总 presence；0 概念表示注入为空）。 */
  memory?: { concepts: number; chars: number };
}

export interface PromptVariables {
  tenant_id: string;
  user_id: string;
  agent_name: string;
  task_name: string;
  task_brief: string;
  deliverable: string;
}

/** 双源系统提示词：local（prompts.yaml 渲染）/ gateway（/v1/prompts/{name}/render）。 */
export async function renderSystemPrompt(
  config: PlatformConfig,
  context: ExecutionContext,
): Promise<PromptBundle> {
  const variables: PromptVariables = {
    tenant_id: context.tenantId,
    user_id: context.userId,
    agent_name: context.agentName,
    task_name: context.task?.displayName ?? "（未领取任务）",
    task_brief: context.task?.brief ?? "（无任务简报）",
    deliverable: context.task
      ? context.task.deliverable.type === "file"
        ? context.task.deliverable.path ?? ""
        : `测试全绿（${context.task.deliverable.testCommand ?? context.task.testCommand ?? ""}）`
      : "（无交付物契约）",
  };
  if (config.prompt.source === "gateway") {
    return appendMemoryDigest(config, await renderFromGateway(config, variables));
  }
  return appendMemoryDigest(config, renderFromLocal(config, variables));
}

/** 长期记忆自动回读：local 与 gateway 两源渲染后统一 append 摘要并重算哈希；0 概念不 append（prompt 字节不变）。 */
function appendMemoryDigest(config: PlatformConfig, bundle: PromptBundle): PromptBundle {
  if (!config.memory?.enabled) return bundle;
  const digest = new MemoryStore(config.memory.bundle).digest(config.memory.recallLimit, config.memory.recallChars);
  if (digest.concepts === 0) return { ...bundle, memory: { concepts: 0, chars: 0 } };
  const prompt = `${bundle.prompt}\n\n${digest.text}`;
  return {
    ...bundle,
    prompt,
    contentHash: createHash("sha256").update(prompt, "utf8").digest("hex"),
    memory: { concepts: digest.concepts, chars: digest.chars },
  };
}

async function renderFromGateway(config: PlatformConfig, variables: PromptVariables): Promise<PromptBundle> {
  const apiKey = process.env[config.gateway.apiKeyEnv];
  if (!apiKey) throw new Error(`Missing ${config.gateway.apiKeyEnv}`);
  const base = config.gateway.baseUrl.replace(/\/$/, "").replace(/\/v1$/, "");
  const response = await fetch(`${base}/v1/prompts/${encodeURIComponent(config.gateway.promptName)}/render`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ version: config.gateway.promptVersion, variables }),
  });
  if (!response.ok) throw new Error(`Prompt Registry returned ${response.status}: ${await response.text()}`);
  const payload = (await response.json()) as any;
  return { prompt: payload.prompt, version: payload.version, contentHash: payload.content_hash };
}

function renderFromLocal(config: PlatformConfig, variables: PromptVariables): PromptBundle {
  const raw = parse(readFileSync(config.prompt.file, "utf8")) as any;
  const entry = raw.prompts?.[config.gateway.promptName];
  if (!entry) throw new Error(`Prompt 未注册：${config.gateway.promptName}`);
  const version = config.gateway.promptVersion || entry.active_version;
  const versionEntry = entry.versions?.[version];
  if (!versionEntry?.template) throw new Error(`Prompt 版本不存在：${version}`);
  const required: string[] = versionEntry.required_variables ?? [];
  const missing = required.filter((name) => !(name in variables) || String(variables[name as keyof PromptVariables]).length === 0);
  if (missing.length > 0) {
    throw new Error(`Prompt 缺少必填变量：${missing.join(", ")}`);
  }
  const prompt = renderTemplate(String(versionEntry.template), variables as unknown as Record<string, string>);
  return {
    prompt,
    version,
    contentHash: createHash("sha256").update(prompt, "utf8").digest("hex"),
  };
}

/** {{var}} 占位渲染；未识别占位原样保留。 */
export function renderTemplate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
    name in variables ? variables[name] : whole,
  );
}
