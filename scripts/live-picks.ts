// One live call per recommended OpenAI-compatible pick (PRD → Self-hosting setup), through the same
// strategy the app uses. Each pick gets a strict json_schema call at its effort; the picks that serve
// every slot also get a tool call at the `agent` slot's effort. Picks without a key are skipped.
//
//   OPENROUTER_API_KEY=… NEBIUS_API_KEY=… bun run live:picks
import { generateText, Output, stepCountIs, tool } from "ai";
import { z } from "zod";
import type { SlotConfig } from "../agent/lib/config";
import { openaiCompatibleProvider } from "../agent/lib/llm/openai-compatible";

type Pick = {
  endpoint: string;
  baseURL: string;
  keyEnv: string;
  model: string;
  effort: string;
  /** Set for the picks that serve every slot, the `agent` slot included. */
  agentEffort?: string;
};

const OPENROUTER = {
  endpoint: "OpenRouter",
  baseURL: "https://openrouter.ai/api/v1",
  keyEnv: "OPENROUTER_API_KEY",
};
const NEBIUS = {
  endpoint: "Nebius",
  baseURL: "https://api.tokenfactory.nebius.com/v1/",
  keyEnv: "NEBIUS_API_KEY",
};

const PICKS: Pick[] = [
  { ...OPENROUTER, model: "openai/gpt-6-luna", effort: "low", agentEffort: "none" },
  { ...OPENROUTER, model: "openai/gpt-5.4-mini", effort: "low" },
  { ...NEBIUS, model: "zai-org/GLM-5.3-Flash", effort: "low", agentEffort: "low" },
  { ...NEBIUS, model: "zai-org/GLM-5.3", effort: "low" },
];

const Verdict = z.object({ relevant: z.boolean(), reason: z.string() });

function recorder() {
  const bodies: Record<string, unknown>[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
    return fetch(url, init);
  }) as typeof fetch;
  return { bodies, fetch: f };
}

const slot = (p: Pick, effort: string): SlotConfig => ({
  slot: "deepMatch",
  provider: "openai-compatible",
  model: p.model,
  effort,
  price: null,
});

async function structuredCall(p: Pick, env: Record<string, string>) {
  const rec = recorder();
  const provider = openaiCompatibleProvider(env, rec.fetch);
  const cfg = slot(p, p.effort);
  const res = await generateText({
    model: provider.languageModel(cfg),
    system: "You judge whether a Hacker News story is relevant to a TypeScript developer.",
    prompt: 'Story: "Bun 2.0 ships a built-in Postgres client".',
    output: Output.object({ schema: Verdict, name: "verdict" }),
    providerOptions: provider.providerOptions(cfg),
    maxRetries: 0,
  });
  const sent = rec.bodies[0] ?? {};
  const format = (sent.response_format ?? {}) as {
    type?: string;
    json_schema?: { strict?: boolean };
  };
  return {
    output: Verdict.safeParse(res.output).success ? "valid" : "INVALID",
    sent: `${format.type ?? "?"} strict=${format.json_schema?.strict ?? "?"} reasoning_effort=${String(sent.reasoning_effort)}`,
    tokens: `in ${res.usage.inputTokens} (cached ${res.usage.inputTokenDetails?.cacheReadTokens ?? 0}) · out ${res.usage.outputTokens} (reasoning ${res.usage.outputTokenDetails?.reasoningTokens ?? "?"})`,
  };
}

async function toolCall(p: Pick, effort: string, env: Record<string, string>) {
  const provider = openaiCompatibleProvider(env);
  const cfg = slot(p, effort);
  let called = false;
  const res = await generateText({
    model: provider.languageModel(cfg),
    prompt: "What is the Owner's digest time? Use the tool.",
    tools: {
      read_settings: tool({
        description: "Read the Owner's settings.",
        inputSchema: z.object({}),
        execute: async () => {
          called = true;
          return { digestTime: "07:00" };
        },
      }),
    },
    stopWhen: stepCountIs(2),
    providerOptions: provider.providerOptions(cfg),
    maxRetries: 0,
  });
  return `${called ? "tool called" : "NO TOOL CALL"} at effort ${effort} · reply: ${res.text.slice(0, 60)}`;
}

let failed = false;
for (const p of PICKS) {
  const key = process.env[p.keyEnv];
  const name = `${p.endpoint} ${p.model}`;
  if (!key) {
    console.log(`- ${name}: skipped, ${p.keyEnv} not set`);
    continue;
  }
  const env = { OPENAI_COMPATIBLE_BASE_URL: p.baseURL, OPENAI_COMPATIBLE_API_KEY: key };
  try {
    const s = await structuredCall(p, env);
    console.log(`- ${name}: json ${s.output} · sent ${s.sent} · ${s.tokens}`);
    if (p.agentEffort) console.log(`  agent: ${await toolCall(p, p.agentEffort, env)}`);
  } catch (e) {
    failed = true;
    console.log(`- ${name}: FAILED: ${e instanceof Error ? e.message : String(e)}`);
  }
}
process.exitCode = failed ? 1 : 0;
