// PROTOTYPE, throwaway. The Profile builder (section 1), the daily Run (sections 2–5) and the alert
// check (section 8), wired to the Store, the provider layer, the fake Telegram and real free APIs.
import { z } from "zod";
import { apply as _apply, feedbackExamples, local, propose, type Settings, usefulRate } from "./core";
import { watchedDeps, type WatchedDep } from "./deps";
import { listRepos, repoFacts, selectRepos } from "./github";
import { articleText, fetchWindow, topComments } from "./hn";
import { CostCapReached, type SlotConfig, type Slot, structured } from "./llm";
import type { Store } from "./store";
import { digestKeyboard, type FakeTelegram, formatDigest, type Item } from "./telegram";
import { canonicalId, formatAlert, getVuln, meetsThreshold, querybatch, severity, silent } from "./alerts";

export type Ctx = {
  store: Store;
  tg: FakeTelegram;
  now: () => number;
  slots: Record<Slot, SlotConfig>;
  gate: ReturnType<typeof import("./core").costGate>;
  settings: () => Settings;
  handle: string;
  capUsd: number; // mutable in the simulation
  deepCap: number;
  minPoints: number;
  log: (s: string) => void;
};

type Project = { name: string; summary: string; stack: string[]; focus: string; deps: string[] };
const DATA = (o: unknown) => `<<DATA>>${JSON.stringify(o)}<<END>>`;

// ---------------------------------------------------------------- Profile builder
export async function buildProfile(ctx: Ctx): Promise<{ ok: boolean; note: string }> {
  const s = ctx.settings();
  const all = await listRepos(ctx.handle);
  const sel = selectRepos(all, s, ctx.now());
  ctx.log(`profile: ${all.length} repos on GitHub, ${sel.length} selected (${sel.map((r) => r.name).join(", ")})`);
  const projects: Project[] = [];
  const watched: WatchedDep[] = [];
  const conflicts: string[] = [];
  const prevInferred = ctx.store.get<{ projects: Project[] }>("profile:inferred");
  for (const r of sel) {
    const f = await repoFacts(ctx.handle, r);
    const { deps, skipped } = watchedDeps(r.name, f.files);
    watched.push(...deps);
    for (const n of [...f.notes, ...skipped.slice(0, 5)]) ctx.log(`  ${r.name}: ${n}`);
    try {
      const p = await structured(
        ctx.slots.profile,
        z.object({ summary: z.string(), stack: z.array(z.string()), focus: z.string() }),
        "profile_project",
        "Summarise this repo for a developer profile.",
        DATA({ name: r.name, readme: f.readme, languages: f.languages, deps: deps.map((d) => d.name), commits: f.commits }),
        ctx.gate,
      );
      projects.push({ name: r.name, ...p, deps: [...new Set(deps.map((d) => d.name))] });
    } catch (e) {
      if (e instanceof CostCapReached) return { ok: false, note: "cost cap reached mid-rebuild: discarded, current Profile kept" };
      throw e;
    }
    ctx.log(`  ${r.name}: ${f.requests} GitHub requests, ${Object.keys(f.files).length} dependency files, ${deps.length} watched deps`);
  }
  // Corrections: dormant when the repo left the selection; a conflict proposal when inference moved.
  const corr = ctx.store.get<Record<string, { value: string; inferredReplaced?: string; dormant: boolean }>>("profile:corrections") ?? {};
  for (const [key, c] of Object.entries(corr)) {
    const [repo, field] = key.split(":");
    const p = projects.find((x) => x.name === repo);
    c.dormant = !p;
    const inferred = p ? String((p as Record<string, unknown>)[field]) : undefined;
    if (p && c.inferredReplaced !== undefined && inferred !== c.inferredReplaced) conflicts.push(`${repo} ${field}: your correction '${c.value}', newly inferred '${inferred}'`);
  }
  ctx.store.set("profile:corrections", corr);
  ctx.store.set("profile:inferred", { handle: ctx.handle, projects, builtAt: ctx.now(), prev: prevInferred ? prevInferred.projects.length : 0 });
  if (!prevInferred) {
    // PRD: "Digests start at the next digest time after the build". The catch-up rule in planTick
    // would otherwise send one at the next tick, so mark today as done when the build lands after
    // today's digest time.
    const l = local(ctx.now(), s.timeZone);
    if (l.hhmm >= s.digestTime) ctx.store.set("digest:last", { date: l.date, status: "onboarding", attempts: 0 });
  }
  ctx.store.set("deps:watched", watched);
  for (const c of conflicts) {
    const [repo, field] = c.split(" ");
    const p = propose(ctx.store, ctx.now(), "correction_conflict", { [`correction.${repo}.${field.replace(":", "")}`]: undefined });
    if (!("error" in p)) ctx.tg.sendMessage("proposal", `Proposed change: ${c}`, { keyboard: [[{ text: "Keep mine", callback_data: `p:${p.id}:cancel` }, { text: "Use inferred", callback_data: `p:${p.id}:apply` }]] });
  }
  return { ok: true, note: `${projects.length} projects, ${watched.length} watched deps, ${conflicts.length} correction conflicts` };
}

