import { describe, expect, test } from "bun:test";
import { type BuildAttempt, isBuildDue } from "./builds";
import { readConfig } from "./config";
import { parseDeps } from "./deps";
import {
  type Correction,
  correctionKey,
  type Inferred,
  loadProfile,
  PK,
  STATED_MAX,
} from "./profile";
import { applyProposal, cancelProposal, PKEY, propose, proposeConflict } from "./proposals";
import { isRunDue } from "./runs";
import { loadSettings, parseSetting, SETTINGS_KEY } from "./settings";
import { MemoryKv } from "./store";
import { DAY, HOUR } from "./time";

const config = readConfig({
  TELEGRAM_BOT_TOKEN: "t",
  TELEGRAM_OWNER_ID: "1",
  OPENAI_API_KEY: "k",
  GITHUB_HANDLE: "someone",
  GITHUB_READ_TOKEN: "g",
  TIME_ZONE: "Europe/Warsaw",
});
const T0 = Date.parse("2026-12-10T09:00:00Z");
const deps = (now = T0) => ({ now, knownRepos: async () => ["app", "cli", "old"] });

const inferred: Inferred = {
  handle: "someone",
  builtAt: T0,
  projects: [
    {
      name: "app",
      summary: "A fintech tool",
      stack: ["TypeScript"],
      dependencies: [{ ecosystem: "npm", name: "zod", version: "4.0.0", source: "package.json" }],
      focus: "payments",
    },
  ],
};

async function storeWithProfile() {
  const store = new MemoryKv(() => T0);
  await store.set(PK.inferred, inferred);
  return store;
}

describe("Proposed change", () => {
  test("Apply writes the Stated part and logs it", async () => {
    const store = await storeWithProfile();
    const res = await propose(
      store,
      config,
      [{ target: { layer: "stated", field: "interests" }, after: "Rust, databases" }],
      deps(),
    );
    if ("error" in res) throw new Error(res.error);
    const r = await applyProposal(store, config, res.proposal.id, "apply", deps());
    expect(r.result).toBe("applied");
    expect((await loadProfile(store)).stated.interests).toBe("Rust, databases");
    expect(await store.lrange(PK.log, 0, 10)).toHaveLength(1);
    // A second tap finds it closed.
    expect((await applyProposal(store, config, res.proposal.id, "apply", deps())).result).toBe(
      "closed",
    );
  });

  test("over 1,500 characters comes back as an error, never cut off", async () => {
    const store = await storeWithProfile();
    const res = await propose(
      store,
      config,
      [{ target: { layer: "stated", field: "skipTopics" }, after: "x".repeat(STATED_MAX + 1) }],
      deps(),
    );
    expect(res).toEqual({ error: expect.stringMatching(/condense/) });
  });

  test("a changed 'before' offers a fresh proposal instead of writing", async () => {
    const store = await storeWithProfile();
    const res = await propose(
      store,
      config,
      [{ target: { layer: "setting", key: "digestTime" }, after: "08:30" }],
      deps(),
    );
    if ("error" in res) throw new Error(res.error);
    await store.hset(SETTINGS_KEY, "digestTime", "06:00"); // changed meanwhile
    const r = await applyProposal(store, config, res.proposal.id, "apply", deps());
    expect(r.result).toBe("stale");
    if (r.result !== "stale") return;
    expect(r.fresh?.changes[0]?.before).toBe("06:00");
    expect(await store.hgetall(SETTINGS_KEY)).toEqual({ digestTime: "06:00" });
  });

  test("expires after 24 h; a newer one of the same kind supersedes the open one", async () => {
    const store = await storeWithProfile();
    const a = await propose(
      store,
      config,
      [{ target: { layer: "setting", key: "digestTime" }, after: "08:30" }],
      deps(),
    );
    const b = await propose(
      store,
      config,
      [{ target: { layer: "setting", key: "timeZone" }, after: "Asia/Tokyo" }],
      deps(),
    );
    if ("error" in a || "error" in b) throw new Error("propose failed");
    expect(b.replaced?.id).toBe(a.proposal.id);
    expect((await applyProposal(store, config, a.proposal.id, "apply", deps())).result).toBe(
      "closed",
    );
    const late = await applyProposal(store, config, b.proposal.id, "apply", deps(T0 + DAY));
    expect(late.result).toBe("expired");
  });

  test("repo selection: unknown repos are refused, Apply asks for a rebuild, reset removes", async () => {
    const store = await storeWithProfile();
    const bad = await propose(
      store,
      config,
      [{ target: { layer: "setting", key: "exclude" }, after: ["nope"] }],
      deps(),
    );
    expect(bad).toEqual({ error: expect.stringMatching(/nope/) });
    const ok = await propose(
      store,
      config,
      [{ target: { layer: "setting", key: "exclude" }, after: ["old"] }],
      deps(),
    );
    if ("error" in ok) throw new Error(ok.error);
    const r = await applyProposal(store, config, ok.proposal.id, "apply", deps());
    expect(r).toMatchObject({ result: "applied", rebuild: true });
    const reset = await propose(
      store,
      config,
      [{ target: { layer: "setting", key: "exclude" }, after: null }],
      deps(),
    );
    if ("error" in reset) throw new Error(reset.error);
    await applyProposal(store, config, reset.proposal.id, "apply", deps());
    expect(await store.hgetall(SETTINGS_KEY)).toEqual({});
  });

  test("Cancel closes it", async () => {
    const store = await storeWithProfile();
    const res = await propose(
      store,
      config,
      [{ target: { layer: "stated", field: "interests" }, after: "Go" }],
      deps(),
    );
    if ("error" in res) throw new Error(res.error);
    expect((await cancelProposal(store, res.proposal.id, T0)).result).toBe("cancelled");
    expect(await store.get(PKEY.open("stated"))).toBeNull();
  });
});

