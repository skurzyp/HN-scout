// The Urgent alert check (PRD section 8, ADR 0001): each tick re-queries every Watched dependency,
// alerts only (canonical id, repo) keys never handled before, sends one baseline message for newly
// watched repos, at most 5 alerts after it, replies to withdrawals, and keeps the outage state.
// Plain code inside the tick handler, sent through the Bot API: no workflow, no agent (ADR 0005).
import {
  alertable,
  alertKey,
  clusterSeverity,
  clusterVulns,
  type Finding,
  fixedVersion,
  formatAlert,
  formatBaseline,
  formatSummary,
  type Hit,
  isQuiet,
  missingSeverityAliases,
  planSends,
  type Severity,
  silentFor,
  summaryOf,
  type Vuln,
  withdrawalText,
} from "./advisories";
import type { Config } from "./config";
import { versionIn } from "./deps";
import { fetchRepoFile } from "./github";
import { ghsaQuery, type Hits, osvQueryBatch, osvVuln, type Query, queryKey } from "./osv";
import { type Inferred, PK } from "./profile";
import type { Kv } from "./store";
import { escapeHtml, type SendOptions, sendHtml } from "./telegram";
import { DAY, HOUR, localDate, localTime, MINUTE } from "./time";

export const AK = {
  /** Hash of Alert records, field `<canonical id>|<repo>`, kept forever. */
  records: "alerts:records",
  /** Set of repos whose first scan (the baseline) is done. */
  baselined: "alerts:baselined",
  lastOk: "alerts:lastOk",
  osvFailingSince: "alerts:osvFailingSince",
  outage: "alerts:outage",
  /** Held while a check runs, so a doubled tick can't send twice. */
  lock: "alerts:lock",
};

export type AlertRecord = {
  canonical: string;
  /** Every id of the cluster when it was handled, the canonical one included. */
  aliases: string[];
  repo: string;
  status: "sent" | "suppressed";
  /** Which message it went out in (sent), or why it did not (suppressed). */
  via?: "alert" | "baseline" | "summary";
  reason?: "below threshold" | "not affected";
  severity: Severity;
  messageId?: number;
  at: number;
  missingSince?: number;
  withdrawalCheckedAt?: number;
  withdrawn?: string;
};

/** The last successful check (or, before the first one, the first check that counted). */
export type LastCheck = { at: number; source?: Source; error?: string };
type Source = "OSV" | "GitHub";
type Outage = { at: number; since: number };
type Fallback = { at: number; error: string };

export const OUTAGE_AFTER = 6 * HOUR;
export const FALLBACK_FOOTER_AFTER = DAY;
const SEND_GAP_MS = 1100; // Telegram allows about one message per second per chat

/** Everything the check reaches outside Upstash, so a test can stand in for it. */
export type AlertIo = {
  osvBatch: (queries: Query[]) => Promise<Hits>;
  osvVuln: (id: string) => Promise<Vuln | null>;
  ghsa: (queries: Query[]) => Promise<{ hits: Hits; vulns: Map<string, Vuln> }>;
  repoFile: (repo: string, path: string) => Promise<string | null>;
  send: (html: string, opts: SendOptions) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
};

export function realIo(config: Config): AlertIo {
  return {
    osvBatch: osvQueryBatch,
    osvVuln,
    ghsa: (q) => ghsaQuery(q, config.githubReadToken),
    repoFile: (repo, path) =>
      fetchRepoFile(config.githubHandle, repo, path, config.githubReadToken),
    send: sendHtml,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** The Watched dependencies: each selected repo's direct dependencies with a known version. */
export function watchedDeps(inferred: Inferred | null): Hit[] {
  return (inferred?.projects ?? []).flatMap((p) =>
    p.dependencies.flatMap((d) =>
      d.version ? [{ repo: p.name, dep: { ...d, version: d.version } }] : [],
    ),
  );
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const unique = <T>(xs: T[]) => [...new Set(xs)];

async function mapLimit<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker));
  return out;
}

