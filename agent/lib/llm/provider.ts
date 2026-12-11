// The LlmProvider strategy (PRD section 7). Each strategy gives the model value eve's agent.ts takes
// and the provider options a plain AI SDK call needs. One model value serves both uses.
import type { LanguageModel } from "ai";
import type { ProviderKind, SlotConfig } from "../config";

// Flat JSON values, so the same object fits an AI SDK call and eve's `modelOptions.providerOptions`.
export type ProviderOptions = Record<string, Record<string, string | number | boolean | null>>;

export interface LlmProvider {
  readonly kind: ProviderKind;
  readonly capabilities: { structuredOutput: boolean; effort: boolean; batch: boolean };
  /** A Gateway model string or an AI SDK model: eve's `model` field and `generateText` take both. */
  languageModel(cfg: SlotConfig): LanguageModel;
  /** Per-call options: reasoning effort is sent on every call, since the model's own default costs more. */
  providerOptions(cfg: SlotConfig): ProviderOptions;
}
