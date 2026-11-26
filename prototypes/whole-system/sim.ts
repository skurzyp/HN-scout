// PROTOTYPE, throwaway. Whole-system simulation of HN Scout with a FAKE model (no API key).
// Real: Algolia, HN API, article pages, GitHub (unauthenticated, disk-cached), OSV.
// Fake: the model (keyword scorer behind the real AI SDK providers), Telegram, Upstash (in memory).
// Drives a simulated clock through onboarding, 15-minute ticks, Digests, Reactions, Proposed
// changes, a failed Run, the Cost cap and a provider matrix, and prints state after every action.
//
//   bun sim.ts            # ~3 simulated days ending now; GH_HANDLE=<handle> to change the Owner
import { apply, cancel, costGate, envDefaults, feedbackExamples, local, planTick, propose, react, settings, validateSetting, type Proposal } from "./agent/lib/core";
import { ghLog } from "./agent/lib/github";
import { requests } from "./agent/lib/http";
import { readSlotConfigs, structured, wire } from "./agent/lib/llm";
import { alertCheck, buildProfile, mergedProfile, runDigest, type Ctx } from "./agent/lib/pipeline";
import { Store } from "./agent/lib/store";
import { FakeTelegram, type Item } from "./agent/lib/telegram";
import { z } from "zod";

process.env.SIM_MEMO_OSV = "1"; // identical querybatch bodies are answered from disk after the first
const HANDLE = process.env.GH_HANDLE ?? "skurzyp";
const DAYS = Number(process.env.DAYS ?? 4);
const START = Date.now() - (DAYS + 1) * 86_400_000;
const END = START + DAYS * 86_400_000 + 12 * 3600_000; // stops at noon-ish on the last day, always in the past
let clock = START;
const now = () => clock;
const findings: string[] = [];
const find = (s: string) => {
  findings.push(s);
  console.log(`  ⚠ FINDING: ${s}`);
};
const h = (s: string) => console.log(`\n━━ ${s} ━━`);

// ---------------------------------------------------------------- setup config + startup validation
const ENV = {
  TIME_ZONE: "Europe/Warsaw",
  DIGEST_TIME: "07:00",
  OPENAI_API_KEY: "sk-FAKE-not-a-real-key",
  DAILY_COST_CAP_USD: "0.30",
};
h("Startup validation");
for (const [label, env] of [
  ["default (openai everywhere)", ENV],
  ["openai-compatible, no models", { ...ENV, LLM_PROVIDER: "openai-compatible", OPENAI_COMPATIBLE_BASE_URL: "https://x" }],
  ["deepMatch on OpenRouter model, no context window", { ...ENV, LLM_DEEP_MATCH_PROVIDER: "openai-compatible", LLM_DEEP_MATCH_MODEL: "meta-llama/llama-4:free", OPENAI_COMPATIBLE_BASE_URL: "https://openrouter.ai/api/v1" }],
] as const) {
  const r = readSlotConfigs(env);
  console.log(`  ${label}: ${r.errors.length ? `REFUSES TO START: ${r.errors.join("; ")}` : "starts"}${r.warnings.length ? ` | warn: ${r.warnings.join("; ")}` : ""}`);
}
const { slots } = readSlotConfigs(ENV);
const defaults = envDefaults(ENV);
const store = new Store(now);
const tg = new FakeTelegram(now);
const ctx: Ctx = {
  store,
  tg,
  now,
  slots,
  settings: () => settings(store, defaults),
  handle: HANDLE,
  capUsd: Number(ENV.DAILY_COST_CAP_USD),
  deepCap: 15,
  minPoints: 20,
  log: (s) => console.log(`  ${s}`),
  gate: undefined as never,
};
ctx.gate = costGate(store, now, () => ctx.settings().timeZone, () => ctx.capUsd);

