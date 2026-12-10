// The pure rules of the Urgent alerts (PRD section 8): severity per alias cluster with a CVSS
// calculator, the canonical id and dedupe key, the fix version, quiet hours, bursts, and the fixed
// HTML templates. No I/O here: `alerts.ts` fetches, sends and records.
import { Cvss3P0, Cvss3P1, Cvss4P0 } from "ae-cvss-calculator";
import type { Dep } from "./deps";
import type { Severity as MinSeverity } from "./settings";
import { escapeHtml, MAX_MESSAGE } from "./telegram";

type OsvSeverity = { type: string; score: string };
export type OsvEvent = { introduced?: string; fixed?: string; last_affected?: string };

/** An OSV record, reduced to the fields the alerts read. */
export type Vuln = {
  id: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  published?: string;
  withdrawn?: string;
  severity?: OsvSeverity[];
  database_specific?: { severity?: string };
  affected?: {
    package?: { name: string; ecosystem: string };
    ranges?: { type: string; events: OsvEvent[] }[];
    severity?: OsvSeverity[];
    database_specific?: { severity?: string };
    ecosystem_specific?: { severity?: string };
  }[];
};

export type Severity = "MALWARE" | "CRITICAL" | "HIGH" | "UNKNOWN" | "MODERATE" | "LOW";
export const RANK: Record<Severity, number> = {
  MALWARE: 5,
  CRITICAL: 4,
  HIGH: 3,
  UNKNOWN: 2,
  MODERATE: 1,
  LOW: 0,
};

export type WatchedDep = Dep & { version: string };
export type Hit = { repo: string; dep: WatchedDep };

/** One Advisory, as one message: its cluster, its severity and the repos it affects. */
export type Finding = {
  canonical: string;
  /** Every id in the cluster (records and aliases), the canonical one included. */
  ids: string[];
  severity: Severity;
  summary: string;
  published: string;
  fix: string | null;
  hits: Hit[];
};

export const alertKey = (canonical: string, repo: string) => `${canonical}|${repo}`;

/** The base score of a CVSS v3.0, v3.1 or v4.0 vector. OSV gives vectors, never scores. */
export function cvssScore(vector: string): number | null {
  try {
    const calc = vector.startsWith("CVSS:4.0/")
      ? new Cvss4P0(vector)
      : vector.startsWith("CVSS:3.1/")
        ? new Cvss3P1(vector)
        : vector.startsWith("CVSS:3.0/")
          ? new Cvss3P0(vector)
          : null;
    const score = calc?.calculateScores().base;
    return typeof score === "number" && Number.isFinite(score) ? score : null;
  } catch {
    return null;
  }
}

const fromScore = (s: number): Severity =>
  s >= 9 ? "CRITICAL" : s >= 7 ? "HIGH" : s >= 4 ? "MODERATE" : "LOW";

const TEXT: Record<string, Severity> = {
  CRITICAL: "CRITICAL",
  HIGH: "HIGH",
  MODERATE: "MODERATE",
  MEDIUM: "MODERATE",
  LOW: "LOW",
};

const worst = (list: Severity[]): Severity | null =>
  list.length ? list.reduce((a, b) => (RANK[b] > RANK[a] ? b : a)) : null;

function textSeverity(v: Vuln): Severity | null {
  const labels = [
    v.database_specific?.severity,
    ...(v.affected ?? []).flatMap((a) => [
      a.database_specific?.severity,
      a.ecosystem_specific?.severity,
    ]),
  ];
  return worst(
    labels.flatMap((l) => {
      const s = l ? TEXT[l.toUpperCase()] : undefined;
      return s ? [s] : [];
    }),
  );
}

const idsOf = (v: Vuln) => [v.id, ...(v.aliases ?? [])];

/** Severity per alias cluster: highest text severity, else the CVSS score, else unknown. */
export function clusterSeverity(records: Vuln[]): Severity {
  if (records.some((r) => idsOf(r).some((id) => id.startsWith("MAL-")))) return "MALWARE";
  const text = worst(records.flatMap((r) => textSeverity(r) ?? []));
  if (text) return text;
  const vectors = records.flatMap((r) => [
    ...(r.severity ?? []),
    ...(r.affected ?? []).flatMap((a) => a.severity ?? []),
  ]);
  const scores = vectors.flatMap((s) => cvssScore(s.score) ?? []);
  return scores.length ? fromScore(Math.max(...scores)) : "UNKNOWN";
}

