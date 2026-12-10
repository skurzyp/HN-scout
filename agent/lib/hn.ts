// HN scout (PRD section 2): Algolia for the Run's window, the official HN API for ranked top comments.
import { parseHTML } from "linkedom";

export type Story = {
  id: number;
  title: string;
  url: string | null;
  points: number;
  createdAt: number; // seconds
  storyText: string | null; // Ask HN body
};

type AlgoliaHit = {
  objectID: string;
  title: string;
  url: string | null;
  points: number;
  created_at_i: number;
  story_text: string | null;
};

const UA = { "user-agent": "hn-scout (+https://github.com/skurzyp/HN-scout)" };

export function htmlToText(html: string): string {
  if (!html) return "";
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  return (document.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** Stories created in (fromSec, toSec] with at least `minPoints`, newest first. */
export async function fetchWindow(
  fromSec: number,
  toSec: number,
  minPoints: number,
): Promise<Story[]> {
  const stories: Story[] = [];
  for (let page = 0, pages = 1; page < pages; page++) {
    const filters = `created_at_i>${fromSec},created_at_i<=${toSec},points>=${minPoints}`;
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=1000&page=${page}&numericFilters=${encodeURIComponent(filters)}`;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Algolia HTTP ${res.status}`);
    const body = (await res.json()) as { hits: AlgoliaHit[]; nbPages: number };
    pages = body.nbPages;
    for (const h of body.hits) {
      stories.push({
        id: Number(h.objectID),
        title: h.title,
        url: h.url || null,
        points: h.points,
        createdAt: h.created_at_i,
        storyText: h.story_text ? htmlToText(h.story_text) : null,
      });
    }
  }
  return stories;
}

type HnItem = { id: number; kids?: number[]; text?: string; dead?: boolean; deleted?: boolean };

async function item(id: number): Promise<HnItem | null> {
  const res = await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, {
    headers: UA,
    signal: AbortSignal.timeout(10_000),
  });
  return res.ok ? ((await res.json()) as HnItem | null) : null;
}

/** The first `n` live top-level comments, in HN's ranked display order. */
export async function topComments(storyId: number, n = 10): Promise<string[]> {
  const story = await item(storyId);
  const kids = story?.kids ?? [];
  const out: string[] = [];
  // Dead and deleted ids are skipped (about 1 in 6), so read a little past n.
  for (let i = 0; i < kids.length && out.length < n; i += n) {
    const batch = await Promise.all(kids.slice(i, i + n).map((k) => item(k).catch(() => null)));
    for (const c of batch) {
      if (c?.text && !c.dead && !c.deleted && out.length < n)
        out.push(htmlToText(c.text).slice(0, 1500));
    }
  }
  return out;
}
