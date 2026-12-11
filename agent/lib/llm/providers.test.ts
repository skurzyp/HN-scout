import { describe, expect, test } from "bun:test";
import { createGateway, generateText, Output } from "ai";
import { z } from "zod";
import { readConfig, readSlot, type SlotConfig } from "../config";
import { callCost } from "../cost";
import { gatewayProvider } from "./gateway";
import { openaiCompatibleProvider } from "./openai-compatible";

const base = {
  TELEGRAM_BOT_TOKEN: "t",
  TELEGRAM_OWNER_ID: "1",
  GITHUB_HANDLE: "someone",
  GITHUB_READ_TOKEN: "g",
  TIME_ZONE: "Europe/Warsaw",
};
const compat = {
  OPENAI_COMPATIBLE_BASE_URL: "https://compat.invalid/v1",
  OPENAI_COMPATIBLE_API_KEY: "k",
};

describe("provider config", () => {
  test("gateway defaults to openai/gpt-6-luna at effort low, priced from the table", () => {
    const c = readConfig({ ...base, LLM_PROVIDER: "gateway", VERCEL: "1" });
    expect(c.slots.agent).toMatchObject({
      provider: "gateway",
      model: "openai/gpt-6-luna",
      effort: "low",
    });
    expect(c.slots.filter.price).toEqual(readSlot({}, "filter").price);
  });

  test("only the selected providers' secrets are required", () => {
    expect(() => readConfig({ ...base, LLM_PROVIDER: "gateway", VERCEL: "1" })).not.toThrow();
    expect(() => readConfig({ ...base, LLM_PROVIDER: "gateway" })).toThrow(
      /AI_GATEWAY_API_KEY is required off Vercel/,
    );
    expect(() =>
      readConfig({ ...base, LLM_PROVIDER: "gateway", AI_GATEWAY_API_KEY: "k" }),
    ).not.toThrow();
    // One slot on openai brings OPENAI_API_KEY back.
    expect(() =>
      readConfig({ ...base, LLM_PROVIDER: "gateway", VERCEL: "1", LLM_FILTER_PROVIDER: "openai" }),
    ).toThrow(/OPENAI_API_KEY is required when a slot uses openai/);
  });

  test("openai-compatible needs a model per slot, context windows for deepMatch and agent, and its endpoint", () => {
    expect(() => readConfig({ ...base, LLM_PROVIDER: "openai-compatible" })).toThrow(
      /LLM_FILTER_MODEL is required.*LLM_DEEP_MATCH_MODEL is required.*LLM_DEEP_MATCH_CONTEXT_WINDOW is required.*LLM_PROFILE_MODEL is required.*LLM_AGENT_CONTEXT_WINDOW is required.*OPENAI_COMPATIBLE_BASE_URL is required.*OPENAI_COMPATIBLE_API_KEY is required/,
    );
    const c = readConfig({
      ...base,
      ...compat,
      LLM_PROVIDER: "openai-compatible",
      LLM_FILTER_MODEL: "zai-org/GLM-5.3-Flash",
      LLM_DEEP_MATCH_MODEL: "zai-org/GLM-5.3",
      LLM_DEEP_MATCH_CONTEXT_WINDOW: "1000000",
      LLM_DEEP_MATCH_PRICE: "1.40/4.40",
      LLM_PROFILE_MODEL: "zai-org/GLM-5.3-Flash",
      LLM_AGENT_MODEL: "openai/gpt-6-luna",
      LLM_AGENT_CONTEXT_WINDOW: "1000000",
      LLM_AGENT_EFFORT: "none",
    });
    expect(c.slots.deepMatch).toMatchObject({ contextWindow: 1_000_000, price: { in: 1.4 } });
    expect(c.slots.filter.price).toBeNull();
    // OpenRouter's ids match the Gateway format, so the built-in table prices them too.
    expect(c.slots.agent).toMatchObject({ effort: "none", price: { in: 0.1, out: 0.5 } });
  });

  test("slots mix providers, and a bad provider or context window is named", () => {
    const c = readConfig({
      ...base,
      ...compat,
      OPENAI_API_KEY: "k",
      LLM_DEEP_MATCH_PROVIDER: "openai-compatible",
      LLM_DEEP_MATCH_MODEL: "openai/gpt-5.4-mini",
      LLM_DEEP_MATCH_CONTEXT_WINDOW: "400000",
    });
    expect(c.slots.filter.provider).toBe("openai");
    expect(c.slots.deepMatch.provider).toBe("openai-compatible");
    expect(() =>
      readConfig({ ...base, OPENAI_API_KEY: "k", LLM_AGENT_PROVIDER: "anthropic" }),
    ).toThrow(/LLM_AGENT_PROVIDER=anthropic: must be one of openai, gateway, openai-compatible/);
    expect(() =>
      readConfig({ ...base, OPENAI_API_KEY: "k", LLM_AGENT_CONTEXT_WINDOW: "lots" }),
    ).toThrow(/LLM_AGENT_CONTEXT_WINDOW must be a positive integer/);
  });

  test("readSlot never throws, so agent.ts loads at build time without env", () => {
    const problems: string[] = [];
    expect(readSlot({ LLM_PROVIDER: "openai-compatible" }, "agent", problems).model).toBe("");
    expect(problems.length).toBe(2);
  });
});

