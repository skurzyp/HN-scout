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
export type Price = { in: number; cachedIn: number; cacheWrite: number; out: number };

export type SlotConfig = {
  slot: Slot;
  provider: ProviderKind;
  model: string;
  effort: string;
  price: Price | null;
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

// $ per million tokens: input / cached input / cache write / output (PRD → Hosting and cost).
export const PRICE_TABLE: Record<string, Price> = {
  "gpt-6-luna": { in: 0.1, cachedIn: 0.01, cacheWrite: 0.125, out: 0.5 },
  "gpt-5.6-luna": { in: 0.2, cachedIn: 0.02, cacheWrite: 0.25, out: 1.2 },
  "gpt-5.4-mini": { in: 0.75, cachedIn: 0.075, cacheWrite: 0.75, out: 4.5 },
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

function readSlot(env: Env, slot: Slot, problems: string[]): SlotConfig {
  const k = SLOT_ENV[slot];
  const provider = (env[`LLM_${k}_PROVIDER`] ?? env.LLM_PROVIDER ?? "openai") as ProviderKind;
  if (provider !== "openai") {
    problems.push(`LLM_${k}_PROVIDER=${provider}: only "openai" is supported in this version`);
  }
  const model = env[`LLM_${k}_MODEL`] || "gpt-6-luna";
  const priceEnv = env[`LLM_${k}_PRICE`];
  const price = priceEnv
    ? parsePrice(priceEnv, `LLM_${k}_PRICE`, problems)
    : (PRICE_TABLE[model] ?? null);
  return { slot, provider, model, effort: env[`LLM_${k}_EFFORT`] || "low", price };
}

export function readConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const need = (key: string) => {
    const v = env[key];
    if (!v) problems.push(`${key} is required`);
    return v ?? "";
  };
  need("TELEGRAM_BOT_TOKEN");
  need("OPENAI_API_KEY");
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
