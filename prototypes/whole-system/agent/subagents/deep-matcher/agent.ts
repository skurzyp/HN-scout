// PROTOTYPE, throwaway. The PRD's deep-matcher subagent. Kept to show it builds; the spike found
// that only the model (or a workflow tool's ctx.agent) can call it, so the daily Run cannot.
import { defineAgent } from "eve";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

export default defineAgent({
  description: "Decide whether one HN Story has a real, specific link to the Owner's Profile.",
  model: createOpenAICompatible({ name: "compat", baseURL: "https://compat.invalid/v1", supportsStructuredOutputs: true })("some/model"),
  modelContextWindowTokens: 128_000,
});
