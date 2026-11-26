// PROTOTYPE, throwaway. fetch with a disk cache (.cache/, "PROTOTYPE, wipe me") so re-running the
// simulation does not burn GitHub's 60 requests/hour unauthenticated limit. Counts real requests.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const DIR = new URL("../../.cache/", import.meta.url).pathname;
export const requests: Record<string, number> = {};

export async function getJson<T>(url: string, init?: RequestInit & { noCache?: boolean }): Promise<{ status: number; body: T | null; headers: Record<string, string> }> {
  const key = createHash("sha1").update(url + (init?.body ?? "")).digest("hex");
  const file = `${DIR}${key}.json`;
  if (!init?.noCache && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const host = new URL(url).host;
  requests[host] = (requests[host] ?? 0) + 1;
  const res = await fetch(url, { ...init, headers: { "user-agent": "hn-scout-prototype", ...(init?.headers ?? {}) } });
  const text = await res.text();
  let body: T | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text as T;
  }
  const headers: Record<string, string> = {};
  for (const h of ["x-ratelimit-remaining", "x-ratelimit-limit", "content-type"]) {
    const v = res.headers.get(h);
    if (v) headers[h] = v;
  }
  const out = { status: res.status, body, headers };
  if (res.ok) {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(out));
  }
  return out;
}