const toQuery = (h: Hit): Query => ({
  ecosystem: h.dep.ecosystem,
  name: h.dep.name,
  version: h.dep.version,
});

/** "03:15" today, else "Dec 9 03:15", in the Owner's time zone. */
function clock(at: number, now: number, timeZone: string): string {
  const t = localTime(at, timeZone).hhmm;
  return localDate(at, timeZone) === localDate(now, timeZone)
    ? t
    : `${dayLabel(at, timeZone)} ${t}`;
}
const dayLabel = (at: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone }).format(at);

/** One alert check. Returns a line for the tick's log; never throws for a source or check failure. */
export async function checkAlerts(
  store: Kv,
  config: Config,
  opts: { now?: number; io?: AlertIo } = {},
): Promise<string> {
  const now = opts.now ?? Date.now();
  const io = opts.io ?? realIo(config);
  const watched = watchedDeps(await store.get<Inferred>(PK.inferred));
  // Ticks before the first Watched dependencies exist don't count toward an outage.
  if (!watched.length) return "alerts: no Watched dependencies yet";
  if (!(await store.set(AK.lock, now, { nx: true, px: 5 * MINUTE })))
    return "alerts: a check is in progress";
  const quiet = isQuiet(localTime(now, config.timeZone).hhmm, config.digestTime);
  try {
    return await runCheck({ store, config, now, io, quiet }, watched);
  } catch (e) {
    // A bug in the check counts toward the outage notice as much as both sources being down.
    await checkFailed({ store, config, now, io, quiet }, `check failed: ${errText(e)}`, false);
    return `alerts: failed (${errText(e)})`;
  } finally {
    await store.del(AK.lock);
  }
}

type Ctx = { store: Kv; config: Config; now: number; io: AlertIo; quiet: boolean };

