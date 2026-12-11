// Setup config read from env (PRD → Self-hosting setup), with the Runtime settings laid over it by
// loadConfig(). The full Setup check (live checks, build-time run) arrives in stage 7.
import { loadSettings, type SettingKey, type Settings, settingsFromEnv } from "./settings";
import type { Kv } from "./store";

export type Slot = "filter" | "deepMatch" | "profile" | "agent";
export const SLOTS: readonly Slot[] = ["filter", "deepMatch", "profile", "agent"];
const SLOT_ENV: Record<Slot, string> = {
  filter: "FILTER",
  deepMatch: "DEEP_MATCH",
  profile: "PROFILE",
  agent: "AGENT",
};

export type ProviderKind = "openai" | "gateway" | "openai-compatible";
export const PROVIDERS: readonly ProviderKind[] = ["openai", "gateway", "openai-compatible"];
export type Price = { in: number; cachedIn: number; cacheWrite: number; out: number };

export type SlotConfig = {
  slot: Slot;
  provider: ProviderKind;
  model: string;
  effort: string;
  price: Price | null;
  /** Context window in tokens; set on OpenAI-compatible, where eve has no catalog entry. */
  contextWindow?: number;
};

export type Config = {
  telegramOwnerId: string;
  githubHandle: string;
  githubReadToken: string;
  /** Effective values: the Owner's Runtime settings once loadConfig() has run, else the env defaults. */
  timeZone: string;
  digestTime: string;
  settings: Settings;
  /** The env defaults, and which settings the Owner has set (empty until loadConfig()). */
  defaults: Settings;
  setByOwner: SettingKey[];
  pointsThreshold: number;
  deepMatchCap: number;
  costCapUsd: number;
  slots: Record<Slot, SlotConfig>;
};

// $ per million tokens: input / cached input / cache write / output (PRD → Hosting and cost), under
// both id formats: the OpenAI API's own and AI Gateway's `openai/` one.
const OPENAI_PRICES: Record<string, Price> = {
  "gpt-6-luna": { in: 0.1, cachedIn: 0.01, cacheWrite: 0.125, out: 0.5 },
  "gpt-5.6-luna": { in: 0.2, cachedIn: 0.02, cacheWrite: 0.25, out: 1.2 },
  "gpt-5.4-mini": { in: 0.75, cachedIn: 0.075, cacheWrite: 0.75, out: 4.5 },
};
export const PRICE_TABLE: Record<string, Price> = Object.fromEntries(
  Object.entries(OPENAI_PRICES).flatMap(([id, p]) => [
    [id, p],
    [`openai/${id}`, p],
  ]),
);

