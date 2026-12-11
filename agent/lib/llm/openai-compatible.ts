// One generic strategy for any OpenAI-compatible endpoint (Nebius Token Factory, OpenRouter): a base URL
// and an API key, over Chat Completions.
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LlmProvider } from "./provider";

type Env = Record<string, string | undefined>;

export function openaiCompatibleProvider(
  env: Env = process.env,
  fetch?: typeof globalThis.fetch,
): LlmProvider {
  // Built lazily, so agent.ts loads at build time without the endpoint's env vars.
  let provider: ReturnType<typeof createOpenAICompatible> | undefined;
  const make = () =>
    createOpenAICompatible({
      name: "openaiCompatible",
      baseURL: env.OPENAI_COMPATIBLE_BASE_URL ?? "",
      ...(env.OPENAI_COMPATIBLE_API_KEY ? { apiKey: env.OPENAI_COMPATIBLE_API_KEY } : {}),
      ...(fetch ? { fetch } : {}),
      // Without it the SDK quietly downgrades strict json_schema to json_object.
      supportsStructuredOutputs: true,
      includeUsage: true,
    });
  return {
    kind: "openai-compatible",
    // Effort is passed through as is; whether the endpoint honours it is up to the model's host.
    capabilities: { structuredOutput: true, effort: true, batch: false },
    languageModel: (cfg) => {
      provider ??= make();
      return provider.chatModel(cfg.model);
    },
    // Sent as `reasoning_effort` on the wire.
    providerOptions: (cfg) => ({
      openaiCompatible: { reasoningEffort: cfg.effort, strictJsonSchema: true },
    }),
  };
}