/** GHSA aliases to fetch: a GO or PYSEC record usually has none of its own severity. */
export function missingSeverityAliases(records: Vuln[]): string[] {
  if (records.some((r) => textSeverity(r))) return [];
  const have = new Set(records.map((r) => r.id));
  const ghsa = records.flatMap((r) => (r.aliases ?? []).filter((a) => a.startsWith("GHSA-")));
  return [...new Set(ghsa)].filter((a) => !have.has(a));
}

export type Cluster = { canonical: string; ids: string[]; records: Vuln[] };

/** Groups records that name each other, directly or through a shared alias. */
export function clusterVulns(vulns: Vuln[]): Cluster[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  for (const v of vulns) for (const id of idsOf(v)) parent.set(find(id), find(v.id));
  const groups = new Map<string, Vuln[]>();
  for (const v of vulns) groups.set(find(v.id), [...(groups.get(find(v.id)) ?? []), v]);
  return [...groups.values()].map((records) => {
    const ids = [...new Set(records.flatMap(idsOf))];
    const pick = (prefix: string) => ids.filter((i) => i.startsWith(prefix)).sort()[0];
    const canonical = pick("GHSA-") ?? pick("CVE-") ?? records.map((r) => r.id).sort()[0] ?? "";
    return { canonical, ids, records };
  });
}

/** Malware and unknown severity alert at either threshold; LOW and MODERATE never do. */
export function alertable(s: Severity, min: MinSeverity): boolean {
  if (s === "HIGH") return min === "high";
  return s === "CRITICAL" || s === "MALWARE" || s === "UNKNOWN";
}

/** Numeric parts compare as numbers; a pre-release tag sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, "").split(/[.+-]/);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [p, q] = [x[i], y[i]];
    if (p === undefined || q === undefined) {
      const extra = p ?? q ?? "";
      const sign = p === undefined ? -1 : 1;
      if (/^\d+$/.test(extra)) {
        if (Number(extra) !== 0) return sign;
        continue;
      }
      return -sign; // "1.0.0-beta" < "1.0.0"
    }
    const [np, nq] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (np && nq && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (np !== nq) return np ? 1 : -1;
    if (!np && p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

const pkgName = (eco: string, name: string) =>
  eco === "PyPI" ? name.toLowerCase().replace(/[-_.]+/g, "-") : name;

/** The smallest fixed version above the one in use, from SEMVER and ECOSYSTEM ranges. */
export function fixedVersion(
  records: Vuln[],
  dep: Pick<WatchedDep, "ecosystem" | "name" | "version">,
): string | null {
  const fixed = records
    .flatMap((r) => r.affected ?? [])
    .filter(
      (a) =>
        a.package?.ecosystem === dep.ecosystem &&
        pkgName(dep.ecosystem, a.package.name) === pkgName(dep.ecosystem, dep.name),
    )
    .flatMap((a) => a.ranges ?? [])
    .filter((r) => r.type !== "GIT")
    .flatMap((r) => r.events.flatMap((e) => e.fixed ?? []))
    .filter((f) => compareVersions(f, dep.version) > 0)
    .sort(compareVersions);
  return fixed[0] ?? null;
}

/** The cluster's summary: a GHSA record's first, else any summary, else the details' first line. */
export function summaryOf(records: Vuln[]): string {
  const sorted = [...records].sort(
    (a, b) => Number(b.id.startsWith("GHSA-")) - Number(a.id.startsWith("GHSA-")),
  );
  const s =
    sorted.find((r) => r.summary)?.summary ??
    sorted
      .find((r) => r.details)
      ?.details?.split("\n")
      .find((l) => l.trim() && !l.startsWith("#")) ??
    "No summary";
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 200 ? `${one.slice(0, 199)}…` : one;
}