export function mergedProfile(store: Store) {
  const inf = store.get<{ projects: Project[] }>("profile:inferred");
  const corr = store.get<Record<string, { value: string; dormant: boolean }>>("profile:corrections") ?? {};
  const stated = store.get<{ interests?: string; skip?: string; learn?: string }>("profile:stated") ?? {};
  const projects = (inf?.projects ?? []).map((p) => {
    const out = { ...p } as Record<string, unknown>;
    for (const f of ["summary", "stack", "focus"]) if (corr[`${p.name}:${f}`] && !corr[`${p.name}:${f}`].dormant) out[f] = corr[`${p.name}:${f}`].value;
    return out as Project;
  });
  return { projects, interests: stated.interests ?? "", skip: stated.skip ?? "", learn: stated.learn ?? "" };
}

// ---------------------------------------------------------------- daily Run
const FilterOut = z.object({ scores: z.array(z.object({ id: z.number(), score: z.number(), project: z.string() })) });
const DeepOut = z.object({
  verdict: z.enum(["send", "skip"]),
  outputType: z.enum(["improvement", "playground", "tldr", "worth_reading"]).nullable(),
  project: z.string().nullable(),
  interest: z.string().nullable(),
  dependency: z.string().nullable(),
  confidence: z.number(),
  topic: z.string().nullable(),
  body: z.string(),
  why: z.string(),
});

