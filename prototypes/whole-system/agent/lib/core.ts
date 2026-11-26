// PROTOTYPE, throwaway. The stateful rules of the PRD in one place: Runtime settings, Proposed
// changes, the daily Cost cap, Reactions and Feedback examples, and the tick scheduler. Pure over a
// Store and a clock, so the simulation can drive it through awkward cases.
import type { Store } from "./store";
import type { CallCost } from "./llm";

// ---------------------------------------------------------------- time in the Owner's zone
export function local(nowMs: number, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(nowMs)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`, weekday: p.weekday as string };
}

// ---------------------------------------------------------------- Runtime settings (PRD section 5)
export type Settings = { digestTime: string; timeZone: string; repos: "all" | string[]; activeWithinMonths: number; includeForks: boolean; exclude: string[]; alertMinSeverity: "low" | "moderate" | "high" | "critical" };
export const SETTING_KEYS = ["digestTime", "timeZone", "repos", "activeWithinMonths", "includeForks", "exclude", "alertMinSeverity"] as const;
export const REBUILD_KEYS = new Set(["repos", "activeWithinMonths", "includeForks", "exclude"]);

export function envDefaults(env: Record<string, string | undefined>): Settings {
  if (!env.TIME_ZONE) throw new Error("TIME_ZONE is required at setup");
  return {
    digestTime: env.DIGEST_TIME ?? "07:00",
    timeZone: env.TIME_ZONE,
    repos: env.REPOS && env.REPOS !== "all" ? env.REPOS.split(",") : "all",
    activeWithinMonths: Number(env.ACTIVE_WITHIN_MONTHS ?? 12),
    includeForks: env.INCLUDE_FORKS === "true",
    exclude: env.EXCLUDE ? env.EXCLUDE.split(",") : [],
    alertMinSeverity: (env.ALERT_MIN_SEVERITY as Settings["alertMinSeverity"]) ?? "high",
  };
}

export function settings(store: Store, defaults: Settings): Settings & { _set: string[] } {
  const set = store.get<Partial<Settings>>("settings") ?? {};
  return { ...defaults, ...set, _set: Object.keys(set) };
}

export function validateSetting(k: string, v: unknown, knownRepos: string[]): string | null {
  switch (k) {
    case "timeZone":
      try {
        new Intl.DateTimeFormat("en", { timeZone: String(v) });
        return null;
      } catch {
        return `not an IANA time zone: ${v}`;
      }
    case "digestTime":
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? null : "use HH:MM";
    case "alertMinSeverity":
      return ["low", "moderate", "high", "critical"].includes(String(v)) ? null : "severity must be low|moderate|high|critical";
    case "repos":
      return v === "all" || (Array.isArray(v) && v.every((r) => knownRepos.includes(r))) ? null : "unknown repo";
    case "exclude":
      return Array.isArray(v) ? null : "list expected";
    default:
      return null;
  }
}

// ---------------------------------------------------------------- Proposed changes (PRD section 5)
export type ProposalKind = "stated" | "correction" | "setting" | "correction_conflict" | "issue_draft";
export type Proposal = {
  id: string;
  kind: ProposalKind;
  // each field: storage path -> { before, after }. "before" is what Apply re-checks.
  fields: Record<string, { before: unknown; after: unknown }>;
  status: "open" | "applied" | "cancelled" | "expired" | "superseded";
  createdAt: number;
  messageId?: number;
};
const DAY = 86_400_000;

// Storage paths: "stated.interests", "settings.digestTime", "correction.<repo>.<field>"
export function readPath(store: Store, path: string): unknown {
  const [layer, a, b] = path.split(".");
  if (layer === "stated") return (store.get<Record<string, string>>("profile:stated") ?? {})[a] ?? "";
  if (layer === "settings") return (store.get<Record<string, unknown>>("settings") ?? {})[a];
  if (layer === "correction") return (store.get<Record<string, { value: string }>>("profile:corrections") ?? {})[`${a}:${b}`]?.value;
  throw new Error(path);
}

function writePath(store: Store, path: string, v: unknown, inferredNow?: string) {
  const [layer, a, b] = path.split(".");
  if (layer === "stated") store.set("profile:stated", { ...(store.get<object>("profile:stated") ?? {}), [a]: v });
  else if (layer === "settings") {
    const s = { ...(store.get<Record<string, unknown>>("settings") ?? {}) };
    if (v === undefined) delete s[a]; // "reset X"
    else s[a] = v;
    store.set("settings", s);
  } else if (layer === "correction") {
    const c = { ...(store.get<Record<string, unknown>>("profile:corrections") ?? {}) };
    if (v === undefined) delete c[`${a}:${b}`];
    else c[`${a}:${b}`] = { value: v, inferredReplaced: inferredNow, dormant: false, createdAt: Date.now() };
    store.set("profile:corrections", c);
  }
}

export function propose(store: Store, now: number, kind: ProposalKind, after: Record<string, unknown>): Proposal | { error: string } {
  for (const [path, v] of Object.entries(after)) {
    if (path.startsWith("stated.") && String(v).length > 1500) return { error: `${path} is ${String(v).length} chars; condense to 1,500` };
  }
  const prevId = store.get<string>(`proposal:open:${kind}`);
  if (prevId) {
    const prev = store.get<Proposal>(`proposal:${prevId}`);
    if (prev?.status === "open") store.set(`proposal:${prevId}`, { ...prev, status: "superseded" }, DAY);
  }
  const p: Proposal = {
    id: Math.random().toString(36).slice(2, 8),
    kind,
    fields: Object.fromEntries(Object.entries(after).map(([path, v]) => [path, { before: readPath(store, path), after: v }])),
    status: "open",
    createdAt: now,
  };
  store.set(`proposal:${p.id}`, p, DAY);
  store.set(`proposal:open:${kind}`, p.id, DAY);
  return p;
}

export type ApplyResult = { ok: true; rebuild: boolean } | { ok: false; reason: "expired" | "not_open" | "stale"; fresh?: Proposal };

export function apply(store: Store, now: number, id: string, inferred?: (repo: string, field: string) => string): ApplyResult {
  const p = store.get<Proposal>(`proposal:${id}`);
  if (!p) return { ok: false, reason: "expired" }; // TTL elapsed: "expired, ask again"
  if (p.status !== "open") return { ok: false, reason: "not_open" };
  const stale = Object.entries(p.fields).some(([path, f]) => JSON.stringify(readPath(store, path)) !== JSON.stringify(f.before));
  if (stale) {
    store.set(`proposal:${id}`, { ...p, status: "superseded" }, DAY);
    const fresh = propose(store, now, p.kind, Object.fromEntries(Object.entries(p.fields).map(([k, f]) => [k, f.after])));
    return { ok: false, reason: "stale", fresh: "error" in fresh ? undefined : fresh };
  }
  for (const [path, f] of Object.entries(p.fields)) {
    const [, repo, field] = path.split(".");
    writePath(store, path, f.after, path.startsWith("correction.") ? inferred?.(repo, field) : undefined);
  }
  store.set(`proposal:${id}`, { ...p, status: "applied" }, DAY);
  store.lpushTrim("profile:log", { kind: p.kind, fields: p.fields, appliedAt: now }, 50);
  return { ok: true, rebuild: Object.keys(p.fields).some((k) => REBUILD_KEYS.has(k.split(".")[1])) };
}

export function cancel(store: Store, id: string) {
  const p = store.get<Proposal>(`proposal:${id}`);
  if (p?.status === "open") store.set(`proposal:${id}`, { ...p, status: "cancelled" }, DAY);
}

// ---------------------------------------------------------------- Cost cap (PRD section 7)
export function costGate(store: Store, nowFn: () => number, tz: () => string, capFn: () => number) {
  const key = () => `spend:${local(nowFn(), tz()).date}`;
  return {
    spent: () => store.get<number>(key()) ?? 0,
    async canSpend() {
      const cap = capFn();
      if (cap === 0) return true;
      return (store.get<number>(key()) ?? 0) < cap;
    },
    async record(c: CallCost) {
      if (c.usd === null) store.incrByFloat(`${key()}:unknown`, 1);
      else store.incrByFloat(key(), c.usd);
      store.lpushTrim("calls", { ...c, at: nowFn() }, 500);
    },
  };
}

// ---------------------------------------------------------------- Reactions (PRD section 6)
export type Reaction = { hnId: number; title: string; outputType: string; target: string; why: string; reaction: "up" | "down" | "more"; reason?: "off_topic" | "too_generic" | "wrong" | "already_knew"; at: number };

export function react(store: Store, now: number, item: Omit<Reaction, "reaction" | "at" | "reason">, tap: "up" | "down" | "more" | "issue" | Reaction["reason"]) {
  const all = store.get<Record<string, Reaction>>("feedback") ?? {};
  const cur = all[item.hnId];
  let next: Reaction | undefined;
  if (tap === "issue") next = cur ?? { ...item, reaction: "up", at: now }; // never overwrites a set Reaction
  else if (tap === "up" || tap === "down" || tap === "more") next = { ...item, reaction: tap, at: now };
  else if (cur?.reaction === "down") next = { ...cur, reason: tap, at: now }; // reason row after 👎
  if (next) store.set("feedback", { ...all, [item.hnId]: next });
  return next;
}

const FILTER_FED = (r: Reaction) => r.reaction !== "down" || !r.reason || r.reason === "off_topic" || r.reason === "already_knew";
const DEEP_FED = (r: Reaction) => r.reaction !== "down" || !r.reason || r.reason === "too_generic" || r.reason === "wrong";

export function feedbackExamples(store: Store, now: number) {
  const recent = Object.values(store.get<Record<string, Reaction>>("feedback") ?? {})
    .filter((r) => now - r.at <= 90 * DAY)
    .sort((a, b) => b.at - a.at);
  // Cheap filter: up to 20, every More like this first, then most recent; 👍/👎 within 2:1.
  const f = recent.filter(FILTER_FED);
  const more = f.filter((r) => r.reaction === "more").slice(0, 20);
  const rest = f.filter((r) => r.reaction !== "more");
  const pos = rest.filter((r) => r.reaction === "up");
  const neg = rest.filter((r) => r.reaction === "down");
  const filter = [...more];
  let p = more.length;
  let n = 0;
  for (const r of [...pos, ...neg].sort((a, b) => b.at - a.at)) {
    if (filter.length >= 20) break;
    const isPos = r.reaction === "up";
    if (isPos && p + 1 > 2 * Math.max(n, 1) && neg.length > n) continue;
    if (!isPos && n + 1 > 2 * Math.max(p, 1) && pos.length + more.length > p) continue;
    filter.push(r);
    isPos ? p++ : n++;
  }
  // Deep match: up to 6, most recent, at least 2 positive and 2 negative when available.
  const d = recent.filter(DEEP_FED);
  const dPos = d.filter((r) => r.reaction !== "down");
  const dNeg = d.filter((r) => r.reaction === "down");
  const deep = [...dPos.slice(0, 2), ...dNeg.slice(0, 2)];
  for (const r of d) if (deep.length < 6 && !deep.includes(r)) deep.push(r);
  return { filter, deep };
}

export function usefulRate(store: Store, fromMs: number, toMs: number) {
  const rs = Object.values(store.get<Record<string, Reaction>>("feedback") ?? {}).filter((r) => r.at >= fromMs && r.at < toMs);
  const useful = rs.filter((r) => r.reaction !== "down").length;
  const reasons: Record<string, number> = {};
  for (const r of rs) if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  return { rated: rs.length, useful, reasons };
}

// ---------------------------------------------------------------- the 15-minute tick
// The schedule's cron is fixed at build time (eve `defineSchedule.cron`), but the Owner can change
// the digest time and zone from Telegram. So one */15 tick decides, from stored state, what is due.
// The same rule doubles as the watchdog the PRD's open question asks for: a missed or failed Run is
// retried on the next tick, because "no Digest sent today and it is past digest time" stays true.
export type TickPlan = { alerts: boolean; digest: boolean; rebuild: boolean; why: string[] };

export function planTick(store: Store, now: number, s: Settings): TickPlan {
  const why: string[] = [];
  const l = local(now, s.timeZone);
  const profileBuilt = store.get<{ builtAt: number }>("profile:inferred");
  const lastDigest = store.get<{ date: string; status: string; attempts: number }>("digest:last");
  const run = store.get<{ startedAt: number; status: string }>("run:current");
  const alerts = !!store.get<string[]>("deps:watched");
  let digest = false;
  if (!profileBuilt) why.push("no Profile yet: Digest skipped");
  else if (l.hhmm < s.digestTime) why.push(`before digest time ${s.digestTime} (${l.hhmm} ${s.timeZone})`);
  else if (lastDigest?.date === l.date && lastDigest.status !== "failed") why.push(`Digest for ${l.date} already ${lastDigest.status}`);
  else if (lastDigest?.date === l.date && lastDigest.attempts >= 3) why.push("3 failed attempts today: giving up until tomorrow");
  else if (run && run.status === "running" && now - run.startedAt < 30 * 60_000) why.push("a Run is in progress (lock)");
  else {
    digest = true;
    why.push(lastDigest?.date === l.date ? "retrying today's failed Run" : `digest due (${l.hhmm} >= ${s.digestTime})`);
  }
  const rebuild = !!profileBuilt && now - profileBuilt.builtAt >= 7 * DAY;
  if (rebuild) why.push("weekly rebuild due");
  return { alerts, digest, rebuild, why };
}
