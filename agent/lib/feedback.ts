// Feedback (PRD section 6, ADR 0004): one Reaction per Item, the latest tap wins. Recent Reactions
// reach the Cheap filter and the Deep match as Feedback examples; the Profile is never changed.
// Also the Digest keyboard (one numbered row per Item) and Monday's Useful rate line.
import type { Item, OutputType } from "./matching";
import type { Kv } from "./store";
import { DAY } from "./time";

export type Reaction = "up" | "down" | "more";
export const REASONS = ["off_topic", "too_generic", "wrong", "already_knew"] as const;
export type Reason = (typeof REASONS)[number];
export type Tap = Reaction | Reason | "issue" | "no_reason";

export const REASON_LABEL: Record<Reason, string> = {
  off_topic: "off-topic",
  too_generic: "too generic",
  wrong: "wrong",
  already_knew: "already knew",
};

/** What a Feedback record keeps of its Item (the Article snapshot is stored apart). */
export type FeedbackItem = {
  hnId: number;
  title: string;
  url: string | null;
  outputType: OutputType;
  target: string;
  why: string;
  runId: string;
};

export type IssueRef = { repo: string; number: number; url: string };

export type Feedback = FeedbackItem & {
  reaction: Reaction;
  reason?: Reason;
  /** The 👎 reason row is showing in place of the Item's row. */
  reasonOpen?: true;
  issue?: IssueRef;
  /** When the Profile the Item was matched against last changed. */
  profileAt: number;
  createdAt: number;
  updatedAt: number;
};

export const FEEDBACK_KEY = "feedback"; // hash, field = HN id
export const EXAMPLE_WINDOW = 90 * DAY;
export const FILTER_EXAMPLES = 20;
export const DEEP_EXAMPLES = 6;

export const feedbackItem = (it: Item, runId: string): FeedbackItem => ({
  hnId: it.hnId,
  title: it.title,
  url: it.url,
  outputType: it.outputType,
  target: it.target,
  why: it.why,
  runId,
});

/**
 * One tap on an Item's row. Returns the new record, or null when the tap changes nothing: an Issue
 * tap never overwrites a Reaction, and a reason counts only after 👎.
 */
export function applyTap(
  cur: Feedback | null,
  item: FeedbackItem,
  tap: Tap,
  now: number,
  meta: { profileAt: number },
): Feedback | null {
  const fresh = (reaction: Reaction): Feedback => ({
    ...item,
    reaction,
    profileAt: meta.profileAt,
    createdAt: cur?.createdAt ?? now,
    updatedAt: now,
    ...(cur?.issue ? { issue: cur.issue } : {}),
  });
  if (tap === "issue") return cur ? null : fresh("up");
  if (tap === "up" || tap === "more") return cur?.reaction === tap ? null : fresh(tap);
  if (tap === "down") {
    if (cur?.reasonOpen) return null;
    return { ...fresh("down"), reasonOpen: true };
  }
  if (cur?.reaction !== "down") return null;
  const { reasonOpen: _, reason: __, ...rest } = cur;
  return tap === "no_reason"
    ? { ...rest, updatedAt: now }
    : { ...rest, reason: tap, updatedAt: now };
}

export async function readFeedback(store: Kv): Promise<Feedback[]> {
  return Object.values(await store.hgetall<Feedback>(FEEDBACK_KEY));
}

export async function feedbackFor(store: Kv, hnIds: number[]): Promise<Map<number, Feedback>> {
  const all = await store.hgetall<Feedback>(FEEDBACK_KEY);
  return new Map(hnIds.flatMap((id) => (all[id] ? [[id, all[id]] as const] : [])));
}

export async function saveFeedback(store: Kv, f: Feedback): Promise<void> {
  await store.hset(FEEDBACK_KEY, String(f.hnId), f);
}

// ---------------------------------------------------------------- Feedback examples

const positive = (r: Feedback) => r.reaction !== "down";
const filterFed = (r: Feedback) =>
  positive(r) || !r.reason || r.reason === "off_topic" || r.reason === "already_knew";
const deepFed = (r: Feedback) =>
  positive(r) || !r.reason || r.reason === "too_generic" || r.reason === "wrong";

/**
 * Cheap filter: up to 20, every More like this first, then most recent, 👍 and 👎 within 2:1
 * (one side alone fills the block). Deep match: up to 6, most recent, at least 2 positive and 2
 * negative when available. Only the last 90 days count.
 */
export function pickExamples(records: Feedback[], now: number) {
  const recent = records
    .filter((r) => now - r.updatedAt <= EXAMPLE_WINDOW)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const f = recent.filter(filterFed);
  const filter = f.filter((r) => r.reaction === "more").slice(0, FILTER_EXAMPLES);
  const ups = f.filter((r) => r.reaction === "up");
  const downs = f.filter((r) => r.reaction === "down");
  let p = filter.length;
  let n = 0;
  let i = 0;
  let j = 0;
  const onlyOneSide = !downs.length || !(ups.length + p);
  while (filter.length < FILTER_EXAMPLES) {
    const up = ups[i];
    const down = downs[j];
    const canUp = !!up && (onlyOneSide || p + 1 <= 2 * Math.max(n, 1));
    const canDown = !!down && (onlyOneSide || n + 1 <= 2 * Math.max(p, 1));
    if (canUp && (!canDown || (down && up.updatedAt >= down.updatedAt))) {
      filter.push(up);
      i++;
      p++;
    } else if (canDown && down) {
      filter.push(down);
      j++;
      n++;
    } else break;
  }

  const d = recent.filter(deepFed);
  const deep = [...d.filter(positive).slice(0, 2), ...d.filter((r) => !positive(r)).slice(0, 2)];
  for (const r of d) if (deep.length < DEEP_EXAMPLES && !deep.includes(r)) deep.push(r);
  deep.sort((a, b) => b.updatedAt - a.updatedAt);
  return { filter, deep };
}