/** Quiet hours: from 22:00 until the digest time, in the Owner's time zone. */
export function isQuiet(hhmm: string, digestTime: string): boolean {
  if (digestTime >= "22:00") return hhmm >= "22:00" && hhmm < digestTime;
  return hhmm >= "22:00" || hhmm < digestTime;
}

/** Malware and CRITICAL always ring; everything else is silent in quiet hours. */
export const silentFor = (s: Severity, quiet: boolean) =>
  quiet && s !== "MALWARE" && s !== "CRITICAL";

export const MAX_ALERTS_PER_TICK = 5;

const byWorst = (a: Finding, b: Finding) =>
  RANK[b.severity] - RANK[a.severity] || b.published.localeCompare(a.published);

/** After the baseline: the 5 worst go out one by one, and any more fold into one summary. */
export function planSends(findings: Finding[]): { single: Finding[]; folded: Finding[] } {
  const sorted = [...findings].sort(byWorst);
  return {
    single: sorted.slice(0, MAX_ALERTS_PER_TICK),
    folded: sorted.slice(MAX_ALERTS_PER_TICK),
  };
}

const LABEL: Record<Severity, string> = {
  MALWARE: "🦠 MALWARE",
  CRITICAL: "🚨 CRITICAL",
  HIGH: "🚨 HIGH",
  UNKNOWN: "🚨 Severity unknown",
  MODERATE: "MODERATE",
  LOW: "LOW",
};

const osvLink = (id: string) =>
  `<a href="https://osv.dev/vulnerability/${encodeURIComponent(id)}">${escapeHtml(id)}</a>`;
const ghLink = (id: string) =>
  `<a href="https://github.com/advisories/${encodeURIComponent(id)}">GitHub advisory</a>`;

const head = (f: Finding) => (f.hits[0] as Hit).dep; // a Finding always has a hit
const depText = (d: WatchedDep) => `${escapeHtml(d.name)} ${escapeHtml(d.version)}`;

function repoEntry(hit: Hit, first: WatchedDep): string {
  const d = hit.dep;
  const extra =
    d.name !== first.name
      ? `, ${depText(d)}`
      : d.version !== first.version
        ? `, ${escapeHtml(d.version)}`
        : "";
  return `${escapeHtml(hit.repo)} (${escapeHtml(d.source)}${extra})`;
}

function idLine(f: Finding): string {
  const others = f.ids
    .filter((i) => i !== f.canonical)
    .sort(
      (a, b) => Number(b.startsWith("CVE-")) - Number(a.startsWith("CVE-")) || a.localeCompare(b),
    )
    .slice(0, 2);
  const ghsa = f.ids.find((i) => i.startsWith("GHSA-"));
  return [osvLink(f.canonical), ...others.map(escapeHtml), ...(ghsa ? [ghLink(ghsa)] : [])].join(
    " · ",
  );
}

/** One Advisory's message: the fixed HTML template, no model call and no buttons. */
export function formatAlert(f: Finding): string {
  const d = head(f);
  return [
    `${LABEL[f.severity]} · <b>${depText(d)}</b> (${escapeHtml(d.ecosystem)})`,
    escapeHtml(f.summary),
    `Repos: ${f.hits.map((h) => repoEntry(h, d)).join(", ")}`,
    f.fix ? `Fix: upgrade to ≥ ${escapeHtml(f.fix)}` : "No fixed version yet",
    idLine(f),
  ].join("\n");
}

const shortLine = (f: Finding) => {
  const d = head(f);
  const repos = [...new Set(f.hits.map((h) => h.repo))].map(escapeHtml).join(", ");
  return `• ${LABEL[f.severity]} · <b>${depText(d)}</b> (${escapeHtml(d.ecosystem)}) · ${repos} · ${osvLink(f.canonical)}`;
};

/** Fits a head, lines and a "the rest" tail into one message, moving lines into the tail. */
function fit(
  top: string,
  lines: string[],
  tail: (shown: number) => string,
  total = lines.length,
): string {
  for (let n = lines.length; n >= 0; n--) {
    const text = [top, ...lines.slice(0, n), ...(n < total ? [tail(n)] : [])].join("\n");
    if (text.length <= MAX_MESSAGE) return text;
  }
  return top.slice(0, MAX_MESSAGE);
}

