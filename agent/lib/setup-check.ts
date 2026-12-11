// The Setup check (PRD → Self-hosting setup). On Vercel an app that throws at startup fails out of
// sight, so the full check runs in the build (`bun run check`), where a failure stops the deploy and
// the previous deployment keeps serving. The static part also runs at module load under `eve dev`.
import { type Config, ConfigError, readConfig, SLOTS, type SlotConfig } from "./config";

export type Finding = { level: "fail" | "warn"; message: string };

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const fail = (message: string): Finding => ({ level: "fail", message });
const warn = (message: string): Finding => ({ level: "warn", message });

/** Every check that needs no network. Returns the parsed config when it reads cleanly. */
export function staticCheck(env: Env): { findings: Finding[]; config: Config | null } {
  const findings: Finding[] = [];
  let config: Config | null = null;
  try {
    config = readConfig(env);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    findings.push(...e.problems.map(fail));
  }
  // Read by eve's Telegram channel and by Redis.fromEnv(), not by readConfig().
  if (!env.TELEGRAM_WEBHOOK_SECRET_TOKEN)
    findings.push(fail("TELEGRAM_WEBHOOK_SECRET_TOKEN is required"));
  if (!redisUrl(env) || !redisToken(env))
    findings.push(
      fail(
        "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL/TOKEN) are required",
      ),
    );
  if (config) {
    const unpriced = SLOTS.filter((s) => !config?.slots[s].price);
    if (unpriced.length)
      findings.push(
        warn(
          `no known price for ${unpriced.join(", ")}: the Cost cap can't count them (set LLM_<SLOT>_PRICE)`,
        ),
      );
  }
  if (!env.GITHUB_ISSUES_TOKEN)
    findings.push(warn("no GITHUB_ISSUES_TOKEN: the Issue button is hidden"));
  return { findings, config };
}

const redisUrl = (env: Env) => env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
const redisToken = (env: Env) => env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;

type Probe = { status: number; json: unknown } | { error: string };

async function probe(f: Fetch, url: string, init: RequestInit = {}): Promise<Probe> {
  try {
    const res = await f(url, { ...init, signal: AbortSignal.timeout(10_000) });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      // A non-JSON body only matters for the checks that read one.
    }
    return { status: res.status, json };
  } catch (e) {
    return { error: e instanceof Error ? e.name : String(e) };
  }
}

/**
 * A 401 fails, as does a 404 when `notFound` names what it means. An unreachable service or any
 * other status only warns: the deploy shouldn't hang on someone else's outage.
 */
function judge(
  what: string,
  p: Probe,
  notFound?: string,
): { ok: true; json: unknown } | { ok: false; finding: Finding } {
  if ("error" in p)
    return { ok: false, finding: warn(`${what}: could not be reached (${p.error})`) };
  if (p.status === 401)
    return { ok: false, finding: fail(`${what}: rejected the credentials (401)`) };
  if (p.status === 404 && notFound)
    return { ok: false, finding: fail(`${what}: ${notFound} (404)`) };
  if (p.status < 200 || p.status >= 300)
    return { ok: false, finding: warn(`${what}: answered ${p.status}`) };
  return { ok: true, json: p.json };
}

const githubHeaders = (token?: string) => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "hn-scout",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/** The webhook URL `setup:telegram` registers, from a production URL with or without a scheme. */
export function webhookUrl(productionUrl: string): string {
  const base = /^https?:\/\//.test(productionUrl) ? productionUrl : `https://${productionUrl}`;
  return `${base.replace(/\/+$/, "")}/eve/v1/telegram`;
}

async function telegram(env: Env, f: Fetch): Promise<Finding[]> {
  const api = (method: string) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
  // A malformed bot token gets a 404, a revoked one a 401.
  const me = judge("Telegram getMe", await probe(f, api("getMe")), "the bot token is not valid");
  if (!me.ok) return [me.finding];
  const info = judge("Telegram getWebhookInfo", await probe(f, api("getWebhookInfo")));
  if (!info.ok) return [info.finding];
  const current = (info.json as { result?: { url?: string } })?.result?.url ?? "";
  // VERCEL_PROJECT_PRODUCTION_URL is set in every Vercel build, previews included.
  const prod = env.VERCEL_PROJECT_PRODUCTION_URL;
  if (!current)
    return [warn("no Telegram webhook is set: run `bun run setup:telegram <production-url>`")];
  if (prod && current !== webhookUrl(prod))
    return [
      warn(
        `the Telegram webhook points at ${current}, not ${webhookUrl(prod)}: run \`bun run setup:telegram https://${prod}\``,
      ),
    ];
  return [];
}

