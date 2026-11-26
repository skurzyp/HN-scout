// PROTOTYPE, throwaway. Shared helpers for the matching-funnel experiment (#6).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { ReasoningEffort } from "openai/resources/shared";
import type { z } from "zod";

// Load .env (gitignored) without printing anything from it. Runs before any client is built.
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

export const DATA = "data";
export const path = (f: string) => `${DATA}/${f}`;

export const readJson = <T>(f: string): T => JSON.parse(readFileSync(path(f), "utf8"));
export const writeJson = (f: string, v: unknown) =>
  writeFileSync(path(f), JSON.stringify(v, null, 2));
export const has = (f: string) => existsSync(path(f));

export type Story = {
  id: number;
  day: string; // window label, YYYY-MM-DD of the run that would see it
  title: string;
  url: string | null;
  domain: string;
  points: number;
  comments: number;
  createdAt: number; // unix seconds
  storyText: string | null; // Ask HN body
  kind: "link" | "show_hn" | "ask_hn";
};

export type FilterScore = { id: number; score: number; project: string };

// gpt-6-luna everywhere (the v1 default since #6; gpt-5.4-nano sent too little to fill a digest).
// Override per stage in .env (FILTER_MODEL, DEEP_MODEL). CONFIRM_MODEL (e.g. gpt-5.4-mini) turns on an
// optional second pass over the first pass's sends, for comparison.
export const MODELS = {
  filter: process.env.FILTER_MODEL ?? "gpt-6-luna",
  deep: process.env.DEEP_MODEL ?? "gpt-6-luna",
  confirm: process.env.CONFIRM_MODEL || null,
};
export const EFFORT = (process.env.EFFORT ?? "low") as ReasoningEffort;
// Deep-match results file, so runs at different efforts/prompts can sit side by side.
export const DEEP_OUT = process.env.DEEP_OUT ?? "deep.json";

// USD per 1M tokens, standard tier, checked against developers.openai.com/api/docs/pricing on 2026-11-26
// (cached input: 5.4-nano $0.02, 5.4-mini $0.075, 5.6-luna $0.02, 6-luna $0.01).
// Cached-input discount is ignored, so costs are an upper bound.
export const PRICES: Record<string, { in: number; out: number }> = {
  "gpt-5.4-nano": { in: 0.2, out: 1.25 },
  "gpt-5.4-mini": { in: 0.75, out: 4.5 },
  "gpt-5.6-luna": { in: 0.2, out: 1.2 },
  "gpt-6-luna": { in: 0.1, out: 0.5 },
};

export type Usage = { model: string; input: number; cached: number; output: number };
export const cost = (u: Usage) => {
  const p = PRICES[u.model];
  if (!p) throw new Error(`no price for ${u.model}; add it to PRICES in lib.ts`);
  return (u.input * p.in + u.output * p.out) / 1e6;
};

let client: OpenAI | undefined; // lazy, so 5-analyze runs without a key

// One structured-output call through the Responses API.
export async function parse<S extends z.ZodType>(
  model: string, schema: S, name: string, instructions: string, input: string,
): Promise<{ out: z.infer<S>; usage: Usage }> {
  client ??= new OpenAI();
  const res = await client.responses.parse({
    model,
    instructions,
    input,
    reasoning: { effort: EFFORT },
    max_output_tokens: 16000,
    text: { format: zodTextFormat(schema, name) },
  });
  if (res.status !== "completed" || !res.output_parsed) {
    throw new Error(`${model}: status=${res.status} ${res.incomplete_details?.reason ?? ""}`);
  }
  const u = res.usage!;
  return {
    out: res.output_parsed as z.infer<S>,
    usage: { model, input: u.input_tokens, cached: u.input_tokens_details?.cached_tokens ?? 0, output: u.output_tokens },
  };
}

export const PROFILE = readFileSync("profile.md", "utf8");

export async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}
