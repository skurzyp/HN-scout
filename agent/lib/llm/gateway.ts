// Vercel AI Gateway: eve's native "<provider>/<model>" strings, which the AI SDK resolves through its
// default gateway provider (OIDC on Vercel, AI_GATEWAY_API_KEY elsewhere). Also the route to Claude.
import type { LlmProvider } from "./provider";

export const gatewayProvider: LlmProvider = {
  kind: "gateway",
  capabilities: { structuredOutput: true, effort: true, batch: false },
  languageModel: (cfg) => cfg.model,
  // Gateway forwards these to the model's provider as is. Effort, strict JSON and no reasoning summary
  // reach OpenAI models; another provider's model ignores the `openai` block.
  providerOptions: (cfg) => ({
    openai: { reasoningEffort: cfg.effort, strictJsonSchema: true, reasoningSummary: null },
  }),
};
