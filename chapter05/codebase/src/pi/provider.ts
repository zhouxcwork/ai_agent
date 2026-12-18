import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { PlatformConfig } from "../config.js";

/** openai-completions 兼容 Provider：默认直连 DeepSeek，也可指向自建网关。 */
export function createModelProvider(config: PlatformConfig) {
  const model: Model<"openai-completions"> = {
    id: config.model.id,
    name: config.model.name,
    api: "openai-completions",
    provider: config.model.providerId,
    baseUrl: config.gateway.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: {
      input: config.model.inputPerMillion,
      output: config.model.outputPerMillion,
      cacheRead: config.model.cacheReadPerMillion,
      cacheWrite: config.model.inputPerMillion,
    },
    contextWindow: config.model.contextWindow,
    maxTokens: config.model.maxTokens,
  };
  return createProvider({
    id: config.model.providerId,
    name: config.model.name,
    baseUrl: config.gateway.baseUrl,
    auth: {
      apiKey: envApiKeyAuth(`${config.model.name} API key`, [config.gateway.apiKeyEnv]),
    },
    models: [model],
    api: openAICompletionsApi(),
  });
}

export function createModelSet(config: PlatformConfig) {
  const models = createModels();
  models.setProvider(createModelProvider(config));
  const model = models.getModel(config.model.providerId, config.model.id);
  if (!model) throw new Error(`Model not found: ${config.model.providerId}/${config.model.id}`);
  return { models, model };
}
