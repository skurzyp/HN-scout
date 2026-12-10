import { describe, expect, test } from "bun:test";
import { readConfig } from "./config";
import { CostLedger, callCost } from "./cost";
import type { Story } from "./hn";
import { type DeepVerdict, type Item, pickItems, toItem, topCandidates } from "./matching";
import { MemoryKv } from "./store";
import { escapeHtml, formatDigest, MAX_MESSAGE } from "./telegram";

const story = (id: number, points = 50): Story => ({
  id,
  title: `Story ${id}`,
  url: `https://example.com/${id}`,
  points,
  createdAt: 0,
  storyText: null,
});

const item = (hnId: number, topic: string, confidence: number): Item => ({
  hnId,
  title: `T${hnId} <b>`,
  url: `https://example.com/?a=1&b=${hnId}`,
  outputType: "improvement",
  target: "my-app",
  body: "Upgrade x & y",
  why: "uses x",
  confidence,
  topic,
  basedOn: "article",
});

describe("matching", () => {
  test("Cheap filter keeps the top N, drops zeros and invented ids, breaks ties by points", () => {
    const stories = [story(1, 10), story(2, 90), story(3), story(4)];
    const scores = [
      { id: 1, score: 7 },
      { id: 2, score: 7 },
      { id: 3, score: 0 },
      { id: 99, score: 10 },
      { id: 4, score: 5 },
    ];
    expect(topCandidates(stories, scores, 2).map((s) => s.id)).toEqual([2, 1]);
  });

  test("Items without a specific link are dropped", () => {
    const v: DeepVerdict = {
      verdict: "send",
      output_type: "worth_reading",
      project: "none",
      interest: "none",
      specific_link: "",
      topic: "x",
      headline: "h",
      body: "b",
      why: "w",
      confidence: 8,
    };
    expect(toItem(story(1), v, "article")).toBeNull();
    expect(toItem(story(1), { ...v, interest: "local LLMs" }, "article")?.target).toBe(
      "local LLMs",
    );
  });

  test("same-topic Stories become one Item, then the top 5 by confidence", () => {
    const items = [
      item(1, "pg 19", 5),
      item(2, "pg 19", 9),
      ...[3, 4, 5, 6, 7].map((n) => item(n, `t${n}`, n)),
    ];
    const picked = pickItems(items);
    expect(picked).toHaveLength(5);
    expect(picked[0]?.hnId).toBe(2);
    expect(picked.some((i) => i.hnId === 1)).toBe(false);
  });
});

describe("Digest format", () => {
  test("escapes HN titles, model output and URLs", () => {
    const [msg] = formatDigest("HN Scout · Thu 2026-12-10", [item(1, "a", 5)], []);
    expect(msg).toContain("T1 &lt;b&gt;");
    expect(msg).toContain("Upgrade x &amp; y");
    expect(msg).toContain('href="https://example.com/?a=1&amp;b=1"');
    expect(escapeHtml("<a>&")).toBe("&lt;a&gt;&amp;");
  });

  test("an empty Run sends the nothing-today line", () => {
    expect(formatDigest("H", [], [])).toEqual(["<b>H</b>\n\nNothing matched today."]);
  });

  test("long Digests split between Items, never inside one", () => {
    const long = Array.from({ length: 5 }, (_, i) => ({
      ...item(i, `t${i}`, 5),
      body: "x".repeat(1500),
    }));
    const msgs = formatDigest("H", long, ["footer"]);
    expect(msgs.length).toBeGreaterThan(1);
    for (const m of msgs) {
      expect(m.length).toBeLessThanOrEqual(MAX_MESSAGE);
      expect((m.match(/<b>/g) ?? []).length).toBe((m.match(/<\/b>/g) ?? []).length);
    }
  });
});

describe("Cost cap", () => {
  const price = { in: 0.1, cachedIn: 0.01, cacheWrite: 0.125, out: 0.5 };

  test("prices four buckets and counts reasoning once", () => {
    const usd = callCost(
      {
        inputTokens: 4000,
        cachedInputTokens: 1000,
        cacheWriteTokens: 1000,
        outputTokens: 200,
        reasoningTokens: 150,
      },
      price,
    );
    expect(usd).toBeCloseTo((2000 * 0.1 + 1000 * 0.01 + 1000 * 0.125 + 200 * 0.5) / 1e6, 12);
    expect(
      callCost(
        {
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 1,
          reasoningTokens: 0,
        },
        null,
      ),
    ).toBeNull();
  });

  test("refuses once the day's spend reaches the cap, resets the next local day", async () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const ledger = new CostLedger(new MemoryKv(() => now), 0.3, "Europe/Warsaw", () => now);
    await ledger.add(0.2);
    expect(await ledger.canSpend()).toBe(true);
    await ledger.add(0.15); // one call may overshoot
    expect(await ledger.canSpend()).toBe(false);
    now += 12 * 3600_000; // past midnight in Warsaw
    expect(await ledger.canSpend()).toBe(true);
  });

  test("a cap of 0 turns it off", async () => {
    const ledger = new CostLedger(new MemoryKv(), 0, "UTC");
    await ledger.add(100);
    expect(await ledger.canSpend()).toBe(true);
  });
});

describe("Setup config", () => {
  const env = {
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_OWNER_ID: "1",
    OPENAI_API_KEY: "k",
    GITHUB_HANDLE: "someone",
    GITHUB_READ_TOKEN: "g",
    TIME_ZONE: "Europe/Warsaw",
  };

  test("defaults: gpt-6-luna at effort low in every slot, known price", () => {
    const c = readConfig(env);
    expect(c.slots.deepMatch).toMatchObject({
      provider: "openai",
      model: "gpt-6-luna",
      effort: "low",
    });
    expect(c.slots.filter.price?.in).toBe(0.1);
    expect(c).toMatchObject({
      digestTime: "07:00",
      pointsThreshold: 20,
      deepMatchCap: 15,
      costCapUsd: 0.3,
    });
  });

  test("lists every problem at once", () => {
    expect(() => readConfig({ TIME_ZONE: "Mars/Base", DEEP_MATCH_CAP: "0" })).toThrow(
      /TELEGRAM_BOT_TOKEN is required.*OPENAI_API_KEY is required.*TELEGRAM_OWNER_ID is required.*GITHUB_HANDLE is required.*not an IANA time zone.*DEEP_MATCH_CAP/,
    );
  });

  test("_PRICE prices cached input and cache writes at the input rate", () => {
    const c = readConfig({
      ...env,
      LLM_DEEP_MATCH_MODEL: "gpt-x",
      LLM_DEEP_MATCH_PRICE: "0.75/4.50",
    });
    expect(c.slots.deepMatch.price).toEqual({
      in: 0.75,
      cachedIn: 0.75,
      cacheWrite: 0.75,
      out: 4.5,
    });
  });
});
