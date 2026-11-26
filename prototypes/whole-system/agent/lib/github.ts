// PROTOTYPE, throwaway. Profile builder inputs (PRD section 1) from the GitHub REST API, plus the
// Watched dependencies (section 8). Runs unauthenticated here (60 req/h); responses are disk-cached.
import { getJson } from "./http";

const API = "https://api.github.com";
const H = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
export const ghLog: { url: string; status: number; remaining?: string }[] = [];

async function gh<T>(path: string) {
  const r = await getJson<T>(`${API}${path}`, { headers: H });
  ghLog.push({ url: path, status: r.status, remaining: r.headers["x-ratelimit-remaining"] });
  return r;
}

export type Repo = { name: string; fork: boolean; archived: boolean; pushed_at: string; default_branch: string; private: boolean };

export async function listRepos(handle: string) {
  const r = await gh<Repo[]>(`/users/${handle}/repos?per_page=100&type=owner&sort=pushed`);
  return Array.isArray(r.body) ? r.body : [];
}

export function selectRepos(repos: Repo[], s: { repos: "all" | string[]; activeWithinMonths: number; includeForks: boolean; exclude: string[] }, now: number) {
  const cutoff = now - s.activeWithinMonths * 30 * 86_400_000;
  return repos.filter((r) => {
    if (s.exclude.includes(r.name)) return false;
    if (s.repos !== "all") return s.repos.includes(r.name);
    if (r.fork && !s.includeForks) return false;
    if (r.archived) return false;
    return Date.parse(r.pushed_at) >= cutoff;
  });
}

const MANIFESTS = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements\.txt|poetry\.lock|uv\.lock|go\.mod|Cargo\.toml|Cargo\.lock|bun\.lock)$/;
const SKIP = /(^|\/)(node_modules|vendor|examples?|test|tests|__tests__|fixtures?|testdata)\//;

export type RepoFacts = {
  name: string;
  readme: string;
  languages: string[];
  commits: string[];
  files: Record<string, string>; // dependency files by path
  notes: string[]; // things that went wrong, for the report
  requests: number;
};

export async function repoFacts(owner: string, repo: Repo): Promise<RepoFacts> {
  const notes: string[] = [];
  let requests = 0;
  const call = async <T>(p: string) => {
    requests++;
    return gh<T>(p);
  };
  const readmeR = await call<{ content?: string }>(`/repos/${owner}/${repo.name}/readme`);
  const readme = readmeR.body?.content ? Buffer.from(readmeR.body.content, "base64").toString("utf8").slice(0, 6000) : "";
  const langs = await call<Record<string, number>>(`/repos/${owner}/${repo.name}/languages`);
  const commits = await call<{ commit: { message: string } }[]>(`/repos/${owner}/${repo.name}/commits?per_page=30`);
  const tree = await call<{ tree: { path: string; type: string; size?: number; sha: string }[]; truncated: boolean }>(
    `/repos/${owner}/${repo.name}/git/trees/${repo.default_branch}?recursive=1`,
  );
  if (tree.body?.truncated) notes.push("tree truncated: dependency files may be missed");
  const files: Record<string, string> = {};
  for (const e of tree.body?.tree ?? []) {
    if (e.type !== "blob" || !MANIFESTS.test(e.path) || SKIP.test(e.path)) continue;
    // Contents API refuses files over 1 MB as base64; the blobs API goes to 100 MB. Lockfiles get big.
    const blob = await call<{ content?: string; encoding?: string; size?: number }>(`/repos/${owner}/${repo.name}/git/blobs/${e.sha}`);
    if (blob.body?.content) files[e.path] = Buffer.from(blob.body.content, "base64").toString("utf8");
    else notes.push(`could not read ${e.path} (${blob.status})`);
    if ((e.size ?? 0) > 1_000_000) notes.push(`${e.path} is ${(e.size! / 1e6).toFixed(1)} MB: over the Contents API limit, read via blobs`);
  }
  return {
    name: repo.name,
    readme,
    languages: Object.keys(langs.body ?? {}),
    commits: Array.isArray(commits.body) ? commits.body.map((c) => c.commit.message.split("\n")[0]) : [],
    files,
    notes,
    requests,
  };
}