async function runCheck(ctx: Ctx, watched: Hit[]): Promise<string> {
  const { store, config, now, io, quiet } = ctx;
  const min = config.settings.alertMinSeverity;
  const queries = [...new Map(watched.map((w) => [queryKey(toQuery(w)), toQuery(w)])).values()];

  let source: Source = "OSV";
  let hits: Hits;
  let osvError: string | undefined;
  const cache = new Map<string, Vuln>();
  try {
    hits = await io.osvBatch(queries);
  } catch (e) {
    osvError = errText(e);
    try {
      const g = await io.ghsa(queries);
      hits = g.hits;
      for (const [id, v] of g.vulns) cache.set(id, v);
      source = "GitHub";
    } catch (e2) {
      await checkFailed(ctx, `OSV: ${osvError}; GitHub: ${errText(e2)}`, true);
      return "alerts: OSV and GitHub Advisories both failed";
    }
  }

  const records = await store.hgetall<AlertRecord>(AK.records);
  const repos = unique(watched.map((w) => w.repo));
  const flags = await store.smismember(AK.baselined, repos);
  const fresh = new Set(repos.filter((_, i) => !flags[i]));

  // Compare the returned ids with those already handled: every id and alias of a repo's records.
  const known = new Map<string, Set<string>>();
  for (const r of Object.values(records)) {
    const s = known.get(r.repo) ?? new Set<string>();
    for (const id of [r.canonical, ...r.aliases]) s.add(id);
    known.set(r.repo, s);
  }
  const seen = new Map<string, Set<string>>();
  const newHits = new Map<string, Hit[]>();
  for (const w of watched) {
    for (const id of hits.get(queryKey(toQuery(w))) ?? []) {
      const s = seen.get(w.repo) ?? new Set<string>();
      s.add(id);
      seen.set(w.repo, s);
      if (!known.get(w.repo)?.has(id)) newHits.set(id, [...(newHits.get(id) ?? []), w]);
    }
  }

  const { findings, recordsOf } = await buildFindings(ctx, records, newHits, cache, source);
  const record = async (
    f: Finding,
    hs: Hit[],
    fields: Pick<AlertRecord, "status"> & Partial<AlertRecord>,
  ) => {
    for (const repo of unique(hs.map((h) => h.repo)))
      await store.hset(AK.records, alertKey(f.canonical, repo), {
        canonical: f.canonical,
        aliases: f.ids,
        repo,
        severity: f.severity,
        at: now,
        ...fields,
      } satisfies AlertRecord);
  };

  // LOW and MODERATE are recorded as handled and appear nowhere.
  for (const f of findings.filter((x) => !alertable(x.severity, min)))
    await record(f, f.hits, { status: "suppressed", reason: "below threshold" });
  const checked = await recheck(
    findings.filter((x) => alertable(x.severity, min)),
    io,
    (f, dropped) => record(f, dropped, { status: "suppressed", reason: "not affected" }),
  );

  // A newly watched repo's first findings go into its baseline; the rest are ordinary alerts.
  const withHits = (f: Finding, hs: Hit[]): Finding => ({
    ...f,
    hits: hs,
    fix: fixedVersion(recordsOf.get(f.canonical) ?? [], (hs[0] as Hit).dep),
  });
  const baseline: Finding[] = [];
  const regular: Finding[] = [];
  for (const f of checked) {
    const b = f.hits.filter((h) => fresh.has(h.repo));
    const r = f.hits.filter((h) => !fresh.has(h.repo));
    if (b.length) baseline.push(withHits(f, b));
    if (r.length) regular.push(withHits(f, r));
  }

  let sent = 0;
  const send = async (html: string, opts: SendOptions) => {
    if (sent++) await io.sleep(SEND_GAP_MS);
    return io.send(html, opts);
  };
  if (fresh.size) {
    const freshRepos = repos.filter((r) => fresh.has(r));
    const text = formatBaseline(baseline, {
      repos: freshRepos,
      watched: watched.filter((w) => fresh.has(w.repo)).length,
      min,
    });
    const silent = quiet && baseline.every((f) => silentFor(f.severity, true));
    const messageId = await send(text, { silent });
    for (const f of baseline)
      await record(f, f.hits, { status: "sent", via: "baseline", messageId });
    await store.sadd(AK.baselined, freshRepos);
  }
  const plan = planSends(regular);
  for (const f of plan.single) {
    const messageId = await send(formatAlert(f), { silent: silentFor(f.severity, quiet) });
    await record(f, f.hits, { status: "sent", via: "alert", messageId });
  }
  if (plan.folded.length) {
    const silent = quiet && plan.folded.every((f) => silentFor(f.severity, true));
    const messageId = await send(formatSummary(plan.folded), { silent });
    for (const f of plan.folded)
      await record(f, f.hits, { status: "sent", via: "summary", messageId });
  }

  // The GitHub fallback returns GHSA ids only, so a missing OSV id means nothing on it.
  const withdrawn = source === "OSV" ? await checkWithdrawals(ctx, records, seen, send) : 0;
  await checkSucceeded(ctx, source, osvError);
  return `alerts: via ${source}, ${queries.length} deps, ${findings.length} new Advisories, ${sent} messages${withdrawn ? `, ${withdrawn} withdrawn` : ""}`;
}

