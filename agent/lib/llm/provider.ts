// The LlmProvider strategy (PRD section 7). Each strategy gives the model value eve's agent.ts takes
// and the provider options a plain AI SDK call needs. One model value serves both uses.
import type { JSONValue, LanguageModel } from "ai";
import type { ProviderKind, SlotConfig } from "../config";

export type ProviderOptions = Record<string, Record<string, JSONValue>>;

export interface LlmProvider {
  readonly kind: ProviderKind;
  readonly capabilities: { structuredOutput: boolean; effort: boolean; batch: boolean };
  languageModel(cfg: SlotConfig): Exclude<LanguageModel, string>;
  /** Per-call options: reasoning effort is sent on every call, since the model's own default costs more. */
  providerOptions(cfg: SlotConfig): ProviderOptions;
}