/** The folded alerts of one tick, past the first 5. */
export function formatSummary(findings: Finding[]): string {
  const sorted = [...findings].sort(byWorst);
  return fit(
    `<b>${sorted.length} more Advisories</b> in this check:`,
    sorted.map(shortLine),
    (n) => `and ${sorted.length - n} more.`,
  );
}

const thresholdText = (min: MinSeverity) => (min === "high" ? "HIGH or above" : "CRITICAL");

/** The first scan of newly watched repos: totals, the 10 worst, the rest counted by package. */
export function formatBaseline(
  findings: Finding[],
  ctx: { repos: string[]; watched: number; min: MinSeverity },
): string {
  const intro = `🛡 <b>Dependency alerts are on</b> for ${ctx.repos.map(escapeHtml).join(", ")} (${ctx.watched} dependencies).`;
  if (!findings.length) return `${intro}\nNo open Advisories at ${thresholdText(ctx.min)}.`;
  const sorted = [...findings].sort(byWorst);
  const counts = (["MALWARE", "CRITICAL", "HIGH", "UNKNOWN"] as const)
    .map((s) => [s, sorted.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) =>
      s === "MALWARE"
        ? `${n} 🦠 malware`
        : s === "UNKNOWN"
          ? `${n} of unknown severity`
          : `${n} ${s}`,
    );
  const top = `${intro}\nOpen Advisories at ${thresholdText(ctx.min)}, malware and unknown severity included: ${counts.join(" · ")}`;
  const entry = (f: Finding, i: number) => {
    const d = head(f);
    const repos = [...new Set(f.hits.map((h) => h.repo))].map(escapeHtml).join(", ");
    const summary = f.summary.length > 110 ? `${f.summary.slice(0, 109)}…` : f.summary;
    return [
      `\n${i + 1}. ${LABEL[f.severity]} · <b>${depText(d)}</b> (${escapeHtml(d.ecosystem)}) · ${repos}`,
      escapeHtml(summary),
      `${f.fix ? `Fix: ≥ ${escapeHtml(f.fix)}` : "No fixed version yet"} · ${osvLink(f.canonical)}`,
    ].join("\n");
  };
  const listed = sorted.slice(0, 10).map(entry);
  const rest = (n: number) => {
    const by = new Map<string, number>();
    for (const f of sorted.slice(n)) by.set(head(f).name, (by.get(head(f).name) ?? 0) + 1);
    const parts = [...by]
      .sort((a, b) => b[1] - a[1])
      .map(([name, k]) => `${escapeHtml(name)} ×${k}`);
    const shown = parts.slice(0, 12).join(", ");
    return `\nand ${sorted.length - n} more: ${shown}${parts.length > 12 ? ", …" : ""}`;
  };
  return fit(top, listed, rest, sorted.length);
}

/** The one-line reply to a withdrawn Advisory's message, worded by the stated reason. */
export function withdrawalText(v: Vuln): string {
  const text = `${v.summary ?? ""}\n${v.details ?? ""}`;
  if (/duplicate/i.test(text)) {
    const other = text
      .match(/\b(GHSA(?:-[a-z0-9]{4}){3}|CVE-\d{4}-\d+)\b/g)
      ?.find((id) => id !== v.id);
    if (other)
      return `↩️ Withdrawn: ${escapeHtml(v.id)} was a duplicate advisory. It lives on as ${osvLink(other)}.`;
  }
  const date = v.withdrawn?.slice(0, 10) ?? "";
  const reason = (v.details ?? v.summary ?? "")
    .split("\n")
    .find((l) => l.trim() && !l.startsWith("#"))
    ?.match(/^[^.!?]*[.!?]?/)?.[0]
    ?.trim();
  const why = reason
    ? ` (${escapeHtml(reason.length > 150 ? `${reason.slice(0, 149)}…` : reason)})`
    : "";
  return `↩️ Withdrawn on ${date}: ${escapeHtml(v.id)}${why}`;
}