/** Full records for the new ids, grouped by alias cluster, minus (canonical, repo) keys handled. */
async function buildFindings(
  ctx: Ctx,
  records: Record<string, AlertRecord>,
  newHits: Map<string, Hit[]>,
  cache: Map<string, Vuln>,
  source: Source,
): Promise<{ findings: Finding[]; recordsOf: Map<string, Vuln[]> }> {
  const recordsOf = new Map<string, Vuln[]>();
  if (!newHits.size) return { findings: [], recordsOf };
  const fetch = async (id: string) =>
    cache.get(id) ??
    (await ctx.io.osvVuln(id).catch((e) => {
      // Left unhandled: the id is new again on the next tick.
      console.error(`[alerts] could not fetch ${id}: ${errText(e)}`);
      return null;
    }));
  const vulns = (await mapLimit([...newHits.keys()], 8, fetch)).filter((v): v is Vuln => !!v);
  let clusters = clusterVulns(vulns);
  // A GO or PYSEC record without a severity: fetch its GHSA alias, which usually has one.
  const extra = unique(clusters.flatMap((c) => missingSeverityAliases(c.records)));
  if (source === "OSV" && extra.length) {
    const more = (await mapLimit(extra, 8, fetch)).filter((v): v is Vuln => !!v);
    if (more.length) clusters = clusterVulns([...vulns, ...more]);
  }

  const findings: Finding[] = [];
  for (const c of clusters) {
    recordsOf.set(c.canonical, c.records);
    const all = c.ids.flatMap((id) => newHits.get(id) ?? []);
    const hs = [...new Map(all.map((h) => [`${h.repo}\u0000${queryKey(toQuery(h))}`, h])).values()];
    // A new alias of an Advisory already handled for this repo: remember the id, send nothing.
    for (const repo of unique(hs.map((h) => h.repo))) {
      const key = alertKey(c.canonical, repo);
      const r = records[key];
      if (r)
        await ctx.store.hset(AK.records, key, { ...r, aliases: unique([...r.aliases, ...c.ids]) });
    }
    const open = hs.filter((h) => !records[alertKey(c.canonical, h.repo)]);
    if (!open.length) continue;
    findings.push({
      canonical: c.canonical,
      ids: c.ids,
      severity: clusterSeverity(c.records),
      summary: summaryOf(c.records),
      published:
        c.records
          .map((r) => r.published ?? "")
          .sort()
          .at(-1) ?? "",
      fix: fixedVersion(c.records, (open[0] as Hit).dep),
      hits: open,
    });
  }
  return { findings, recordsOf };
}

/**
 * The check before sending: each affected repo's dependency file is fetched again. A repo that no
 * longer uses a vulnerable version is dropped (and recorded silently). A failed fetch keeps it.
 */
async function recheck(
  findings: Finding[],
  io: AlertIo,
  onDropped: (f: Finding, dropped: Hit[]) => Promise<void>,
): Promise<Finding[]> {
  if (!findings.length) return [];
  const files = new Map<string, Promise<string | null | undefined>>();
  const fileOf = (h: Hit) => {
    const k = `${h.repo}\u0000${h.dep.source}`;
    const cached = files.get(k);
    if (cached) return cached;
    const p = io.repoFile(h.repo, h.dep.source).catch((e) => {
      console.error(`[alerts] re-check of ${h.repo}/${h.dep.source} failed: ${errText(e)}`);
      return undefined;
    });
    files.set(k, p);
    return p;
  };
  const state = findings.map((f) => ({ f, keep: [] as Hit[], drop: [] as Hit[] }));
  const changed: { s: (typeof state)[number]; h: Hit; q: Query }[] = [];
  for (const s of state)
    for (const h of s.f.hits) {
      const text = await fileOf(h);
      const version = text ? versionIn(h.dep.source, text, h.dep.name) : null;
      if (text === undefined || version === h.dep.version) s.keep.push(h);
      else if (version === null) s.drop.push(h);
      else changed.push({ s, h, q: { ...toQuery(h), version } });
    }
  if (changed.length) {
    // A new version may still be affected: ask OSV about it before dropping the repo.
    const res = await io.osvBatch(changed.map((c) => c.q)).catch(() => null);
    for (const { s, h, q } of changed) {
      if (!res) s.keep.push(h);
      else if (res.get(queryKey(q))?.some((id) => s.f.ids.includes(id)))
        s.keep.push({ ...h, dep: { ...h.dep, version: q.version } });
      else s.drop.push(h);
    }
  }
  const out: Finding[] = [];
  for (const { f, keep, drop } of state) {
    const keptRepos = new Set(keep.map((h) => h.repo));
    const gone = drop.filter((h) => !keptRepos.has(h.repo));
    if (gone.length) await onDropped(f, gone);
    if (keep.length) out.push({ ...f, hits: keep });
  }
  return out;
}

/**
 * Withdrawals: `querybatch` leaves withdrawn records out, so an alerted id missing from the batch is
 * fetched once, on the first tick it goes missing. A reply goes out only if it is withdrawn.
 */