// The request bodies the real SDKs send, caught by a fake fetch that answers like the API would.
type Sent = { url: string; body: Record<string, unknown> };
function fakeFetch(sent: Sent[], response: unknown): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify(response), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

const schema = z.object({ ok: z.boolean() });
const slot = (over: Partial<SlotConfig>): SlotConfig => ({
  slot: "filter",
  provider: "openai-compatible",
  model: "zai-org/GLM-5.3-Flash",
  effort: "low",
  price: null,
  ...over,
});

describe("wire format", () => {
  test("openai-compatible sends strict json_schema and reasoning_effort as is", async () => {
    const sent: Sent[] = [];
    const p = openaiCompatibleProvider(
      compat,
      fakeFetch(sent, {
        id: "c",
        object: "chat.completion",
        created: 0,
        model: "m",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: '{"ok":true}' },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 50,
          total_tokens: 1050,
          prompt_tokens_details: { cached_tokens: 400 },
        },
      }),
    );
    const cfg = slot({ effort: "max" });
    const res = await generateText({
      model: p.languageModel(cfg),
      prompt: "hi",
      output: Output.object({ schema, name: "verdict" }),
      providerOptions: p.providerOptions(cfg),
    });
    expect(res.output).toEqual({ ok: true });
    expect(sent[0]?.url).toBe("https://compat.invalid/v1/chat/completions");
    expect(sent[0]?.body).toMatchObject({
      model: "zai-org/GLM-5.3-Flash",
      reasoning_effort: "max",
      response_format: { type: "json_schema", json_schema: { name: "verdict", strict: true } },
    });
    // Cache reads are reported and priced as such; cache writes are not, so they count as input.
    expect(res.usage.inputTokenDetails?.cacheReadTokens).toBe(400);
    const usd = callCost(
      {
        inputTokens: res.usage.inputTokens ?? 0,
        cachedInputTokens: res.usage.inputTokenDetails?.cacheReadTokens ?? 0,
        cacheWriteTokens: res.usage.inputTokenDetails?.cacheWriteTokens ?? 0,
        outputTokens: res.usage.outputTokens ?? 0,
        reasoningTokens: 0,
      },
      { in: 1, cachedIn: 0.1, cacheWrite: 1.25, out: 2 },
    );
    expect(usd).toBeCloseTo((600 * 1 + 400 * 0.1 + 50 * 2) / 1e6, 12);
  });

  test("gateway forwards the OpenAI effort, strict JSON and no reasoning summary", async () => {
    const sent: Sent[] = [];
    const gw = createGateway({
      apiKey: "fake",
      fetch: fakeFetch(sent, {
        content: [{ type: "text", text: '{"ok":true}' }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    const cfg = slot({ provider: "gateway", model: "openai/gpt-6-luna" });
    expect(gatewayProvider.languageModel(cfg)).toBe("openai/gpt-6-luna");
    const res = await generateText({
      model: gw(cfg.model),
      prompt: "hi",
      output: Output.object({ schema, name: "verdict" }),
      providerOptions: gatewayProvider.providerOptions(cfg),
    });
    expect(res.output).toEqual({ ok: true });
    expect(sent[0]?.body).toMatchObject({
      providerOptions: {
        openai: { reasoningEffort: "low", strictJsonSchema: true, reasoningSummary: null },
      },
    });
  });
});
