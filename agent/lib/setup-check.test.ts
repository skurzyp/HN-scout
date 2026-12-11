import { describe, expect, test } from "bun:test";
import { readConfig } from "./config";
import { assertSetupAtLoad, checkSetup, liveCheck, staticCheck, webhookUrl } from "./setup-check";

const env = {
  TELEGRAM_BOT_TOKEN: "123:abc",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "s",
  TELEGRAM_OWNER_ID: "1",
  GITHUB_HANDLE: "Someone",
  GITHUB_READ_TOKEN: "g",
  GITHUB_ISSUES_TOKEN: "i",
  UPSTASH_REDIS_REST_URL: "https://redis.invalid",
  UPSTASH_REDIS_REST_TOKEN: "r",
  OPENAI_API_KEY: "o",
  TIME_ZONE: "Europe/Warsaw",
  VERCEL_PROJECT_PRODUCTION_URL: "hn-scout.vercel.app",
};

type Route = { status: number; body?: unknown } | "down";

/** A fake fetch: the first route whose key the URL contains answers; every call is recorded. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    calls.push({ url, auth });
    const key = Object.keys(routes).find((k) => url.includes(k));
    const r = key ? routes[key] : { status: 404 };
    if (r === "down" || r === undefined) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  };
  return { f, calls };
}

const healthy = (): Record<string, Route> => ({
  "/getMe": { status: 200, body: { ok: true, result: {} } },
  "/getWebhookInfo": {
    status: 200,
    body: { ok: true, result: { url: "https://hn-scout.vercel.app/eve/v1/telegram" } },
  },
  "redis.invalid/ping": { status: 200, body: { result: "PONG" } },
  "api.github.com/users/Someone": { status: 200, body: { login: "Someone" } },
  "api.github.com/user": { status: 200, body: { login: "someone" } },
  "api.openai.com/v1/models": { status: 200, body: { data: [{ id: "gpt-6-luna" }] } },
});

const messages = (fs: { message: string }[]) => fs.map((f) => f.message).join("\n");

describe("static check", () => {
  test("a complete env passes with no failures", () => {
    const { findings, config } = staticCheck(env);
    expect(config).not.toBeNull();
    expect(findings.filter((f) => f.level === "fail")).toEqual([]);
  });

  test("collects every problem, including the vars readConfig doesn't read", () => {
    const { findings, config } = staticCheck({
      ...env,
      TELEGRAM_WEBHOOK_SECRET_TOKEN: "",
      UPSTASH_REDIS_REST_TOKEN: "",
      TIME_ZONE: "Mars/Olympus",
      DIGEST_TIME: "7am",
      DEEP_MATCH_CAP: "-1",
      INCLUDE_FORKS: "maybe",
      ALERT_MIN_SEVERITY: "medium",
      LLM_FILTER_PRICE: "cheap",
    });
    expect(config).toBeNull();
    const text = messages(findings);
    for (const needle of [
      "TELEGRAM_WEBHOOK_SECRET_TOKEN",
      "UPSTASH_REDIS_REST_URL",
      "TIME_ZONE",
      "DIGEST_TIME",
      "DEEP_MATCH_CAP",
      "includeForks",
      "alertMinSeverity",
      "LLM_FILTER_PRICE",
    ])
      expect(text).toContain(needle);
  });

  test("the Marketplace's KV_REST_API_* names satisfy the Redis requirement", () => {
    const { UPSTASH_REDIS_REST_URL: _u, UPSTASH_REDIS_REST_TOKEN: _t, ...rest } = env;
    const { findings } = staticCheck({ ...rest, KV_REST_API_URL: "u", KV_REST_API_TOKEN: "t" });
    expect(messages(findings)).not.toContain("UPSTASH");
  });

  test("warns on unpriced slots and a missing issues token", () => {
    const { findings } = staticCheck({
      ...env,
      GITHUB_ISSUES_TOKEN: "",
      LLM_DEEP_MATCH_MODEL: "some-new-model",
    });
    const warns = findings.filter((f) => f.level === "warn");
    expect(messages(warns)).toContain("no known price for deepMatch");
    expect(messages(warns)).toContain("Issue button is hidden");
    expect(findings.some((f) => f.level === "fail")).toBe(false);
  });

  test("a blank DAILY_COST_CAP_USD keeps the default cap instead of turning it off", () => {
    expect(readConfig({ ...env, DAILY_COST_CAP_USD: "" }).costCapUsd).toBe(0.3);
    expect(readConfig({ ...env, DAILY_COST_CAP_USD: "0" }).costCapUsd).toBe(0);
  });
});

describe("live check", () => {
  const config = readConfig(env);

  test("a healthy setup has no findings, and each service gets its own credential", async () => {
    const { f, calls } = fakeFetch(healthy());
    expect(await liveCheck(config, env, f)).toEqual([]);
    const auth = (part: string) => calls.filter((c) => c.url.includes(part)).map((c) => c.auth);
    expect(auth("redis.invalid")).toEqual(["Bearer r"]);
    expect(auth("api.openai.com")).toEqual(["Bearer o"]);
    expect(auth("api.github.com/user")).toEqual(expect.arrayContaining(["Bearer g", "Bearer i"]));
  });

  test("a 401 fails, an unreachable service only warns", async () => {
    const { f } = fakeFetch({
      ...healthy(),
      "/getMe": { status: 401 },
      "redis.invalid/ping": "down",
    });
    const findings = await liveCheck(config, env, f);
    expect(findings).toContainEqual({
      level: "fail",
      message: "Telegram getMe: rejected the credentials (401)",
    });
    expect(findings).toContainEqual({
      level: "warn",
      message: "Upstash PING: could not be reached (TypeError)",
    });
  });

  test("an unknown handle fails", async () => {
    const { f } = fakeFetch({ ...healthy(), "api.github.com/users/Someone": { status: 404 } });
    expect(messages(await liveCheck(config, env, f))).toContain("no such GitHub user");
  });

  test("an issues token owned by another account fails", async () => {
    const routes = healthy();
    const { f } = fakeFetch(routes);
    const other = async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      if (url.endsWith("api.github.com/user") && auth === "Bearer i")
        return new Response(JSON.stringify({ login: "intruder" }), { status: 200 });
      return f(url, init);
    };
    const findings = await liveCheck(config, env, other);
    expect(findings).toEqual([
      { level: "fail", message: "GITHUB_ISSUES_TOKEN belongs to intruder, not Someone" },
    ]);
  });

  test("a model missing from the provider's catalog fails, per slot", async () => {
    const { f } = fakeFetch({
      ...healthy(),
      "api.openai.com/v1/models": { status: 200, body: { data: [{ id: "gpt-5.4-mini" }] } },
    });
    const findings = await liveCheck(config, env, f);
    expect(findings.filter((x) => x.level === "fail")).toHaveLength(4);
    expect(messages(findings)).toContain("filter: model gpt-6-luna is not in the openai catalog");
  });

  test("OpenAI-compatible is listed at its base URL, and the Gateway is never called", async () => {
    const mixed = {
      ...env,
      LLM_PROVIDER: "gateway",
      VERCEL: "1",
      LLM_FILTER_PROVIDER: "openai-compatible",
      LLM_FILTER_MODEL: "zai-org/GLM-5.3-Flash",
      OPENAI_COMPATIBLE_BASE_URL: "https://compat.invalid/v1/",
      OPENAI_COMPATIBLE_API_KEY: "c",
    };
    const { f, calls } = fakeFetch({
      ...healthy(),
      "compat.invalid/v1/models": {
        status: 200,
        body: { data: [{ id: "zai-org/GLM-5.3-Flash" }] },
      },
    });
    expect(await liveCheck(readConfig(mixed), mixed, f)).toEqual([]);
    expect(calls.map((c) => c.url)).toContain("https://compat.invalid/v1/models");
    expect(calls.some((c) => c.url.includes("openai.com") || c.url.includes("gateway"))).toBe(
      false,
    );
  });

  test("a webhook on another URL, or none, only warns", async () => {
    const { f } = fakeFetch({
      ...healthy(),
      "/getWebhookInfo": {
        status: 200,
        body: {
          ok: true,
          result: { url: "https://hn-scout-abc123xyz-me.vercel.app/eve/v1/telegram" },
        },
      },
    });
    const [finding] = await liveCheck(config, env, f);
    expect(finding?.level).toBe("warn");
    expect(finding?.message).toContain("setup:telegram https://hn-scout.vercel.app");

    const none = fakeFetch({
      ...healthy(),
      "/getWebhookInfo": { status: 200, body: { ok: true, result: { url: "" } } },
    });
    expect(messages(await liveCheck(config, env, none.f))).toContain("no Telegram webhook is set");
  });
});

describe("checkSetup", () => {
  test("skips the network when the static part fails", async () => {
    const { f, calls } = fakeFetch(healthy());
    const findings = await checkSetup({ ...env, GITHUB_READ_TOKEN: "" }, f);
    expect(messages(findings)).toContain("GITHUB_READ_TOKEN is required");
    expect(calls).toEqual([]);
  });
});

describe("assertSetupAtLoad", () => {
  test("throws under eve dev only", () => {
    const bad = { ...env, TIME_ZONE: "" };
    expect(() => assertSetupAtLoad(bad)).not.toThrow();
    expect(() => assertSetupAtLoad({ ...bad, EVE_DEV: "1" })).toThrow(/TIME_ZONE is required/);
    expect(() => assertSetupAtLoad({ ...env, EVE_DEV: "1" })).not.toThrow();
  });
});

test("webhookUrl takes the production URL with or without a scheme", () => {
  expect(webhookUrl("hn-scout.vercel.app")).toBe("https://hn-scout.vercel.app/eve/v1/telegram");
  expect(webhookUrl("https://hn-scout.vercel.app/")).toBe(
    "https://hn-scout.vercel.app/eve/v1/telegram",
  );
});