async function redis(env: Env, f: Fetch): Promise<Finding[]> {
  const url = redisUrl(env)?.replace(/\/+$/, "");
  const r = judge(
    "Upstash PING",
    await probe(f, `${url}/ping`, { headers: { authorization: `Bearer ${redisToken(env)}` } }),
  );
  return r.ok ? [] : [r.finding];
}

async function github(config: Config, env: Env, f: Fetch): Promise<Finding[]> {
  const out: Finding[] = [];
  const read = judge(
    "GITHUB_READ_TOKEN",
    await probe(f, "https://api.github.com/user", {
      headers: githubHeaders(config.githubReadToken),
    }),
  );
  if (!read.ok) out.push(read.finding);
  const handle = judge(
    `GITHUB_HANDLE ${config.githubHandle}`,
    await probe(f, `https://api.github.com/users/${encodeURIComponent(config.githubHandle)}`, {
      headers: githubHeaders(config.githubReadToken),
    }),
    "no such GitHub user",
  );
  if (!handle.ok) out.push(handle.finding);
  const issues = env.GITHUB_ISSUES_TOKEN;
  if (issues) {
    // A fine-grained token's permissions can't be read in advance: a missing Issues: write shows up
    // on the first Apply as a 403 (PRD section 6). Only the owner is checked here.
    const me = judge(
      "GITHUB_ISSUES_TOKEN",
      await probe(f, "https://api.github.com/user", { headers: githubHeaders(issues) }),
    );
    if (!me.ok) out.push(me.finding);
    else {
      const login = (me.json as { login?: string })?.login ?? "";
      if (login.toLowerCase() !== config.githubHandle.toLowerCase())
        out.push(
          fail(
            `GITHUB_ISSUES_TOKEN belongs to ${login || "an unknown account"}, not ${config.githubHandle}`,
          ),
        );
    }
  }
  return out;
}

/** Each selected provider's free models listing, and every slot's model in it. */
async function providers(config: Config, env: Env, f: Fetch): Promise<Finding[]> {
  const out: Finding[] = [];
  const bySource = new Map<string, { url: string; key: string; slots: SlotConfig[] }>();
  for (const s of SLOTS) {
    const cfg = config.slots[s];
    // The Gateway gets no live check: OIDC isn't available at build time.
    if (cfg.provider === "gateway") continue;
    const src =
      cfg.provider === "openai"
        ? { url: "https://api.openai.com/v1/models", key: env.OPENAI_API_KEY ?? "" }
        : {
            url: `${(env.OPENAI_COMPATIBLE_BASE_URL ?? "").replace(/\/+$/, "")}/models`,
            key: env.OPENAI_COMPATIBLE_API_KEY ?? "",
          };
    const entry = bySource.get(cfg.provider) ?? { ...src, slots: [] };
    entry.slots.push(cfg);
    bySource.set(cfg.provider, entry);
  }
  for (const [provider, { url, key, slots }] of bySource) {
    const r = judge(
      `${provider} models listing`,
      await probe(f, url, { headers: { authorization: `Bearer ${key}` } }),
    );
    if (!r.ok) {
      out.push(r.finding);
      continue;
    }
    const data = (r.json as { data?: { id?: string }[] })?.data;
    if (!Array.isArray(data)) {
      out.push(warn(`${provider} models listing: no model list in the answer`));
      continue;
    }
    const ids = new Set(data.map((m) => m.id));
    for (const cfg of slots)
      if (!ids.has(cfg.model))
        out.push(fail(`${cfg.slot}: model ${cfg.model} is not in the ${provider} catalog`));
  }
  return out;
}

/** Network checks; run only on a config that passed the static part. */
export async function liveCheck(config: Config, env: Env, f: Fetch = fetch): Promise<Finding[]> {
  const parts = await Promise.all([
    telegram(env, f),
    redis(env, f),
    github(config, env, f),
    providers(config, env, f),
  ]);
  return parts.flat();
}

export async function checkSetup(env: Env = process.env, f: Fetch = fetch): Promise<Finding[]> {
  const { findings, config } = staticCheck(env);
  if (!config || findings.some((x) => x.level === "fail")) return findings;
  return [...findings, ...(await liveCheck(config, env, f))];
}

/**
 * Under `eve dev`, a bad config fails at module load. Elsewhere it stays quiet: the build has
 * already run the check, and a throw at startup on Vercel would fail out of sight.
 */
export function assertSetupAtLoad(env: Env = process.env): void {
  if (env.EVE_DEV !== "1") return;
  const fails = staticCheck(env).findings.filter((x) => x.level === "fail");
  if (fails.length) throw new ConfigError(fails.map((x) => x.message));
}
