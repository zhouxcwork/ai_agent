import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

export interface AgentConfig {
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  modelId: string;
  agentDir: string;
  workDir: string;
  timeoutMs: number;
}

export interface AgentExecutionResult {
  output: string;
}

export interface RunPiAgentOptions {
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export async function createGatewayModelRuntime(config: AgentConfig) {
  mkdirSync(config.agentDir, { recursive: true });
  mkdirSync(config.workDir, { recursive: true });

  const modelRuntime = await ModelRuntime.create({
    authPath: join(config.agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  const normalizedBaseUrl = config.gatewayBaseUrl.replace(/\/+$/, "");
  const baseUrl = normalizedBaseUrl.endsWith("/v1") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1`;

  modelRuntime.registerProvider("gateway", {
    name: "LiteLLM Gateway",
    baseUrl,
    apiKey: config.gatewayApiKey,
    api: "openai-completions",
    authHeader: true,
    models: [
      {
        id: config.modelId,
        name: config.modelId,
        api: "openai-completions",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 64000,
        maxTokens: 2048,
      },
    ],
  });

  const model = modelRuntime.getModel("gateway", config.modelId);
  if (!model) {
    throw new Error(`Gateway model not registered: gateway/${config.modelId}`);
  }

  return { modelRuntime, model };
}

export async function runPiAgent(
  input: string,
  config: AgentConfig,
  runtimeState: Awaited<ReturnType<typeof createGatewayModelRuntime>>,
  options?: RunPiAgentOptions,
): Promise<AgentExecutionResult> {
  const resourceLoader = new DefaultResourceLoader({
    cwd: config.workDir,
    agentDir: config.agentDir,
    systemPrompt: "你是简洁准确的技术助手。直接回答用户问题，不要输出多余格式。",
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    modelRuntime: runtimeState.modelRuntime,
    model: runtimeState.model,
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(),
  });

  let lastObservedAssistant:
    | {
        role: "assistant";
        stopReason?: string;
        rawStopReason?: string;
        errorMessage?: string;
      }
    | undefined;

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update" && options?.onDelta) {
      const sub = (event as { assistantMessageEvent?: { type?: string; delta?: string } })
        .assistantMessageEvent;
      if (sub?.type === "text_delta" && typeof sub.delta === "string" && sub.delta.length > 0) {
        options.onDelta(sub.delta);
      }
    } else if (event.type === "message_end") {
      const msg = (
        event as {
          message?: {
            role?: string;
            stopReason?: string;
            rawStopReason?: string;
            errorMessage?: string;
          };
        }
      ).message;
      if (msg?.role === "assistant") {
        lastObservedAssistant = msg as typeof lastObservedAssistant;
      }
    }
  });

  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Agent run timed out after ${config.timeoutMs}ms`));
    }, config.timeoutMs);
  });

  const signal = options?.signal;
  let onAbort: (() => void) | undefined;
  const racePromises: Promise<unknown>[] = [session.prompt(input), timeoutPromise];
  if (signal) {
    racePromises.push(
      new Promise<never>((_, reject) => {
        const rejectAbort = () => reject(new Error("Agent run aborted: server shutting down"));
        if (signal.aborted) {
          rejectAbort();
          return;
        }
        onAbort = rejectAbort;
        signal.addEventListener("abort", rejectAbort, { once: true });
      }),
    );
  }

  try {
    await Promise.race(racePromises);
    const lastAssistant =
      ([...session.messages].reverse().find((m) => m.role === "assistant") as
        | {
            role: "assistant";
            stopReason?: string;
            rawStopReason?: string;
            errorMessage?: string;
          }
        | undefined) ?? lastObservedAssistant;

    if (!lastAssistant) {
      throw new Error("Model did not return an assistant message");
    }

    const stopReason = lastAssistant.stopReason ?? "unknown";
    if (stopReason === "length") {
      throw new Error("Model output truncated (stopReason=length)");
    }
    if (stopReason !== "stop") {
      const raw = lastAssistant.rawStopReason ? `, rawStopReason=${lastAssistant.rawStopReason}` : "";
      const detail = lastAssistant.errorMessage ? `: ${lastAssistant.errorMessage}` : "";
      throw new Error(`Model terminated abnormally (stopReason=${stopReason}${raw})${detail}`);
    }

    const output = (session.getLastAssistantText() ?? "").trim();
    if (!output) {
      throw new Error("Model returned empty output (stopReason=stop)");
    }
    return { output };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    unsubscribe?.();
    session.dispose();
  }
}
