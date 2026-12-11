// Picks the strategy per Model slot and runs the pipeline's structured calls through the Cost cap.
import { generateText, Output } from "ai";
import type { z } from "zod";
import type { Config, ProviderKind, Slot, SlotConfig } from "../config";
import { CostCapReached, type CostLedger, callCost, type Usage } from "../cost";
import { gatewayProvider } from "./gateway";
import { openaiProvider } from "./openai";
import { openaiCompatibleProvider } from "./openai-compatible";
import type { LlmProvider } from "./provider";

const PROVIDERS: Record<ProviderKind, LlmProvider> = {
  openai: openaiProvider,
  gateway: gatewayProvider,
  "openai-compatible": openaiCompatibleProvider(),
};

export const providerFor = (cfg: SlotConfig): LlmProvider => PROVIDERS[cfg.provider];

export const modelFor = (cfg: SlotConfig) => providerFor(cfg).languageModel(cfg);

export type StructuredResult<T> = { output: T; usage: Usage; usd: number | null; model: string };

export async function structured<S extends z.ZodType>(args: {
  config: Config;
  ledger: CostLedger;
  slot: Slot;
  schema: S;
  name: string;
  system: string;
  prompt: string;
}): Promise<StructuredResult<z.infer<S>>> {
  const cfg = args.config.slots[args.slot];
  if (!(await args.ledger.canSpend())) throw new CostCapReached(args.config.costCapUsd);
  const provider = providerFor(cfg);
  const res = await generateText({
    model: provider.languageModel(cfg),
    system: args.system,
    prompt: args.prompt,
    output: Output.object({ schema: args.schema, name: args.name }),
    providerOptions: provider.providerOptions(cfg),
    maxRetries: 2,
  });
  const u = res.usage;
  const usage: Usage = {
    inputTokens: u.inputTokens ?? 0,
    cachedInputTokens: u.inputTokenDetails?.cacheReadTokens ?? 0,
    cacheWriteTokens: u.inputTokenDetails?.cacheWriteTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    reasoningTokens: u.outputTokenDetails?.reasoningTokens ?? 0,
  };
  const usd = callCost(usage, cfg.price);
  await args.ledger.add(usd);
  return { output: res.output as z.infer<S>, usage, usd, model: cfg.model };
}
