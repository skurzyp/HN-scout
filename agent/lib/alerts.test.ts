import { describe, expect, test } from "bun:test";
import type { Vuln } from "./advisories";
import { AK, type AlertIo, type AlertRecord, alertFooter, checkAlerts } from "./alerts";
import { readConfig } from "./config";
import type { Hits, Query } from "./osv";
import { queryKey } from "./osv";
import { type Inferred, PK } from "./profile";
import { MemoryKv } from "./store";
import { DAY, HOUR } from "./time";

const config = readConfig({
  TELEGRAM_BOT_TOKEN: "t",
  OPENAI_API_KEY: "k",
  TELEGRAM_OWNER_ID: "1",
  GITHUB_HANDLE: "me",
  GITHUB_READ_TOKEN: "g",
  TIME_ZONE: "UTC",
  DIGEST_TIME: "08:00",
});
const NOON = Date.parse("2026-12-10T12:00:00Z");
const NIGHT = Date.parse("2026-12-10T23:00:00Z");

const inferred: Inferred = {
  handle: "me",
  builtAt: 0,
  projects: [
    {
      name: "app",
      summary: "",
      stack: [],
      focus: "",
      dependencies: [
        { ecosystem: "npm", name: "lodash", version: "4.17.20", source: "package-lock.json" },
        { ecosystem: "npm", name: "local", version: null, source: "package.json" },
      ],
    },
    {
      name: "svc",
      summary: "",
      stack: [],
      focus: "",
      dependencies: [{ ecosystem: "PyPI", name: "urllib3", version: "1.26.0", source: "uv.lock" }],
    },
  ],
};