async function checkWithdrawals(
  ctx: Ctx,
  records: Record<string, AlertRecord>,
  seen: Map<string, Set<string>>,
  send: (html: string, opts: SendOptions) => Promise<number>,
): Promise<number> {
  const missing = Object.entries(records).filter(
    ([, r]) =>
      r.status === "sent" &&
      r.missingSince === undefined &&
      ![r.canonical, ...r.aliases].some((id) => seen.get(r.repo)?.has(id)),
  );
  let withdrawn = 0;
  const byCanonical = groupBy(missing, ([, r]) => r.canonical);
  for (const [canonical, list] of byCanonical) {
    const ids = unique([
      canonical,
      ...(list[0]?.[1].aliases ?? []).filter((a) => !a.startsWith("CVE-")),
    ]);
    let v: Vuln | null = null;
    try {
      for (const id of ids.slice(0, 3)) {
        v = await ctx.io.osvVuln(id);
        if (v) break;
      }
    } catch (e) {
      console.error(`[alerts] withdrawal check of ${canonical} failed: ${errText(e)}`);
      continue; // still unchecked: tried again on the next tick
    }
    if (v?.withdrawn) {
      withdrawn++;
      const messages = unique(list.flatMap(([, r]) => (r.messageId ? [r.messageId] : [])));
      for (const m of messages) await send(withdrawalText(v), { replyTo: m, silent: ctx.quiet });
    }
    for (const [key, r] of list)
      await ctx.store.hset(AK.records, key, {
        ...r,
        missingSince: ctx.now,
        withdrawalCheckedAt: ctx.now,
        ...(v?.withdrawn ? { withdrawn: v.withdrawn } : {}),
      } satisfies AlertRecord);
  }
  return withdrawn;
}

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}

async function checkSucceeded(ctx: Ctx, source: Source, osvError: string | undefined) {
  const { store, now, io, quiet } = ctx;
  if (await store.get<Outage>(AK.outage)) {
    await io.send(
      escapeHtml(`Dependency alerts back (via ${source}); checked everything missed.`),
      {
        silent: quiet,
      },
    );
    await store.del(AK.outage); // after the send: the line goes out at least once
  }
  await store.set(AK.lastOk, {
    at: now,
    source,
    ...(osvError ? { error: osvError } : {}),
  } satisfies LastCheck);
  if (source === "GitHub") {
    const prev = await store.get<Fallback>(AK.osvFailingSince);
    await store.set(AK.osvFailingSince, {
      at: prev?.at ?? now,
      error: osvError ?? "unknown error",
    } satisfies Fallback);
  } else await store.del(AK.osvFailingSince);
}

async function checkFailed(ctx: Ctx, error: string, sourcesDown: boolean) {
  const { store, config, now, io, quiet } = ctx;
  const last = await store.get<LastCheck>(AK.lastOk);
  const since = last?.at ?? now;
  await store.set(AK.lastOk, { ...(last ?? { at: now }), error } satisfies LastCheck);
  if (now - since < OUTAGE_AFTER || (await store.get<Outage>(AK.outage))) return;
  const why = sourcesDown ? "OSV and GitHub Advisories failing" : "the alert check is failing";
  await io.send(
    escapeHtml(
      `Dependency alerts paused since ${clock(since, now, config.timeZone)}: ${why} (${error}). Still retrying every 15 min.`,
    ),
    { silent: quiet },
  );
  await store.set(AK.outage, { at: now, since } satisfies Outage);
}

/** The Digest's footer lines about the alerts: paused, or on the GitHub fallback for a day. */
export async function alertFooter(store: Kv, config: Config, now: number): Promise<string[]> {
  const out: string[] = [];
  const outage = await store.get<Outage>(AK.outage);
  if (outage)
    out.push(`Dependency alerts paused since ${clock(outage.since, now, config.timeZone)}.`);
  const fb = await store.get<Fallback>(AK.osvFailingSince);
  if (fb && now - fb.at >= FALLBACK_FOOTER_AFTER)
    out.push(
      `Dependency alerts on the GitHub fallback since ${dayLabel(fb.at, config.timeZone)} (OSV: ${fb.error}).`,
    );
  return out;
}
