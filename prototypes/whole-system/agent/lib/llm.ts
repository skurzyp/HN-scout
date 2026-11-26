// PROTOTYPE, throwaway. LLM provider layer (PRD section 7) with a FAKE model behind the real AI SDK
// providers. No API key is used: every strategy gets a custom `fetch` that answers locally, so the
// request bodies the real SDKs would send (structured output, reasoning effort) can be inspected.
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createGateway } from "@ai-sdk/gateway";
import { generateText, Output, type LanguageModel } from "ai";
import type { z } from "zod";
import { allText, fakeAnswer } from "./fake-model";

export type Slot = "filter" | "deepMatch" | "profile" | "agent";
export type ProviderKind = "openai" | "gateway" | "openai-compatible";

export type SlotConfig = {
  slot: Slot;
  provider: ProviderKind;
  model: string;
  effort: string;
  price?: { in: number; cachedIn: number; out: number }; // $ per 1M tokens
  contextWindow?: number;
};

// Built-in price table, PRD section 7 / Hosting and cost (checked by the PRD on 2026-11-26).
const PRICES: Record<string, { in: number; cachedIn: number; out: number }> = {
  "gpt-6-luna": { in: 0.1, cachedIn: 0.01, out: 0.5 },
  "gpt-5.6-luna": { in: 0.2, cachedIn: 0.02, out: 1.2 },
  "gpt-5.4-nano": { in: 0.2, cachedIn: 0.02, out: 1.25 },
  "gpt-5.4-mini": { in: 0.75, cachedIn: 0.075, out: 4.5 },
};
const priceFor = (provider: ProviderKind, model: string) =>
  PRICES[provider === "gateway" ? model.replace(/^openai\//, "") : model];

// Env parsing exactly as the PRD's config block describes it.
export function readSlotConfigs(env: Record<string, string | undefined>): {
  slots: Record<Slot, SlotConfig>;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const base = (env.LLM_PROVIDER ?? "openai") as ProviderKind;
  const KEY: Record<Slot, string> = {
    filter: "FILTER",
    deepMatch: "DEEP_MATCH",
    profile: "PROFILE",
    agent: "AGENT",
  };
  const slots = {} as Record<Slot, SlotConfig>;
  for (const slot of Object.keys(KEY) as Slot[]) {
    const k = KEY[slot];
    const provider = (env[`LLM_${k}_PROVIDER`] ?? base) as ProviderKind;
    const defaultModel =
      provider === "openai" ? "gpt-6-luna" : provider === "gateway" ? "openai/gpt-6-luna" : undefined;
    const model = env[`LLM_${k}_MODEL`] ?? defaultModel;
    if (!model) errors.push(`LLM_${k}_MODEL is required on openai-compatible`);
    const cw = env[`LLM_${k}_CONTEXT_WINDOW`];
    if (provider === "openai-compatible" && (slot === "deepMatch" || slot === "agent") && !cw)
      errors.push(`LLM_${k}_CONTEXT_WINDOW is required for ${slot} on openai-compatible`);
    const priceEnv = env[`LLM_${k}_PRICE`];
    let price = model ? priceFor(provider, model) : undefined;
    if (priceEnv) {
      const [i, o] = priceEnv.split("/").map(Number);
      price = { in: i, cachedIn: i, out: o };
    }
    if (!price) warnings.push(`no known price for ${slot} (${model}); the Cost cap cannot cover it`);
    slots[slot] = {
      slot,
      provider,
      model: model ?? "?",
      effort: env[`LLM_${k}_EFFORT`] ?? "low",
      price,
      contextWindow: cw ? Number(cw) : undefined,
    };
  }
  const used = new Set(Object.values(slots).map((s) => s.provider));
  if (used.has("openai") && !env.OPENAI_API_KEY) errors.push("OPENAI_API_KEY missing");
  if (used.has("openai-compatible") && !env.OPENAI_COMPATIBLE_BASE_URL)
    errors.push("OPENAI_COMPATIBLE_BASE_URL missing");
  return { slots, errors, warnings };
}

// ---- the fake transport: records every request body and answers like the real API would ----
export const wire: { slot: Slot; url: string; body: Record<string, unknown> }[] = [];

function fakeFetch(slot: Slot): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    wire.push({ slot, url: String(url), body });
    const isResponses = String(url).endsWith("/responses");
    const isGateway = String(url).endsWith("/language-model");
    const prompt = allText(isGateway ? body.prompt : isResponses ? [body.instructions, body.input] : body.messages);
    const schemaName: string =
      body.text?.format?.name ?? body.response_format?.json_schema?.name ?? body.responseFormat?.name ?? "text";
    const text = fakeAnswer(schemaName, prompt);
    const inTok = Math.ceil(prompt.length / 4);
    const outTok = Math.ceil(text.length / 4);
    const reasoningTok = body.reasoning?.effort === "none" || body.reasoning_effort === "none" ? 0 : 120;
    if (isGateway) {
      // Gateway's wire format is the AI SDK language-model spec (v4) itself.
      const g = {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: inTok, noCache: inTok, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: outTok + reasoningTok, text: outTok, reasoning: reasoningTok },
        },
        warnings: [],
      };
      return new Response(JSON.stringify(g), { headers: { "content-type": "application/json" } });
    }
    const json = isResponses
      ? {
          id: "resp_fake",
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          model: body.model,
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg_fake",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text, annotations: [] }],
            },
          ],
          usage: {
            input_tokens: inTok,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: outTok + reasoningTok,
            output_tokens_details: { reasoning_tokens: reasoningTok },
            total_tokens: inTok + outTok + reasoningTok,
          },
        }
      : {
          id: "chatcmpl_fake",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: inTok,
            completion_tokens: outTok + reasoningTok,
            total_tokens: inTok + outTok + reasoningTok,
            completion_tokens_details: { reasoning_tokens: reasoningTok },
          },
        };
    return new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