describe("Corrections", () => {
  test("win over inferred values and remember the value they replaced", async () => {
    const store = await storeWithProfile();
    const res = await propose(
      store,
      config,
      [
        {
          target: { layer: "correction", repo: "app", field: "summary" },
          after: "A hobby game",
        },
      ],
      deps(),
    );
    if ("error" in res) throw new Error(res.error);
    await applyProposal(store, config, res.proposal.id, "apply", deps());
    const p = await loadProfile(store);
    expect(p.projects[0]).toMatchObject({ summary: "A hobby game", corrected: ["summary"] });
    const c = (await store.hgetall<Correction>(PK.corrections))[correctionKey("app", "summary")];
    expect(c?.inferredValue).toBe("A fintech tool");
  });

  test("dormant Corrections are hidden; Keep mine records the new inferred value", async () => {
    const store = await storeWithProfile();
    const c: Correction = {
      repo: "app",
      field: "focus",
      value: "game loop",
      inferredValue: "payments",
      dormant: true,
      createdAt: T0,
    };
    await store.hset(PK.corrections, correctionKey("app", "focus"), c);
    expect((await loadProfile(store)).projects[0]?.focus).toBe("payments");

    await store.hset(PK.corrections, correctionKey("app", "focus"), { ...c, dormant: false });
    const { proposal } = await proposeConflict(store, { ...c, dormant: false }, "checkout", T0);
    const r = await applyProposal(store, config, proposal.id, "keep", deps());
    expect(r.result).toBe("applied");
    const kept = (await store.hgetall<Correction>(PK.corrections))[correctionKey("app", "focus")];
    expect(kept).toMatchObject({ value: "game loop", inferredValue: "checkout" });
  });

  test("Use inferred removes the Correction", async () => {
    const store = await storeWithProfile();
    const c: Correction = {
      repo: "app",
      field: "focus",
      value: "game loop",
      inferredValue: "payments",
      dormant: false,
      createdAt: T0,
    };
    await store.hset(PK.corrections, correctionKey("app", "focus"), c);
    const { proposal } = await proposeConflict(store, c, "checkout", T0);
    await applyProposal(store, config, proposal.id, "apply", deps());
    expect(await store.hgetall(PK.corrections)).toEqual({});
  });
});

