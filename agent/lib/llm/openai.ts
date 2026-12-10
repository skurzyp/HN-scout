// Direct OpenAI API, the default strategy: eve's openai() helper (Responses API, OPENAI_API_KEY).
import { openai } from "eve/models/openai";
import type { LlmProvider } from "./provider";

export const openaiProvider: LlmProvider = {
  kind: "openai",
  capabilities: { structuredOutput: true, effort: true, batch: false },
  languageModel: (cfg) => openai(cfg.model),
  providerOptions: (cfg) => ({
    openai: {
      reasoningEffort: cfg.effort,
      strictJsonSchema: true,
      // @ai-sdk/openai asks for a detailed reasoning summary unless told otherwise; nothing reads it.
      reasoningSummary: null,
    },
  }),
};
