// PROTOTYPE, throwaway. Urgent alerts (PRD section 8, ADR 0001): re-query every Watched dependency
// on each tick, alert only new (canonical id, repo) keys, fold bursts, go silent in quiet hours.
import { getJson } from "./http";
import type { WatchedDep } from "./deps";

export type Vuln = {
  id: string;
  aliases?: string[];
  summary?: string;
  withdrawn?: string;
  severity?: { type: string; score: string }[];
  database_specific?: { severity?: string };
  affected?: { package?: { name: string; ecosystem: string }; ranges?: { events: { introduced?: string; fixed?: string }[] }[]; database_specific?: { severity?: string } }[];
};

export type BatchResult = { results: { vulns?: { id: string; modified: string }[]; next_page_token?: string }[] };

export async function querybatch(deps: WatchedDep[]): Promise<{ hits: Map<number, string[]>; paginated: number; requests: number; status: number }> {
  const hits = new Map<number, string[]>();
  let paginated = 0;
  let requests = 0;
  let status = 200;
  for (let i = 0; i < deps.length; i += 1000) {
    const chunk = deps.slice(i, i + 1000).filter((d) => d.version);
    const body = JSON.stringify({ queries: chunk.map((d) => ({ package: { name: d.name, ecosystem: d.ecosystem }, version: d.version })) });
    requests++;
    const r = await getJson<BatchResult>("https://api.osv.dev/v1/querybatch", { method: "POST", body, headers: { "content-type": "application/json" }, noCache: !process.env.SIM_MEMO_OSV });
    status = r.status;
    r.body?.results.forEach((res, j) => {
      if (res.next_page_token) paginated++; // the PRD's "compare ids" needs this followed, or ids go missing
      if (res.vulns?.length) hits.set(i + deps.indexOf(chunk[j]) - i, res.vulns.map((v) => v.id));
    });
  }
  return { hits, paginated, requests, status };
}

export const getVuln = async (id: string) => (await getJson<Vuln>(`https://api.osv.dev/v1/vulns/${id}`)).body;

export function canonicalId(v: Vuln): string {
  const all = [v.id, ...(v.aliases ?? [])];
  return all.find((a) => a.startsWith("GHSA-")) ?? all.find((a) => a.startsWith("CVE-")) ?? v.id;
}

export type Severity = "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | "MALWARE" | "UNKNOWN";

// PRD: "CVSS >= 7.0, or the GHSA severity". OSV records carry CVSS *vectors*, not scores, so a score
// needs a CVSS calculator (v3 and v4). The prototype uses the GHSA label when present and otherwise
// reports UNKNOWN, which the PRD says alerts anyway.
export function severity(v: Vuln): Severity {
  if (v.id.startsWith("MAL-")) return "MALWARE";
  const label = (v.database_specific?.severity ?? v.affected?.find((a) => a.database_specific?.severity)?.database_specific?.severity)?.toUpperCase();
  if (label === "CRITICAL" || label === "HIGH" || label === "MODERATE" || label === "LOW") return label;
  if (label === "MEDIUM") return "MODERATE";
  return "UNKNOWN";
}

const RANK: Record<Severity, number> = { LOW: 0, MODERATE: 1, HIGH: 2, CRITICAL: 3, MALWARE: 9, UNKNOWN: 9 };
export const meetsThreshold = (s: Severity, min: "low" | "moderate" | "high" | "critical") =>
  RANK[s] >= { low: 0, moderate: 1, high: 2, critical: 3 }[min];

export function fixedVersion(v: Vuln, name: string): string | null {
  const a = v.affected?.find((x) => x.package?.name === name);
  const fixed = a?.ranges?.flatMap((r) => r.events.map((e) => e.fixed).filter(Boolean)) ?? [];
  return (fixed[fixed.length - 1] as string) ?? null;
}

// Quiet hours: 22:00 until digest time, local. Malware and CRITICAL always ring.
export function silent(localHHMM: string, digestHHMM: string, s: Severity) {
  if (s === "MALWARE" || s === "CRITICAL") return false;
  return localHHMM >= "22:00" || localHHMM < digestHHMM;
}

export function formatAlert(v: Vuln, s: Severity, pkg: WatchedDep, repos: WatchedDep[]): string {
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const head = s === "MALWARE" ? "🦠 MALWARE" : `🚨 ${s}`;
  const fix = fixedVersion(v, pkg.name);
  const ids = [canonicalId(v), ...(v.aliases ?? []).filter((a) => a !== canonicalId(v)).slice(0, 2)];
  return [
    `${head} · <b>${esc(pkg.name)} ${esc(pkg.version ?? "?")}</b> (${pkg.ecosystem})`,
    esc((v.summary ?? "No summary").slice(0, 200)),
    `Repos: ${repos.map((r) => `${esc(r.repo)} (${esc(r.source.split("/").pop()!)})`).join(", ")}`,
    fix ? `Fix: upgrade to ≥ ${esc(fix)}` : "No fixed version yet",
    ids.map((id) => `<a href="https://osv.dev/vulnerability/${id}">${id}</a>`).join(" · "),
  ].join("\n");
}
