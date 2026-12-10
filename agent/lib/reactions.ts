// Taps on the Digest keyboard (PRD section 6): record the Reaction, redraw the whole keyboard (the
// other rows stay as they are) and keep the Article snapshot on an Item's first Reaction.
import { ensureSnapshot } from "./article";
import type { DigestRecord } from "./daily-run";
import {
  applyTap,
  digestKeyboard,
  type Feedback,
  feedbackFor,
  feedbackItem,
  saveFeedback,
  type Tap,
} from "./feedback";
import { issuesEnabled } from "./github-issues";
import type { Story } from "./hn";
import type { Item } from "./matching";
import { K } from "./runs";
import type { Kv } from "./store";
import { botApi } from "./telegram";

export type DigestItem = { runId: string; index: number; digest: DigestRecord; item: Item };

export const digestKey = (runId: string) => `digest:${runId}`;

/** The Item at `index` of a stored Digest; null once the Digest has expired (90 days). */
export async function digestItem(
  store: Kv,
  runId: string,
  index: number,
): Promise<DigestItem | null> {
  const digest = await store.get<DigestRecord>(digestKey(runId));
  const item = digest?.items[index];
  return digest && item ? { runId, index, digest, item } : null;
}

/** An Item from any stored Digest, by HN id (a Conversation request names an Item). */
export async function findItem(store: Kv, hnId: number): Promise<DigestItem | null> {
  const runs = await store.lrange<{ runId: string; items?: number }>(K.runs, 0, 199);
  for (const r of runs) {
    if (!r.items) continue;
    const digest = await store.get<DigestRecord>(digestKey(r.runId));
    const index = digest?.items.findIndex((it) => it.hnId === hnId) ?? -1;
    const item = digest?.items[index];
    if (digest && item) return { runId: r.runId, index, digest, item };
  }
  return null;
}

export const storyOf = (item: Item): Story => ({
  id: item.hnId,
  title: item.title,
  url: item.url,
  points: 0,
  createdAt: 0,
  storyText: null,
});

/** Records one tap. `first` is true when the Item had no Feedback record before. */
export async function recordTap(
  store: Kv,
  d: DigestItem,
  tap: Tap,
  now: number,
): Promise<{ feedback: Feedback | null; changed: boolean; first: boolean }> {
  const cur = (await feedbackFor(store, [d.item.hnId])).get(d.item.hnId) ?? null;
  const next = applyTap(cur, feedbackItem(d.item, d.runId), tap, now, {
    profileAt: d.digest.profileAt ?? 0,
  });
  if (next) await saveFeedback(store, next);
  return { feedback: next ?? cur, changed: !!next, first: !cur && !!next };
}

/** Keeps the snapshot of an Item's first Reaction; a failure must not fail the tap. */
export async function keepSnapshot(store: Kv, item: Item): Promise<void> {
  await ensureSnapshot(store, storyOf(item)).catch((e) =>
    console.warn(`[feedback] snapshot of ${item.hnId} failed: ${(e as Error).message}`),
  );
}

/** Redraws the Digest's keyboard from the stored Feedback. */
export async function refreshKeyboard(store: Kv, runId: string, digest: DigestRecord) {
  const messageId = digest.messageIds[digest.messageIds.length - 1];
  if (!messageId) return;
  const feedback = await feedbackFor(
    store,
    digest.items.map((it) => it.hnId),
  );
  await botApi("editMessageReplyMarkup", {
    chat_id: process.env.TELEGRAM_OWNER_ID,
    message_id: messageId,
    reply_markup: digestKeyboard(runId, digest.items, feedback, issuesEnabled()),
  }).catch((e) => {
    if (!/not modified/i.test((e as Error).message))
      console.warn(`[feedback] keyboard of ${runId}: ${(e as Error).message}`);
  });
}
