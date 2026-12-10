// Profile builder inputs from the GitHub REST API (PRD section 1): the handle's public repos, the
// selection rule, and per repo its README, languages, last 30 commits and dependency files. Always
// with GITHUB_READ_TOKEN: unauthenticated, about 10 repos use up the 60 requests an hour.
import { ancestors } from "./deps";
import type { Settings } from "./settings";
import { DAY } from "./time";

const API = "https://api.github.com";

export type Repo = {
  name: string;
  fork: boolean;
  archived: boolean;
  pushedAt: string;
  defaultBranch: string;
};

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`GitHub ${status} on ${path}`);
  }
}

export async function gh(token: string, path: string, accept = "application/vnd.github+json") {
  const res = await fetch(`${API}${path}`, {
    headers: {
      accept,
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "hn-scout",
    },
    signal: AbortSignal.timeout(30_000),
  });
  return res;
}

async function ghJson<T>(token: string, path: string): Promise<T | null> {
  const res = await gh(token, path);
  if (res.status === 404 || res.status === 409) return null; // missing, or an empty repo
  if (!res.ok) throw new GitHubError(res.status, path);
  return (await res.json()) as T;
}

type RawRepo = {
  name: string;
  fork: boolean;
  archived: boolean;
  pushed_at: string;
  default_branch: string;
  private: boolean;
};

/** Every public repo the handle owns, most recently pushed first. */
export async function listRepos(handle: string, token: string): Promise<Repo[]> {
  const out: Repo[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await ghJson<RawRepo[]>(
      token,
      `/users/${encodeURIComponent(handle)}/repos?type=owner&sort=pushed&per_page=100&page=${page}`,
    );
    if (!batch?.length) break;
    for (const r of batch) {
      if (r.private) continue;
      out.push({
        name: r.name,
        fork: r.fork,
        archived: r.archived,
        pushedAt: r.pushed_at,
        defaultBranch: r.default_branch,
      });
    }
    if (batch.length < 100) break;
  }
  return out;
}

type Selection = Pick<Settings, "repos" | "activeWithinMonths" | "includeForks" | "exclude">;

/** The selection rule: an explicit list, or `all` minus forks, archived and inactive repos. */
export function selectRepos(repos: Repo[], s: Selection, now: number): Repo[] {
  const cutoff = now - s.activeWithinMonths * 30 * DAY;
  return repos.filter((r) => {
    if (s.exclude.includes(r.name)) return false;
    if (s.repos !== "all") return s.repos.includes(r.name);
    if (r.fork && !s.includeForks) return false;
    if (r.archived) return false;
    return Date.parse(r.pushedAt) >= cutoff;
  });
}

const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml)$/;
const LOCKFILE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|poetry\.lock|uv\.lock|Cargo\.lock)$/;
const SKIP_DIR =
  /(^|\/)(node_modules|vendor|examples?|samples?|test|tests|__tests__|fixtures?|testdata|docs?)\//;
export const MAX_MANIFESTS = 12;
const MAX_FILE_BYTES = 20_000_000;

export type RepoFacts = {
  name: string;
  readme: string;
  languages: string[];
  commits: string[];
  /** Dependency files by path: manifests (capped per repo) and the lockfiles at or above them. */
  files: Record<string, string>;
  notes: string[];
};

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");
const depth = (p: string) => p.split("/").length;

/**
 * Reads the tree once (recursive) and filters it in code: a monorepo's tree can be 17 MB with
 * hundreds of `package.json` copies. Files come with the raw media type, because the Contents API
 * returns files over 1 MB empty.
 */
export async function repoFacts(handle: string, repo: Repo, token: string): Promise<RepoFacts> {
  const base = `/repos/${encodeURIComponent(handle)}/${encodeURIComponent(repo.name)}`;
  const notes: string[] = [];
  const [readmeRes, langs, commits, tree] = await Promise.all([
    gh(token, `${base}/readme`, "application/vnd.github.raw+json"),
    ghJson<Record<string, number>>(token, `${base}/languages`),
    ghJson<{ commit: { message: string } }[]>(token, `${base}/commits?per_page=30`),
    ghJson<{ tree: { path: string; type: string; size?: number }[]; truncated: boolean }>(
      token,
      `${base}/git/trees/${encodeURIComponent(repo.defaultBranch)}?recursive=1`,
    ),
  ]);
  const readme = readmeRes.ok ? (await readmeRes.text()).slice(0, 6000) : "";
  if (tree?.truncated) notes.push("tree truncated: some dependency files may be missed");

  const blobs = (tree?.tree ?? []).filter((e) => e.type === "blob" && !SKIP_DIR.test(e.path));
  const manifests = blobs
    .filter((e) => MANIFEST.test(e.path))
    .sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
  if (manifests.length > MAX_MANIFESTS)
    notes.push(`${manifests.length} manifests, read the ${MAX_MANIFESTS} shallowest`);
  const picked = manifests.slice(0, MAX_MANIFESTS);
  // A workspace package's lockfile sits in the nearest folder above it, often the repo root.
  const dirs = new Set(picked.flatMap((m) => ancestors(dirOf(m.path))));
  const locks = blobs.filter((e) => LOCKFILE.test(e.path) && dirs.has(dirOf(e.path)));

  const files: Record<string, string> = {};
  for (const e of [...picked, ...locks]) {
    if ((e.size ?? 0) > MAX_FILE_BYTES) {
      notes.push(`${e.path} skipped: ${((e.size ?? 0) / 1e6).toFixed(1)} MB`);
      continue;
    }
    const path = e.path.split("/").map(encodeURIComponent).join("/");
    const res = await gh(
      token,
      `${base}/contents/${path}?ref=${encodeURIComponent(repo.defaultBranch)}`,
      "application/vnd.github.raw+json",
    );
    if (res.ok) files[e.path] = await res.text();
    else notes.push(`could not read ${e.path} (${res.status})`);
  }
  return {
    name: repo.name,
    readme,
    languages: Object.keys(langs ?? {}),
    commits: (commits ?? []).map((c) => c.commit.message.split("\n")[0] ?? "").filter(Boolean),
    files,
    notes,
  };
}

/**
 * One file of a repo from its default branch, for the check before an alert is sent. Null when the
 * file or the repo is gone; throws on any other failure, so the caller can keep the alert.
 */
export async function fetchRepoFile(
  handle: string,
  repo: string,
  path: string,
  token: string,
): Promise<string | null> {
  const p = path.split("/").map(encodeURIComponent).join("/");
  const api = `/repos/${encodeURIComponent(handle)}/${encodeURIComponent(repo)}/contents/${p}`;
  const res = await gh(token, api, "application/vnd.github.raw+json");
  if (res.status === 404) return null;
  if (!res.ok) throw new GitHubError(res.status, api);
  return await res.text();
}
