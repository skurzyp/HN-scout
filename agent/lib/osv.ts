// Advisory sources for the Urgent alerts (PRD section 8, ADR 0001): OSV `querybatch` for every
// Watched dependency on each tick, `GET /v1/vulns/{id}` for new ids only, and the GitHub Advisory
// Database as the fallback when OSV fails. Plain fetches inside the tick: no workflow, no agent.
import { compareVersions, type Vuln } from "./advisories";
import type { Ecosystem } from "./deps";
import { GitHubError, gh } from "./github";

const OSV = "https://api.osv.dev/v1";
const BATCH = 1000; // OSV rejects 1,001 queries with HTTP 400 (undocumented, measured)
const MAX_PAGES = 10;

export type Query = { ecosystem: Ecosystem; name: string; version: string };
/** Advisory ids per query, keyed by `queryKey`. */
export type Hits = Map<string, string[]>;

export const queryKey = (q: Query) => `${q.ecosystem}\u0000${q.name}\u0000${q.version}`;

async function osvPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${OSV}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 120);
    throw new Error(`OSV ${path} HTTP ${res.status}${text ? `: ${text}` : ""}`);
  }
  return (await res.json()) as T;
}

type BatchResult = {
  results: { vulns?: { id: string }[]; next_page_token?: string }[];
};

/**
 * Every Advisory id affecting each query. Follows `next_page_token`: the batch's page limit is
 * undocumented, and a missed page would hide Advisories. Throws when OSV fails.
 */
export async function osvQueryBatch(queries: Query[]): Promise<Hits> {
  const hits: Hits = new Map(queries.map((q) => [queryKey(q), []]));
  for (let i = 0; i < queries.length; i += BATCH) {
    let pending = queries
      .slice(i, i + BATCH)
      .map((q) => ({ q, token: undefined as string | undefined }));
    for (let page = 0; pending.length && page < MAX_PAGES; page++) {
      const res = await osvPost<BatchResult>("/querybatch", {
        queries: pending.map(({ q, token }) => ({
          package: { name: q.name, ecosystem: q.ecosystem },
          version: q.version,
          ...(token ? { page_token: token } : {}),
        })),
      });
      const next: typeof pending = [];
      pending.forEach(({ q }, j) => {
        const r = res.results[j];
        hits.get(queryKey(q))?.push(...(r?.vulns ?? []).map((v) => v.id));
        if (r?.next_page_token) next.push({ q, token: r.next_page_token });
      });
      pending = next;
    }
  }
  return hits;
}

/** One full OSV record. Null when OSV doesn't know the id. */
export async function osvVuln(id: string): Promise<Vuln | null> {
  const res = await fetch(`${OSV}/vulns/${encodeURIComponent(id)}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`OSV /vulns/${id} HTTP ${res.status}`);
  return (await res.json()) as Vuln;
}

const GH_ECO: Record<Ecosystem, string> = {
  npm: "npm",
  PyPI: "pip",
  Go: "go",
  "crates.io": "rust",
};
const OSV_ECO = Object.fromEntries(Object.entries(GH_ECO).map(([k, v]) => [v, k])) as Record<
  string,
  Ecosystem
>;

type GhAdvisory = {
  ghsa_id: string;
  cve_id: string | null;
  summary: string;
  description?: string | null;
  severity: string;
  published_at: string;
  withdrawn_at: string | null;
  cvss_severities?: Record<string, { vector_string: string | null } | null>;
  vulnerabilities: {
    package: { ecosystem: string; name: string };
    vulnerable_version_range?: string | null;
    first_patched_version: string | null;
  }[];
};

/** A GitHub advisory in OSV's shape, so the rest of the check reads one format. */
export function fromGhsa(a: GhAdvisory): Vuln {
  const sev = a.severity?.toUpperCase();
  const vectors = Object.values(a.cvss_severities ?? {}).flatMap((c) =>
    c?.vector_string ? [{ type: "CVSS", score: c.vector_string }] : [],
  );
  return {
    id: a.ghsa_id,
    aliases: a.cve_id ? [a.cve_id] : [],
    summary: a.summary,
    ...(a.description ? { details: a.description } : {}),
    published: a.published_at,
    ...(sev && sev !== "UNKNOWN" ? { database_specific: { severity: sev } } : {}),
    severity: vectors,
    affected: a.vulnerabilities.map((v) => ({
      package: {
        name: v.package.name,
        ecosystem: OSV_ECO[v.package.ecosystem] ?? v.package.ecosystem,
      },
      ranges: v.first_patched_version
        ? [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: v.first_patched_version }] }]
        : [],
    })),
  };
}

/**
 * GitHub's `vulnerable_version_range` (">= 4.0.0, < 4.17.21"). One request asks about many
 * packages, so this ties each Advisory to the versions it affects. Unparseable means affected.
 */
export function inRange(version: string, range: string | null | undefined): boolean {
  if (!range?.trim()) return true;
  return range.split(",").every((clause) => {
    const m = clause.trim().match(/^(>=|<=|>|<|=)?\s*v?(\S+)$/);
    if (!m?.[2]) return true;
    const c = compareVersions(version, m[2]);
    switch (m[1]) {
      case ">=":
        return c >= 0;
      case "<=":
        return c <= 0;
      case ">":
        return c > 0;
      case "<":
        return c < 0;
      default:
        return c === 0;
    }
  });
}

const sameName = (eco: Ecosystem, a: string, b: string) =>
  eco === "PyPI"
    ? a.toLowerCase().replace(/[-_.]+/g, "-") === b.toLowerCase().replace(/[-_.]+/g, "-")
    : a === b;

/**
 * The fallback: `GET /advisories?affects=name@version,…&ecosystem=…` with the public-read token. It
 * returns withdrawn Advisories too, so those are dropped. Throws when GitHub fails.
 */
export async function ghsaQuery(
  queries: Query[],
  token: string,
): Promise<{ hits: Hits; vulns: Map<string, Vuln> }> {
  const hits: Hits = new Map(queries.map((q) => [queryKey(q), []]));
  const vulns = new Map<string, Vuln>();
  const byEco = new Map<Ecosystem, Query[]>();
  for (const q of queries) byEco.set(q.ecosystem, [...(byEco.get(q.ecosystem) ?? []), q]);
  for (const [eco, list] of byEco) {
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      const affects = chunk.map((q) => `${q.name}@${q.version}`).join(",");
      let path: string | null =
        `/advisories?ecosystem=${GH_ECO[eco]}&per_page=100&affects=${encodeURIComponent(affects)}`;
      for (let page = 0; path && page < MAX_PAGES; page++) {
        const res = await gh(token, path);
        if (!res.ok) throw new GitHubError(res.status, "/advisories");
        for (const a of (await res.json()) as GhAdvisory[]) {
          if (a.withdrawn_at) continue;
          const v = fromGhsa(a);
          vulns.set(v.id, v);
          for (const q of chunk) {
            const affected = a.vulnerabilities.some(
              (x) =>
                x.package.ecosystem === GH_ECO[eco] &&
                sameName(eco, x.package.name, q.name) &&
                inRange(q.version, x.vulnerable_version_range),
            );
            if (affected) hits.get(queryKey(q))?.push(v.id);
          }
        }
        const next = res.headers
          .get("link")
          ?.match(/<https:\/\/api\.github\.com([^>]+)>;\s*rel="next"/);
        path = next?.[1] ?? null;
      }
    }
  }
  return { hits, vulns };
}