/** Built-in default model per strategy; OpenAI-compatible has none, since its catalog can be anything. */
const DEFAULT_MODEL: Record<ProviderKind, string | undefined> = {
  openai: "gpt-6-luna",
  gateway: "openai/gpt-6-luna",
  "openai-compatible": undefined,
};

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Setup config: ${problems.join("; ")}`);
  }
}

type Env = Record<string, string | undefined>;

function positiveInt(env: Env, key: string, fallback: number, problems: string[]): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) problems.push(`${key} must be a positive integer`);
  return n;
}

function parsePrice(raw: string, key: string, problems: string[]): Price | null {
  const m = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(raw);
  if (!m) {
    problems.push(`${key} must read as <in>/<out>`);
    return null;
  }
  const input = Number(m[1]);
  // Cached input and cache writes are priced at the input rate: the Cost cap trips early, never late.
  return { in: input, cachedIn: input, cacheWrite: input, out: Number(m[2]) };
}

/**
 * One Model slot from env. Problems are collected, never thrown, so `agent.ts` can read its slot at
 * build time without secrets; readConfig() throws them all at once.
 */
export function readSlot(env: Env, slot: Slot, problems: string[] = []): SlotConfig {
  const k = SLOT_ENV[slot];
  const key = env[`LLM_${k}_PROVIDER`] ? `LLM_${k}_PROVIDER` : "LLM_PROVIDER";
  const raw = env[key] || "openai";
  const known = (PROVIDERS as readonly string[]).includes(raw);
  if (!known) problems.push(`${key}=${raw}: must be one of ${PROVIDERS.join(", ")}`);
  const provider: ProviderKind = known ? (raw as ProviderKind) : "openai";
  const model = env[`LLM_${k}_MODEL`] || DEFAULT_MODEL[provider];
  if (!model) problems.push(`LLM_${k}_MODEL is required on openai-compatible`);
  const priceEnv = env[`LLM_${k}_PRICE`];
  const price = priceEnv
    ? parsePrice(priceEnv, `LLM_${k}_PRICE`, problems)
    : (PRICE_TABLE[model ?? ""] ?? null);
  const cfg: SlotConfig = {
    slot,
    provider,
    model: model ?? "",
    effort: env[`LLM_${k}_EFFORT`] || "low",
    price,
  };
  const cwKey = `LLM_${k}_CONTEXT_WINDOW`;
  const cw = env[cwKey];
  if (cw) {
    const n = Number(cw);
    if (Number.isInteger(n) && n > 0) cfg.contextWindow = n;
    else problems.push(`${cwKey} must be a positive integer`);
  } else if (provider === "openai-compatible" && (slot === "deepMatch" || slot === "agent")) {
    // These run inside eve's agent loop, which fails a turn when it can't size the context window.
    problems.push(`${cwKey} is required for ${slot} on openai-compatible`);
  }
  return cfg;
}

/** Each selected provider's own secrets; the others are not required. */
function providerSecrets(env: Env, slots: SlotConfig[], problems: string[]) {
  const used = new Set(slots.map((s) => s.provider));
  const need = (key: string, why: string) => {
    if (!env[key]) problems.push(`${key} is required ${why}`);
  };
  if (used.has("openai")) need("OPENAI_API_KEY", "when a slot uses openai");
  if (used.has("openai-compatible")) {
    need("OPENAI_COMPATIBLE_BASE_URL", "when a slot uses openai-compatible");
    need("OPENAI_COMPATIBLE_API_KEY", "when a slot uses openai-compatible");
  }
  // On Vercel, Gateway authenticates with OIDC; off Vercel it needs a key (or a pulled OIDC token).
  if (used.has("gateway") && !env.VERCEL && !env.AI_GATEWAY_API_KEY && !env.VERCEL_OIDC_TOKEN)
    problems.push("AI_GATEWAY_API_KEY is required off Vercel when a slot uses gateway");
}

export function readConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const need = (key: string) => {
    const v = env[key];
    if (!v) problems.push(`${key} is required`);
    return v ?? "";
  };
  need("TELEGRAM_BOT_TOKEN");
  const telegramOwnerId = need("TELEGRAM_OWNER_ID");
  const githubHandle = need("GITHUB_HANDLE");
  const githubReadToken = need("GITHUB_READ_TOKEN");
  const defaults = settingsFromEnv(env, problems);
  const costCapUsd = Number(env.DAILY_COST_CAP_USD ?? "0.30");
  if (!Number.isFinite(costCapUsd) || costCapUsd < 0)
    problems.push("DAILY_COST_CAP_USD must be a number ≥ 0");
  const slots = Object.fromEntries(SLOTS.map((s) => [s, readSlot(env, s, problems)])) as Record<
    Slot,
    SlotConfig
  >;
  providerSecrets(env, Object.values(slots), problems);
  const config: Config = {
    telegramOwnerId,
    githubHandle,
    githubReadToken,
    timeZone: defaults.timeZone,
    digestTime: defaults.digestTime,
    settings: defaults,
    defaults,
    setByOwner: [],
    pointsThreshold: positiveInt(env, "HN_POINTS_THRESHOLD", 20, problems),
    deepMatchCap: positiveInt(env, "DEEP_MATCH_CAP", 15, problems),
    costCapUsd,
    slots,
  };
  if (problems.length) throw new ConfigError(problems);
  return config;
}

/** Setup config with the Owner's Runtime settings applied. Call it inside handlers and steps only. */
export async function loadConfig(store: Kv, env: Env = process.env): Promise<Config> {
  const config = readConfig(env);
  const eff = await loadSettings(store, config.defaults);
  return {
    ...config,
    settings: eff.values,
    setByOwner: eff.setByOwner,
    timeZone: eff.values.timeZone,
    digestTime: eff.values.digestTime,
  };
}