describe("Runtime settings", () => {
  test("validated from text; values set by the Owner win over env defaults", async () => {
    expect(parseSetting("digestTime", "7:00")).toHaveProperty("error");
    expect(parseSetting("timeZone", "Mars/Base")).toHaveProperty("error");
    expect(parseSetting("repos", "all")).toEqual({ value: "all" });
    expect(parseSetting("exclude", "a, b")).toEqual({ value: ["a", "b"] });
    const store = new MemoryKv();
    await store.hset(SETTINGS_KEY, "digestTime", "08:30");
    const eff = await loadSettings(store, config.defaults);
    expect(eff.values).toMatchObject({ digestTime: "08:30", timeZone: "Europe/Warsaw" });
    expect(eff.setByOwner).toEqual(["digestTime"]);
  });
});

describe("Due rules", () => {
  test("ticks skip the Digest until the first Profile build", () => {
    const due = isRunDue({
      now: T0,
      timeZone: "Europe/Warsaw",
      digestTime: "07:00",
      profileReady: false,
      lastSentAt: null,
      attempts: [],
    });
    expect(due).toEqual({ due: false, reason: "no Profile yet" });
  });

  test("weekly rebuild: 7 days from the stored instant, from 03:00, 3 attempts a day", () => {
    const tz = "Europe/Warsaw";
    const built = T0 - 7 * DAY;
    const at3 = Date.parse("2026-12-10T02:15:00Z"); // 03:15 in Warsaw
    expect(isBuildDue({ now: T0, timeZone: tz, lastBuiltAt: T0 - DAY, attempts: [] }).due).toBe(
      false,
    );
    expect(
      isBuildDue({ now: at3 - HOUR, timeZone: tz, lastBuiltAt: built - DAY, attempts: [] }).due,
    ).toBe(false);
    expect(isBuildDue({ now: at3, timeZone: tz, lastBuiltAt: built - DAY, attempts: [] }).due).toBe(
      true,
    );
    const failed = (n: number): BuildAttempt[] =>
      Array.from({ length: n }, (_, i) => ({
        buildId: `b${i}`,
        at: at3,
        reason: "weekly",
        outcome: "failed",
      }));
    expect(isBuildDue({ now: T0, timeZone: tz, lastBuiltAt: built, attempts: failed(2) }).due).toBe(
      true,
    );
    expect(isBuildDue({ now: T0, timeZone: tz, lastBuiltAt: built, attempts: failed(3) }).due).toBe(
      false,
    );
    const capped: BuildAttempt[] = [{ buildId: "c", at: at3, reason: "weekly", outcome: "capped" }];
    expect(isBuildDue({ now: T0, timeZone: tz, lastBuiltAt: built, attempts: capped }).due).toBe(
      false,
    );
  });
});

describe("Dependencies", () => {
  test("exact versions from a lockfile next to the manifest, else the range minimum", () => {
    const d = parseDeps({
      "package.json": JSON.stringify({ dependencies: { zod: "^4.0.0", ai: "~7.1.0" } }),
      "package-lock.json": JSON.stringify({
        packages: { "node_modules/zod": { version: "4.6.7" } },
      }),
      "requirements.txt": "requests==2.32.0\n# comment\nflask>=3.0\n",
      "go.mod":
        "module x\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v0.1.0 // indirect\n)\n",
    });
    const label = d.map((x) => `${x.ecosystem}:${x.name}@${x.version}`).sort();
    expect(label).toEqual([
      "Go:github.com/a/b@1.2.3",
      "PyPI:flask@3.0",
      "PyPI:requests@2.32.0",
      "npm:ai@7.1.0",
      "npm:zod@4.6.7",
    ]);
  });
});
