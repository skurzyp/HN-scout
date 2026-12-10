// Article text for the Deep match (PRD section 2, #12): Readability over linkedom. About a quarter
// of linked Stories give too little text; those are judged from the HN discussion instead.
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { type Story, topComments } from "./hn";
import type { Kv } from "./store";
import { DAY } from "./time";

export type Article = { basedOn: "article" | "discussion"; status: string; text: string };

const MAX_CHARS = 40_000; // ~10K tokens; longer articles are cut
const MIN_CHARS = 1_500;

export async function articleFor(story: Story): Promise<Article> {
  if (!story.url) {
    const text = story.storyText ?? "";
    return { basedOn: text.length >= 200 ? "article" : "discussion", status: "ask_hn", text };
  }
  try {
    const res = await fetch(story.url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; hn-scout)" },
      signal: AbortSignal.timeout(10_000),
      redirect: "follow",
    });
    if (!res.ok) return { basedOn: "discussion", status: `http_${res.status}`, text: "" };
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("html")) return { basedOn: "discussion", status: "not_html", text: "" };
    const { document } = parseHTML(await res.text());
    const parsed = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
    ).parse();
    const text = (parsed?.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length < MIN_CHARS) return { basedOn: "discussion", status: "too_short", text };
    return { basedOn: "article", status: "ok", text: text.slice(0, MAX_CHARS) };
  } catch (e) {
    return {
      basedOn: "discussion",
      status: (e as Error).name === "TimeoutError" ? "timeout" : "fetch_error",
      text: "",
    };
  }
}

// ---------------------------------------------------------------- Article snapshots (PRD section 6)
// What the Deep match read, kept for Items with a Reaction or an Issue proposal so the eval set's
// rolling slice can replay them: 90 days, at most the 200 newest. The Deep match leaves a pending
// copy for each Item it sends; the first Reaction keeps it, or fetches again if it has expired.

export type Snapshot = {
  hnId: number;
  article: string;
  basedOn: string;
  comments: string[];
  savedAt: number;
};

const SNAP = {
  pending: (hnId: number) => `snapshot:pending:${hnId}`,
  kept: (hnId: number) => `snapshot:${hnId}`,
  list: "snapshots", // kept HN ids, newest first
};
const PENDING_TTL = 7 * DAY;
const KEEP_TTL = 90 * DAY;
const MAX_SNAPSHOTS = 200;

export async function savePending(
  store: Kv,
  hnId: number,
  article: Article,
  comments: string[],
): Promise<void> {
  const snap: Snapshot = {
    hnId,
    article: article.text,
    basedOn: article.basedOn,
    comments,
    savedAt: Date.now(),
  };
  await store.set(SNAP.pending(hnId), snap, { px: PENDING_TTL });
}

/** The Item's snapshot, saved now if it has none yet. */
export async function ensureSnapshot(store: Kv, story: Story): Promise<Snapshot> {
  const kept = await store.get<Snapshot>(SNAP.kept(story.id));
  if (kept) return kept;
  let snap = await store.get<Snapshot>(SNAP.pending(story.id));
  if (!snap) {
    const [article, comments] = await Promise.all([
      articleFor(story),
      topComments(story.id).catch(() => []),
    ]);
    snap = {
      hnId: story.id,
      article: article.text,
      basedOn: article.basedOn,
      comments,
      savedAt: 0,
    };
  }
  snap = { ...snap, savedAt: Date.now() };
  await store.set(SNAP.kept(story.id), snap, { px: KEEP_TTL });
  const ids = await store.lrange<number>(SNAP.list, 0, MAX_SNAPSHOTS);
  for (const old of ids.slice(MAX_SNAPSHOTS - 1)) await store.del(SNAP.kept(old));
  await store.lpushTrim(SNAP.list, story.id, MAX_SNAPSHOTS);
  await store.del(SNAP.pending(story.id));
  return snap;
}