// One model value per strategy. In the real app, "openai" is eve's `openai(model)` helper; the helper
// takes only a model id (no fetch, no provider options), so the prototype uses @ai-sdk/openai's
// createOpenAI, which eve's helper wraps, to plug the fake transport in.
export function modelFor(cfg: SlotConfig): LanguageModel {
  const fetch = fakeFetch(cfg.slot);
  switch (cfg.provider) {
    case "openai":
      return createOpenAI({ apiKey: "fake", fetch }).responses(cfg.model);
    case "gateway":
      // Real app: the plain string `openai/gpt-6-luna`, which eve resolves through the AI SDK's
      // gateway provider. Same provider here, with the fake transport.
      return createGateway({ apiKey: "fake", fetch })(cfg.model);
    case "openai-compatible":
      return createOpenAICompatible({
        name: "compat",
        baseURL: "https://compat.invalid/v1",
        apiKey: "fake",
        fetch,
        supportsStructuredOutputs: true,
        includeUsage: true,
      })(cfg.model);
  }
}

// providerOptions differ per strategy: this is where "reasoning effort, passed as is" lives.
function providerOptions(cfg: SlotConfig): Record<string, Record<string, string | boolean>> {
  if (cfg.provider === "openai-compatible") return { compat: { reasoningEffort: cfg.effort } };
  if (cfg.provider === "gateway") return { openai: { reasoningEffort: cfg.effort, strictJsonSchema: true } };
  return { openai: { reasoningEffort: cfg.effort, strictJsonSchema: true } };
}

export type CallCost = { slot: Slot; usd: number | null; inTok: number; outTok: number; reasoningTok: number };

export class CostCapReached extends Error {}

// Plain completion with structured output: the shape the Cheap filter and Deep match use.
export async function structured<S extends z.ZodType>(
  cfg: SlotConfig,
  schema: S,
  name: string,
  system: string,
  prompt: string,
  gate: { canSpend(): Promise<boolean>; record(c: CallCost): Promise<void> },
): Promise<z.infer<S>> {
  if (!(await gate.canSpend())) throw new CostCapReached(`cost cap reached before ${cfg.slot} call`);
  const res = await generateText({
    model: modelFor(cfg),
    system,
    prompt,
    output: Output.object({ schema, name }),
    providerOptions: providerOptions(cfg),
  });
  const u = res.usage;
  const inTok = u.inputTokens ?? 0;
  const cached = u.inputTokenDetails?.cacheReadTokens ?? 0;
  const outTok = u.outputTokens ?? 0;
  const reasoningTok = u.outputTokenDetails?.reasoningTokens ?? 0;
  const usd = cfg.price
    ? ((inTok - cached) * cfg.price.in + cached * cfg.price.cachedIn + outTok * cfg.price.out) / 1e6
    : null;
  await gate.record({ slot: cfg.slot, usd, inTok, outTok, reasoningTok });
  return res.output as z.infer<S>;
}