function state(label = "state") {
  const s = settings(store, defaults);
  const l = local(clock, s.timeZone);
  const open = [...store.kv.keys()].filter((k) => k.startsWith("proposal:open:")).map((k) => `${k.slice(14)}=${store.kv.get(k)}`);
  const last = store.kv.get("digest:last") as { date: string; status: string } | undefined;
  console.log(
    `  [${label}] ${l.date} ${l.hhmm} ${s.timeZone} | digest ${s.digestTime}${s._set.length ? ` (set: ${s._set.join(",")})` : ""} | spend today $${(ctx.gate.spent()).toFixed(5)} / $${ctx.capUsd} | last digest ${last ? `${last.date} ${last.status}` : "-"} | open proposals ${open.join(" ") || "-"} | redis cmds ${store.commands} | msgs ${tg.sent.length}`,
  );
}
const lastMsg = () => tg.sent[tg.sent.length - 1];
const show = (m = lastMsg()) => m && console.log(`  ┌ ${m.kind}${m.silent ? " (silent)" : ""} #${m.id}\n${m.text.split("\n").map((l) => `  │ ${l}`).join("\n")}${m.keyboard ? `\n  │ [${m.keyboard.map((r) => r.map((b) => b.text).join(" ")).join("] [")}]` : ""}`);

// ---------------------------------------------------------------- provider matrix
h("Provider matrix: what each strategy puts on the wire (fake transport, no key)");
const tiny = z.object({ scores: z.array(z.object({ id: z.number(), score: z.number(), project: z.string() })) });
for (const provider of ["openai", "gateway", "openai-compatible"] as const) {
  const cfg = { ...slots.filter, provider, model: provider === "gateway" ? "openai/gpt-6-luna" : provider === "openai" ? "gpt-6-luna" : "openai/gpt-6-luna" };
  const n = wire.length;
  await structured(cfg, tiny, "cheap_filter", "sys", '<<DATA>>{"profile":{"projects":[],"interests":"rust","skip":""},"stories":[{"id":1,"text":"Rust 2.0"}]}<<END>>', { canSpend: async () => true, record: async () => {} });
  const b = wire[n].body as Record<string, any>;
  const fmt = b.text?.format ?? b.response_format;
  const effort = b.reasoning ?? b.reasoning_effort ?? b.providerOptions?.openai?.reasoningEffort ?? null;
  const f2 = fmt ?? b.responseFormat;
  console.log(`  ${provider.padEnd(18)} → ${wire[n].url.replace(/^https?:\/\/[^/]+/, "")} | format ${JSON.stringify({ type: f2?.type, strict: f2?.strict ?? f2?.json_schema?.strict ?? b.providerOptions?.openai?.strictJsonSchema, name: f2?.name ?? f2?.json_schema?.name })} | effort ${JSON.stringify(effort)}`);
}
store.commands = 0;

// ---------------------------------------------------------------- onboarding
const tickEvery = 15 * 60_000;
// Start the clock at 20:00 local on day 0.
while (local(clock, defaults.timeZone).hhmm !== "20:00") clock += 60_000;
h("Owner sends /start");
state();
tg.sendMessage("reply", "Building your profile from your repos…");
const built = await buildProfile(ctx);
console.log(`  profile build: ${built.note}`);
console.log(`  GitHub requests (uncached this run): ${requests["api.github.com"] ?? 0}; last rate-limit-remaining: ${ghLog.filter((g) => g.remaining).pop()?.remaining ?? "cached"}`);
const prof = mergedProfile(store);
for (const p of prof.projects) console.log(`   · ${p.name} · ${p.stack.join("/")} · ${p.focus.slice(0, 60)} · deps: ${p.deps.slice(0, 6).join(", ")}${p.deps.length > 6 ? "…" : ""}`);
if (!prof.projects.length) find(`GitHub handle ${HANDLE}: no selectable repos (activeWithinMonths/forks/archived filters), so the Inferred part is empty`);
const base = await alertCheck(ctx, { baseline: true });
console.log(`  baseline alert scan: ${base.note}, ${base.sent} alertable`);
if (tg.sent.find((m) => m.kind === "alert-baseline")) show(tg.sent.find((m) => m.kind === "alert-baseline"));
state();

h("Owner: 'I follow AI agents, Postgres, Rust; skip crypto' → agent builds a Proposed change");
const p1 = propose(store, clock, "stated", { "stated.interests": "AI agents, LLM tooling, Postgres, Rust, TypeScript, developer tools", "stated.skip": "crypto, blockchain, NFT" }) as Proposal;
tg.sendMessage("proposal", `Interests: '' → '${p1.fields["stated.interests"].after}'`, { keyboard: [[{ text: "✅ Apply", callback_data: `p:${p1.id}:apply` }, { text: "✏️ Change", callback_data: `p:${p1.id}:edit` }, { text: "✖️ Cancel", callback_data: `p:${p1.id}:cancel` }]] });
console.log(`  apply → ${JSON.stringify(apply(store, clock, p1.id))}`);
state();