const VULNS: Record<string, Vuln> = {
  "GHSA-lo": {
    id: "GHSA-lo",
    aliases: ["CVE-1"],
    summary: "Prototype pollution",
    database_specific: { severity: "HIGH" },
    affected: [
      {
        package: { ecosystem: "npm", name: "lodash" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
      },
    ],
  },
  "PYSEC-1": { id: "PYSEC-1", aliases: ["GHSA-ur"] },
  "GHSA-ur": {
    id: "GHSA-ur",
    summary: "Header injection",
    database_specific: { severity: "HIGH" },
  },
  "GHSA-low": { id: "GHSA-low", summary: "Minor", database_specific: { severity: "LOW" } },
  "GHSA-crit": { id: "GHSA-crit", summary: "RCE", database_specific: { severity: "CRITICAL" } },
};

type Sent = { html: string; silent: boolean; replyTo?: string | number };

function fakeIo(state: {
  batch: Record<string, string[]>;
  vulns?: Record<string, Vuln>;
  files?: Record<string, string | null>;
  osvDown?: boolean;
  ghsaDown?: boolean;
}) {
  const sent: Sent[] = [];
  const fetched: string[] = [];
  const io: AlertIo = {
    osvBatch: async (qs: Query[]) => {
      if (state.osvDown) throw new Error("HTTP 503");
      const hits: Hits = new Map();
      for (const q of qs) hits.set(queryKey(q), state.batch[`${q.name}@${q.version}`] ?? []);
      return hits;
    },
    osvVuln: async (id) => {
      fetched.push(id);
      return state.vulns?.[id] ?? VULNS[id] ?? null;
    },
    ghsa: async () => {
      if (state.ghsaDown) throw new Error("GitHub 401");
      return { hits: new Map(), vulns: new Map() };
    },
    repoFile: async (repo, path) => {
      const f = state.files?.[`${repo}/${path}`];
      if (f === undefined) throw new Error("not stubbed"); // a failed re-check keeps the alert
      return f;
    },
    send: async (html, opts) => {
      sent.push({
        html,
        silent: opts.silent ?? false,
        ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      });
      return 100 + sent.length;
    },
    sleep: async () => {},
  };
  return { io, sent, fetched };
}

const records = (store: MemoryKv) => store.hgetall<AlertRecord>(AK.records);

describe("the alert check", () => {
  test("baseline first, nothing twice, then a new alert and a withdrawal reply", async () => {
    const store = new MemoryKv(() => NOON);
    await store.set(PK.inferred, inferred);
    const batch = {
      "lodash@4.17.20": ["GHSA-lo", "GHSA-low"],
      "urllib3@1.26.0": ["PYSEC-1"],
    };

    const first = fakeIo({ batch });
    expect(await checkAlerts(store, config, { now: NOON, io: first.io })).toContain("3 new");
    expect(first.sent).toHaveLength(1);
    const baseline = first.sent[0]?.html ?? "";
    expect(baseline).toContain("Dependency alerts are on</b> for app, svc (2 dependencies)");
    expect(baseline).toContain("2 HIGH");
    expect(baseline).toContain("lodash 4.17.20");
    expect(baseline).not.toContain("GHSA-low");
    // PYSEC-1 has no severity of its own: its GHSA alias was fetched and gave HIGH.
    expect(first.fetched).toContain("GHSA-ur");
    const r = await records(store);
    expect(r["GHSA-lo|app"]).toMatchObject({ status: "sent", via: "baseline", messageId: 101 });
    expect(r["GHSA-ur|svc"]?.aliases.sort()).toEqual(["GHSA-ur", "PYSEC-1"]);
    expect(r["GHSA-low|app"]).toMatchObject({ status: "suppressed", reason: "below threshold" });

    const again = fakeIo({ batch });
    await checkAlerts(store, config, { now: NOON + HOUR, io: again.io });
    expect(again.sent).toEqual([]);
    expect(again.fetched).toEqual([]);

    // GHSA-lo leaves the batch (withdrawn), GHSA-crit arrives: one alert, ringing at night.
    const withdrawn = {
      ...VULNS["GHSA-lo"],
      id: "GHSA-lo",
      withdrawn: "2026-12-10T20:00:00Z",
      details: "Not a real issue.",
    };
    const third = fakeIo({
      batch: { "lodash@4.17.20": ["GHSA-low", "GHSA-crit"], "urllib3@1.26.0": ["PYSEC-1"] },
      vulns: { "GHSA-lo": withdrawn },
      files: {
        "app/package-lock.json": JSON.stringify({
          packages: { "node_modules/lodash": { version: "4.17.20" } },
        }),
      },
    });
    await checkAlerts(store, config, { now: NIGHT, io: third.io });
    expect(third.sent.map((s) => s.html.split("\n")[0])).toEqual([
      "🚨 CRITICAL · <b>lodash 4.17.20</b> (npm)",
      "↩️ Withdrawn on 2026-12-10: GHSA-lo (Not a real issue.)",
    ]);
    expect(third.sent[0]?.silent).toBe(false);
    expect(third.sent[1]).toMatchObject({ replyTo: 101, silent: true });
    expect((await records(store))["GHSA-lo|app"]).toMatchObject({
      missingSince: NIGHT,
      withdrawn: "2026-12-10T20:00:00Z",
    });

    // A checked id is never fetched again while it stays missing.
    const fourth = fakeIo({
      batch: { "lodash@4.17.20": ["GHSA-low", "GHSA-crit"], "urllib3@1.26.0": ["PYSEC-1"] },
    });
    await checkAlerts(store, config, { now: NIGHT + HOUR, io: fourth.io });
    expect(fourth.fetched).toEqual([]);
    expect(fourth.sent).toEqual([]);
  });

  test("the re-check drops a repo that no longer uses a vulnerable version", async () => {
    const store = new MemoryKv(() => NOON);
    await store.set(PK.inferred, inferred);
    await store.sadd(AK.baselined, ["app", "svc"]);
    const x = fakeIo({
      batch: { "lodash@4.17.20": ["GHSA-lo"], "lodash@4.17.21": [] },
      files: {
        "app/package-lock.json": JSON.stringify({
          packages: { "node_modules/lodash": { version: "4.17.21" } },
        }),
      },
    });
    await checkAlerts(store, config, { now: NOON, io: x.io });
    expect(x.sent).toEqual([]);
    expect((await records(store))["GHSA-lo|app"]).toMatchObject({
      status: "suppressed",
      reason: "not affected",
    });
  });

  test("an outage is announced after 6 h, shown in the Digest footer, and its end announced", async () => {
    const store = new MemoryKv(() => NOON);
    await store.set(PK.inferred, inferred);
    await store.sadd(AK.baselined, ["app", "svc"]);
    const down = fakeIo({ batch: {}, osvDown: true, ghsaDown: true });
    await checkAlerts(store, config, { now: NOON, io: down.io });
    await checkAlerts(store, config, { now: NOON + 5 * HOUR, io: down.io });
    expect(down.sent).toEqual([]);
    await checkAlerts(store, config, { now: NOON + 6 * HOUR, io: down.io });
    await checkAlerts(store, config, { now: NOON + 7 * HOUR, io: down.io });
    expect(down.sent.map((s) => s.html)).toEqual([
      "Dependency alerts paused since 12:00: OSV and GitHub Advisories failing (OSV: HTTP 503; GitHub: GitHub 401). Still retrying every 15 min.",
    ]);
    expect(await alertFooter(store, config, NOON + 7 * HOUR)).toEqual([
      "Dependency alerts paused since 12:00.",
    ]);

    // OSV still down, GitHub answers: alerts work again, on the fallback.
    const fallback = fakeIo({ batch: {}, osvDown: true });
    await checkAlerts(store, config, { now: NOON + 8 * HOUR, io: fallback.io });
    expect(fallback.sent.map((s) => s.html)).toEqual([
      "Dependency alerts back (via GitHub); checked everything missed.",
    ]);
    expect(await alertFooter(store, config, NOON + 9 * HOUR)).toEqual([]);
    expect(await alertFooter(store, config, NOON + 8 * HOUR + DAY)).toEqual([
      "Dependency alerts on the GitHub fallback since Dec 10 (OSV: HTTP 503).",
    ]);
    const osvBack = fakeIo({ batch: {} });
    await checkAlerts(store, config, { now: NOON + 2 * DAY, io: osvBack.io });
    expect(await alertFooter(store, config, NOON + 2 * DAY)).toEqual([]);
  });
});