export async function runDigest(ctx: Ctx, opts: { manual?: boolean } = {}) {
  const s = ctx.settings();
  const now = ctx.now();
  const l = local(now, s.timeZone);
  const runId = `run-${now}`;
  ctx.store.set("run:current", { id: runId, startedAt: now, status: "running" });
  const last = ctx.store.get<{ at: number }>("run:lastSuccess");
  const from = Math.floor((last ? Math.max(last.at, now - 30 * 3600_000) : now - 24 * 3600_000) / 1000);
  const fromCapped = Math.min(from, Math.floor((now - 24 * 3600_000) / 1000));
  const t0 = performance.now();
  const stats = { ms: 0, fetched: 0, fresh: 0, filtered: 0, deepRun: 0, deepSkippedByCap: 0, sent: 0, article: {} as Record<string, number>, hnRequests: 0, status: "ok" };
  const footer: string[] = [];
  let items: Item[] = [];
  try {
    if (!(await ctx.gate.canSpend())) {
      stats.status = "capped";
      footer.push(`Daily cost cap ($${ctx.capUsd.toFixed(2)}) was reached before today's Run.`);
    } else {
      const w = await fetchWindow(fromCapped, Math.floor(now / 1000), ctx.minPoints);
      const seen = new Set(ctx.store.smembers("seen"));
      const fresh = w.stories.filter((x) => !seen.has(String(x.id)));
      Object.assign(stats, { fetched: w.stories.length, fresh: fresh.length });
      const profile = mergedProfile(ctx.store);
      const ex = feedbackExamples(ctx.store, now);
      const filter = await structured(
        ctx.slots.filter,
        FilterOut,
        "cheap_filter",
        "Score each story 0-5 for this Owner.",
        DATA({
          profile: { projects: profile.projects.map((p) => ({ name: p.name, terms: `${p.name} ${p.summary} ${p.stack.join(" ")} ${p.deps.join(" ")}` })), interests: `${profile.interests} ${profile.learn}`, skip: profile.skip },
          stories: fresh.map((x) => ({ id: x.id, text: `${x.title} ${x.url ?? ""}` })),
          examples: ex.filter.map((r) => ({ title: r.title, reaction: r.reaction, reason: r.reason })),
        }),
        ctx.gate,
      );
      const top = filter.scores.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, ctx.deepCap);
      stats.filtered = top.length;
      const topIds = new Set(top.map((t) => t.id));
      const below = fresh.filter((x) => !topIds.has(x.id)).map((x) => String(x.id));
      if (below.length) ctx.store.sadd("seen", ...below); // scored out by the Cheap filter: evaluated
      const found: Item[] = [];
      for (const [i, cand] of top.entries()) {
        const st = fresh.find((x) => x.id === cand.id)!;
        // In eve this loop body is one "use step" per Story, so no step nears the 300 s limit.
        const art = await articleText(st.url);
        const com = await topComments(st.id);
        stats.hnRequests += com.requests;
        stats.article[art.status] = (stats.article[art.status] ?? 0) + 1;
        let out: z.infer<typeof DeepOut>;
        try {
          out = await structured(
            ctx.slots.deepMatch,
            DeepOut,
            "deep_match",
            "Decide whether this Story has a real, specific link to a project or a stated interest.",
            DATA({
              profile: { projects: profile.projects, interests: `${profile.interests} ${profile.learn}`, skip: profile.skip },
              story: { id: st.id, title: st.title, text: `${art.text.slice(0, 40_000)}\n\nComments:\n${com.texts.join("\n")}` },
              examples: ex.deep.map((r) => ({ title: r.title, outputType: r.outputType, target: r.target, why: r.why, reaction: r.reaction, reason: r.reason })),
            }),
            ctx.gate,
          );
        } catch (e) {
          if (!(e instanceof CostCapReached)) throw e;
          stats.status = "capped";
          stats.deepSkippedByCap = top.length - i;
          footer.push(`Daily cost cap ($${ctx.capUsd.toFixed(2)}) reached after ${i} of ${top.length} deep matches.`);
          break;
        }
        stats.deepRun++;
        ctx.store.sadd("seen", String(st.id)); // evaluated, whatever the verdict
        if (out.verdict === "send" && out.outputType)
          found.push({ hnId: st.id, title: st.title, url: st.url, outputType: out.outputType, target: out.project ?? out.interest ?? "?", body: out.body, why: out.why, confidence: out.confidence, topic: (out.topic ?? st.title).toLowerCase(), basedOn: art.status === "ok" ? "article" : "discussion" });
      }
      // Same-topic Stories become one Item, then rank by confidence and keep 5.
      const byTopic = new Map<string, Item>();
      for (const it of found) if (!byTopic.has(it.topic) || byTopic.get(it.topic)!.confidence < it.confidence) byTopic.set(it.topic, it);
      items = [...byTopic.values()].sort((a, b) => b.confidence - a.confidence).slice(0, 5);
    }
    if (!mergedProfile(ctx.store).interests) footer.push("Tip: tell me your interests so I can send Worth reading Items.");
    if (l.weekday === "Mon") {
      const u = usefulRate(ctx.store, now - 7 * 86_400_000, now);
      footer.push(`Last week: ${u.useful} of ${u.rated} rated Items useful${Object.keys(u.reasons).length ? ` · 👎: ${Object.entries(u.reasons).map(([k, v]) => `${v} ${k.replace("_", " ")}`).join(", ")}` : ""}`);
    }
    const id = ctx.tg.sendMessage("digest", formatDigest(l.date, items, footer), { keyboard: items.length ? digestKeyboard(items) : undefined });
    if (id === null) throw new Error("Telegram rejected the Digest");
    stats.sent = items.length;
    ctx.store.set(`digest:${l.date}`, { items, messageId: id, sentAt: now, runId });
    ctx.store.set("digest:last", { date: l.date, status: stats.status === "capped" ? "capped" : "sent", attempts: 1 });
    ctx.store.set("run:lastSuccess", { at: now });
  } catch (e) {
    stats.status = "failed";
    const prev = ctx.store.get<{ date: string; attempts: number }>("digest:last");
    ctx.store.set("digest:last", { date: l.date, status: "failed", attempts: prev?.date === l.date ? prev.attempts + 1 : 1 });
    ctx.log(`run failed: ${(e as Error).message}`);
  }
  stats.ms = Math.round(performance.now() - t0);
  ctx.store.set("run:current", { id: runId, startedAt: now, status: stats.status });
  ctx.store.lpushTrim("runs", { runId, manual: !!opts.manual, ...stats, spend: ctx.gate.spent() }, 60);
  return { stats, items };
}