h("Owner tries a 1,600-char Interests field");
console.log(`  propose → ${JSON.stringify(propose(store, clock, "stated", { "stated.interests": "x".repeat(1600) }))}`);

// ---------------------------------------------------------------- the tick loop
const tickLog: Record<string, number> = {};
let failNextDigest = false;
let capDay = -1;
async function tick() {
  const s = ctx.settings();
  const plan = planTick(store, clock, s);
  const before = store.commands;
  const alertsBefore = tg.sent.length;
  if (plan.alerts) await alertCheck(ctx);
  tickLog.alertCmds = (tickLog.alertCmds ?? 0) + (store.commands - before);
  tickLog.ticks = (tickLog.ticks ?? 0) + 1;
  if (tg.sent.length > alertsBefore) show();
  if (plan.rebuild) {
    console.log(`\n  ⟳ ${local(clock, s.timeZone).date} ${local(clock, s.timeZone).hhmm} weekly rebuild: ${(await buildProfile(ctx)).note}`);
  }
  if (plan.digest) {
    h(`Tick ${local(clock, s.timeZone).date} ${local(clock, s.timeZone).hhmm}: ${plan.why.join("; ")}`);
    if (failNextDigest) {
      failNextDigest = false;
      const orig = tg.sendMessage.bind(tg);
      tg.sendMessage = () => {
        tg.sendMessage = orig;
        return null; // Telegram 5xx / network error, once
      };
      console.log("  (injected: Telegram fails this send)");
    }
    const r = await runDigest(ctx);
    console.log(`  run: ${JSON.stringify(r.stats)}`);
    if (r.stats.status !== "failed") show();
    state();
    return r.items;
  }
  return null;
}

const dayIdx = () => Math.floor((clock - START) / 86_400_000);
let reacted = false;
while (clock < END) {
  clock += tickEvery;
  const d = dayIdx();
  // scenario hooks, keyed to simulated day + local time
  const l = local(clock, defaults.timeZone);
  if (d === 2 && l.hhmm === "06:15") {
    h("Scenario: today's first Digest attempt will fail");
    failNextDigest = true;
  }
  if (d === 3 && l.hhmm === "06:15") {
    h("Scenario: Cost cap lowered so it is hit mid-Run");
    ctx.capUsd = ctx.gate.spent() + 0.0012;
    capDay = d;
  }
  const items = await tick();
  if (items?.length && !reacted) {
    reacted = true;
    h("Owner reacts to the first Digest");
    const asItem = (it: Item) => ({ hnId: it.hnId, title: it.title, outputType: it.outputType, target: it.target, why: it.why });
    const [a, b, c] = items;
    if (a) console.log(`  👍 #1 → ${JSON.stringify(react(store, clock, asItem(a), "up"))?.slice(0, 90)}`);
    if (b) {
      react(store, clock, asItem(b), "down");
      console.log(`  👎 #2 then reason 'too generic' → ${react(store, clock, asItem(b), "too_generic")?.reason}`);
      console.log(`  'create issue' on #2 (already 👎) keeps → ${react(store, clock, asItem(b), "issue")?.reaction}`);
    }
    if (c) console.log(`  More like this #3 → ${react(store, clock, asItem(c), "more")?.reaction}`);
    const ex = feedbackExamples(store, clock);
    console.log(`  Feedback examples now: filter ${ex.filter.length} (${ex.filter.map((r) => r.reaction).join(",")}), deep ${ex.deep.length} (${ex.deep.map((r) => r.reaction + (r.reason ? `:${r.reason}` : "")).join(",")})`);

    h("Owner: 'send it at 06:30' → setting Proposed change; meanwhile a stale and an expired case");
    const err = validateSetting("digestTime", "6:30", []);
    console.log(`  validate '6:30' → ${err}`);
    const p2 = propose(store, clock, "setting", { "settings.digestTime": "06:30" }) as Proposal;
    const p3 = propose(store, clock, "stated", { "stated.learn": "Rust async" }) as Proposal;
    // Something else changes stated.learn before the Owner taps Apply on p3:
    const p4 = propose(store, clock, "correction", { [`correction.${prof.projects[0]?.name ?? "x"}.focus`]: "rewriting the matcher" }) as Proposal;
    store.set("profile:stated", { ...(store.get<object>("profile:stated") ?? {}), learn: "Zig" });
    console.log(`  apply digestTime → ${JSON.stringify(apply(store, clock, p2.id))}`);
    const stale = apply(store, clock, p3.id);
    console.log(`  apply stale 'learn' → ${stale.ok ? "ok" : `${stale.reason}, fresh proposal ${(stale as { fresh?: Proposal }).fresh?.id} shows before='${(stale as { fresh?: Proposal }).fresh?.fields["stated.learn"].before}'`}`);
    console.log(`  apply correction → ${JSON.stringify(apply(store, clock, p4.id, () => "an older inferred focus"))}`);
    const p5 = propose(store, clock, "setting", { "settings.alertMinSeverity": "critical" }) as Proposal;
    const p6 = propose(store, clock, "setting", { "settings.alertMinSeverity": "moderate" }) as Proposal;
    console.log(`  older setting proposal after a newer one → ${JSON.stringify(apply(store, clock, p5.id))}`);
    cancel(store, p6.id);
    const p7 = propose(store, clock, "setting", { "settings.timeZone": "America/New_York" }) as Proposal;
    clock += 25 * 3600_000;
    console.log(`  tap Apply 25 h later → ${JSON.stringify(apply(store, clock, p7.id))}`);
    clock -= 25 * 3600_000;
    state();

    h("Owner types /run although today's Digest was sent");
    const again = await runDigest(ctx, { manual: true });
    console.log(`  /run: ${JSON.stringify(again.stats)}`);
    if (again.stats.fresh === 0 || again.stats.sent === 0) find("/run after today's Digest re-runs the pipeline over an already-seen window: it sends a near-empty second Digest and spends again; the PRD leaves this open");
    state();
  }
  if (d === 2 && l.hhmm === "12:00") {
    h("Weekly rebuild forced early, to exercise stale Corrections");
    console.log(`  ${(await buildProfile(ctx)).note}`);
    if (tg.sent.some((m) => m.text.startsWith("Proposed change:"))) show(tg.sent.filter((m) => m.text.startsWith("Proposed change:")).pop());
  }
}

