// PROTOTYPE, throwaway. HN scout (PRD section 2): Algolia for the window, the HN API for ranked top
// comments, and the article text. All real, free, unauthenticated.
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { getJson } from "./http";

export type Story = {
  id: number;
  title: string;
  url: string | null;
  points: number;
  createdAt: number;
  storyText: string | null;
};

type AlgoliaHit = {
  objectID: string;
  title: string;
  url: string | null;
  points: number;
  created_at_i: number;
  story_text: string | null;
};

export async function fetchWindow(fromSec: number, toSec: number, minPoints: number): Promise<{ stories: Story[]; pages: number; nbHits: number }> {
  const stories: Story[] = [];
  let page = 0;
  let nbPages = 1;
  let nbHits = 0;
  while (page < nbPages) {
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=1000&page=${page}&numericFilters=${encodeURIComponent(
      `created_at_i>${fromSec},created_at_i<=${toSec},points>=${minPoints}`,
    )}`;
    const r = await getJson<{ hits: AlgoliaHit[]; nbPages: number; nbHits: number }>(url);
    if (!r.body) break;
    nbPages = r.body.nbPages;
    nbHits = r.body.nbHits;
    for (const h of r.body.hits)
      stories.push({
        id: Number(h.objectID),
        title: h.title,
        url: h.url,
        points: h.points,
        createdAt: h.created_at_i,
        storyText: h.story_text,
      });
    page++;
  }
  return { stories, pages: page, nbHits };
}

type Item = { id: number; kids?: number[]; text?: string; dead?: boolean; deleted?: boolean };

export async function topComments(id: number, n = 10): Promise<{ texts: string[]; requests: number }> {
  const item = (await getJson<Item>(`https://hacker-news.firebaseio.com/v0/item/${id}.json`)).body;
  const kids = item?.kids?.slice(0, n) ?? [];
  const texts: string[] = [];
  for (const k of kids) {
    const c = (await getJson<Item>(`https://hacker-news.firebaseio.com/v0/item/${k}.json`)).body;
    if (c?.text && !c.dead && !c.deleted) texts.push(c.text.replace(/<[^>]+>/g, " ").slice(0, 1500));
  }
  return { texts, requests: 1 + kids.length };
}

export async function articleText(url: string | null): Promise<{ status: string; text: string }> {
  if (!url) return { status: "no_url", text: "" };
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; hn-scout-prototype)" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { status: `http_${res.status}`, text: "" };
    if (!(res.headers.get("content-type") ?? "").includes("html")) return { status: "not_html", text: "" };
    const { document } = parseHTML(await res.text());
    const art = new Readability(document as unknown as Document).parse();
    const text = (art?.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length < 500) return { status: "too_short", text };
    return { status: "ok", text: text.slice(0, 40_000) }; // ~10K tokens, PRD's cut
  } catch (e) {
    return { status: `error_${(e as Error).name}`, text: "" };
  }
}