const reactionText = (r: Feedback) =>
  r.reaction === "up"
    ? "👍"
    : r.reaction === "more"
      ? "👍 more like this"
      : `👎${r.reason ? ` ${REASON_LABEL[r.reason]}` : ""}`;

/** The Cheap filter's block, or "" with no recent Reactions (nothing is seeded). */
export function filterExamplesText(examples: Feedback[]): string {
  if (!examples.length) return "";
  return `<feedback_examples>
The Owner's recent Reactions to Items HN Scout sent (reaction | title). Score Stories like the 👍
ones higher, especially "more like this", and Stories like the 👎 ones lower. "off-topic" means the
subject does not interest them; "already knew" means it was old news to them. These are examples of
taste, not rules: the Profile still decides.
${examples.map((r) => `${reactionText(r)} | ${r.title}`).join("\n")}
</feedback_examples>`;
}

/** The Deep match's block, one per Run, shared by every deep match (a cacheable prefix). */
export function deepExamplesText(examples: Feedback[]): string {
  if (!examples.length) return "";
  return `<feedback_examples>
The Owner's recent Reactions to Items HN Scout sent. Send more Items like the 👍 ones. For 👎:
"too generic" means the advice would fit any project; "wrong" means the link or the facts were off.
Hold new Items to that bar. These are examples, not rules: the Profile still decides.
${examples.map((r) => `- ${reactionText(r)} | ${r.outputType} for ${r.target} | ${r.title} | why: ${r.why}`).join("\n")}
</feedback_examples>`;
}

// ---------------------------------------------------------------- Useful rate (Monday)

export type UsefulRate = {
  rated: number;
  useful: number;
  reasons: Partial<Record<Reason, number>>;
};

/** Items whose latest Reaction falls in [fromMs, toMs): how many were useful, and 👎 reasons. */
export function usefulRate(records: Feedback[], fromMs: number, toMs: number): UsefulRate {
  const rs = records.filter((r) => r.updatedAt >= fromMs && r.updatedAt < toMs);
  const reasons: UsefulRate["reasons"] = {};
  for (const r of rs) if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  return { rated: rs.length, useful: rs.filter(positive).length, reasons };
}

export function usefulRateLine(r: UsefulRate): string {
  if (!r.rated) return "Last week: no Items rated.";
  const reasons = REASONS.filter((k) => r.reasons[k]).map(
    (k) => `${r.reasons[k]} ${REASON_LABEL[k]}`,
  );
  return `Last week: ${r.useful} of ${r.rated} rated Items useful${reasons.length ? ` · 👎: ${reasons.join(", ")}` : ""}`;
}

// ---------------------------------------------------------------- the Digest keyboard

export type Button = { text: string; callback_data: string } | { text: string; url: string };
export type InlineKeyboard = { inline_keyboard: Button[][] };

const ACT: Record<Tap, string> = {
  up: "u",
  down: "d",
  more: "m",
  issue: "i",
  off_topic: "r0",
  too_generic: "r1",
  wrong: "r2",
  already_knew: "r3",
  no_reason: "rx",
};
const TAP_OF = Object.fromEntries(Object.entries(ACT).map(([k, v]) => [v, k])) as Record<
  string,
  Tap
>;

/** `f:<runId>:<index>:<act>`, well under Telegram's 64 bytes (a Run id is about 20). */
export const tapData = (runId: string, index: number, tap: Tap) =>
  `f:${runId}:${index}:${ACT[tap]}`;

export function parseTapData(data: string): { runId: string; index: number; tap: Tap } | null {
  const m = /^f:([\w-]+):(\d+):(\w+)$/.exec(data);
  const tap = m?.[3] ? TAP_OF[m[3]] : undefined;
  if (!m?.[1] || !tap) return null;
  return { runId: m[1], index: Number(m[2]), tap };
}

const SHORT_REASON: Record<Reason, string> = {
  off_topic: "off-topic",
  too_generic: "generic",
  wrong: "wrong",
  already_knew: "knew it",
};

/** One row per Item; a 👎 with its reason row open shows the reasons instead. */
export function digestKeyboard(
  runId: string,
  items: Item[],
  feedback: Map<number, Feedback>,
  issueButton: boolean,
): InlineKeyboard {
  const rows = items.map((it, i): Button[] => {
    const n = i + 1;
    const f = feedback.get(it.hnId);
    const b = (text: string, tap: Tap) => ({ text, callback_data: tapData(runId, i, tap) });
    if (f?.reasonOpen) {
      return [...REASONS.map((r) => b(`${n} ${SHORT_REASON[r]}`, r)), b("↩", "no_reason")];
    }
    const mark = (r: Reaction) => (f?.reaction === r ? " ✓" : "");
    const row: Button[] = [
      b(`${n} 👍${mark("up")}`, "up"),
      b(
        `${n} 👎${f?.reaction === "down" && f.reason ? ` ${SHORT_REASON[f.reason]}` : mark("down")}`,
        "down",
      ),
      b(`${n} More${mark("more")}`, "more"),
    ];
    if (f?.issue) row.push({ text: `${n} #${f.issue.number}`, url: f.issue.url });
    else if (issueButton && it.outputType === "improvement") row.push(b(`${n} Issue`, "issue"));
    return row;
  });
  return { inline_keyboard: rows };
}