// ---------------------------------------------------------------- report
h("Totals");
const runs = (store.kv.get("runs") as Record<string, unknown>[]) ?? [];
console.log(`  simulated ${DAYS} days, ${tickLog.ticks} ticks, ${runs.length} Runs: ${runs.map((r) => `${r.status}${r.manual ? "(manual)" : ""}`).reverse().join(", ")}`);
const calls = (store.kv.get("calls") as { slot: string; usd: number | null; inTok: number; outTok: number; reasoningTok: number }[]) ?? [];
const bySlot: Record<string, { n: number; usd: number; inTok: number }> = {};
for (const c of calls) {
  const s = (bySlot[c.slot] ??= { n: 0, usd: 0, inTok: 0 });
  s.n++;
  s.usd += c.usd ?? 0;
  s.inTok += c.inTok;
}
console.log(`  model calls (fake tokens ≈ chars/4): ${Object.entries(bySlot).map(([k, v]) => `${k} ${v.n} calls, avg ${Math.round(v.inTok / v.n)} in, $${v.usd.toFixed(4)}`).join(" | ")}`);
const perTick = tickLog.alertCmds / tickLog.ticks;
console.log(`  Redis commands: ${store.commands} total; alert check ${perTick.toFixed(1)}/tick → ${Math.round(perTick * 2976)}/month for alerts alone; by key prefix ${JSON.stringify(store.byPrefix)}`);
console.log(`  real HTTP requests by host (cache misses): ${JSON.stringify(requests)}`);
console.log(`  Telegram: ${tg.sent.length} messages (${Object.entries(tg.sent.reduce<Record<string, number>>((a, m) => ((a[m.kind] = (a[m.kind] ?? 0) + 1), a), {})).map(([k, v]) => `${v} ${k}`).join(", ")}); errors: ${tg.errors.length ? tg.errors.join(" | ") : "none"}`);
for (const e of tg.errors) find(`Telegram would reject: ${e}`);
h("Findings from this run");
for (const f of findings) console.log(`  - ${f}`);