// ---------------------------------------------------------------- alert check
export async function alertCheck(ctx: Ctx, opts: { baseline?: boolean } = {}) {
  const deps = ctx.store.get<WatchedDep[]>("deps:watched") ?? [];
  if (!deps.length) return { sent: 0, note: "no watched deps" };
  const s = ctx.settings();
  const q = await querybatch(deps);
  if (q.status !== 200) return { sent: 0, note: `OSV ${q.status}: fall back to GHSA` };
  const handled = new Set(ctx.store.smembers("alerts:handled"));
  type Hit = { canon: string; vulnId: string; dep: WatchedDep };
  const fresh: Hit[] = [];
  for (const [i, ids] of q.hits) for (const id of ids) fresh.push({ canon: id, vulnId: id, dep: deps[i] });
  // Canonical ids need the full record (aliases), so every not-yet-handled raw id is fetched.
  const byCanon = new Map<string, { v: Awaited<ReturnType<typeof getVuln>>; deps: WatchedDep[] }>();
  let fetched = 0;
  for (const h of fresh) {
    if (handled.has(`raw:${h.vulnId}:${h.dep.repo}`)) continue;
    const v = await getVuln(h.vulnId);
    fetched++;
    if (!v) continue;
    const c = canonicalId(v);
    if (handled.has(`${c}:${h.dep.repo}`)) continue;
    const e = byCanon.get(c) ?? { v, deps: [] };
    e.deps.push(h.dep);
    byCanon.set(c, e);
  }
  const msgs: { text: string; sev: string }[] = [];
  const keys: string[] = [];
  let belowThreshold = 0;
  let unknownPerRecord = 0;
  let unknownPerCluster = 0;
  for (const [c, { v, deps: ds }] of byCanon) {
    let sev = severity(v!);
    if (sev === "UNKNOWN") {
      // PRD reads severity per record; a GO-/PYSEC- record often has none while its GHSA twin does.
      unknownPerRecord++;
      const twin = (v!.aliases ?? []).find((a) => a.startsWith("GHSA-"));
      if (twin && twin !== v!.id) {
        const tv = await getVuln(twin);
        fetched++;
        if (tv) sev = severity(tv);
      }
      if (sev === "UNKNOWN") unknownPerCluster++;
    }
    for (const d of ds) keys.push(`${c}:${d.repo}`, `raw:${v!.id}:${d.repo}`);
    if (!meetsThreshold(sev, s.alertMinSeverity)) {
      belowThreshold++;
      continue;
    }
    msgs.push({ text: formatAlert(v!, sev, ds[0], ds), sev });
  }
  ctx.store.sadd("alerts:handled", ...keys);
  const l = local(ctx.now(), s.timeZone);
  if (opts.baseline && msgs.length) {
    const text = `Baseline: ${msgs.length} existing Advisories in your Watched dependencies\n\n${msgs.map((m) => m.text).join("\n\n")}`;
    const ok = ctx.tg.sendMessage("alert-baseline", text, { silent: silent(l.hhmm, s.digestTime, "HIGH") });
    if (ok === null) ctx.tg.sendMessage("alert-baseline", `Baseline: ${msgs.length} existing Advisories (too many to list; split needed)`, {});
  } else {
    for (const m of msgs.slice(0, 5)) ctx.tg.sendMessage("alert", m.text, { silent: silent(l.hhmm, s.digestTime, m.sev as never) });
    if (msgs.length > 5) ctx.tg.sendMessage("alert-summary", `…and ${msgs.length - 5} more Advisories`, {});
  }
  return { sent: msgs.length, note: `${deps.length} deps, ${q.requests} querybatch, ${fetched} vuln fetches, ${q.paginated} paginated results, ${belowThreshold} below threshold, no severity: ${unknownPerRecord} per record → ${unknownPerCluster} per alias cluster` };
}

export { _apply as applyProposal };
