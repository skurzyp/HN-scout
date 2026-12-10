// Issue proposals' GitHub side (PRD section 6). The only reader of GITHUB_ISSUES_TOKEN: without it
// the Issue button is left out of the Digest keyboard.

const API = "https://api.github.com";

export const issuesEnabled = () => !!process.env.GITHUB_ISSUES_TOKEN;

function token(): string {
  const t = process.env.GITHUB_ISSUES_TOKEN;
  if (!t) throw new Error("GITHUB_ISSUES_TOKEN is not set");
  return t;
}

const headers = () => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token()}`,
  "x-github-api-version": "2022-11-28",
  "user-agent": "hn-scout",
});

const repoPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const issuesLink = (owner: string, repo: string) =>
  `https://github.com/${owner}/${repo}/issues`;

/** Exists, public, not archived, issues enabled. Null when it can take an issue, else the reason. */
export async function repoProblem(owner: string, repo: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`${API}${repoPath(owner, repo)}`, {
      headers: headers(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return `GitHub could not be reached (${(e as Error).name})`;
  }
  if (res.status === 404) return `${owner}/${repo} does not exist`;
  if (!res.ok) return `GitHub answered ${res.status} for ${owner}/${repo}`;
  const r = (await res.json()) as { private: boolean; archived: boolean; has_issues: boolean };
  if (r.private) return `${repo} is private`;
  if (r.archived) return `${repo} is archived`;
  if (!r.has_issues) return `${repo} has issues turned off`;
  return null;
}

export type CreateResult =
  | { result: "created"; number: number; url: string }
  /** A 4xx: no issue was created, so Apply can be tapped again. */
  | { result: "refused"; reason: string }
  /** A timeout, a dropped connection or a 5xx: the issue may exist anyway, so nothing retries. */
  | { result: "unclear"; reason: string };

const REFUSED: Record<number, string> = {
  401: "GitHub rejected GITHUB_ISSUES_TOKEN (401)",
  403: "the token may not create issues here (403): give it Issues: write on this repo",
  404: "GitHub can't find the repo with this token (404)",
  410: "issues are turned off for this repo (410)",
  422: "GitHub refused the title or body (422)",
};

export async function createIssue(
  owner: string,
  repo: string,
  title: string,
  body: string,
): Promise<CreateResult> {
  let res: Response;
  try {
    res = await fetch(`${API}${repoPath(owner, repo)}/issues`, {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      body: JSON.stringify({ title, body }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    return { result: "unclear", reason: (e as Error).name };
  }
  if (res.status === 201) {
    const j = (await res.json()) as { number: number; html_url: string };
    return { result: "created", number: j.number, url: j.html_url };
  }
  if (res.status >= 400 && res.status < 500) {
    let detail = "";
    try {
      detail = ((await res.json()) as { message?: string }).message ?? "";
    } catch {}
    const base = REFUSED[res.status] ?? `GitHub refused it (${res.status})`;
    return {
      result: "refused",
      reason: detail && res.status === 422 ? `${base}: ${detail}` : base,
    };
  }
  return { result: "unclear", reason: `GitHub answered ${res.status}` };
}
