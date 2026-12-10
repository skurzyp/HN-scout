// The daily Run (PRD sections 2, 3 and 5): a standalone eve workflow started with start() by the tick
// and by /run. One durable step per Deep match, no agent session (ADR 0005). The workflow must be a
// named export: eve rejects `export default` for "use workflow" functions.
import { FatalError } from "eve/workflow";
import { alertFooter } from "./alerts";
import { articleFor, savePending } from "./article";
import { loadConfig } from "./config";
import { CostCapReached, CostLedger } from "./cost";
import {
  deepExamplesText,
  digestKeyboard,
  filterExamplesText,
  pickExamples,
  readFeedback,
  usefulRate,
  usefulRateLine,
} from "./feedback";
import { issuesEnabled } from "./github-issues";
import { fetchWindow, type Story, topComments } from "./hn";
import { structured } from "./llm";
import {
  cheapFilterPrompt,
  DeepSchema,
  deepMatchPrompt,
  FilterSchema,
  type Item,
  pickItems,
  toItem,
  topCandidates,
} from "./matching";
import { loadProfile, type Profile } from "./profile";
import { endRun, K, LOCK_TTL } from "./runs";
import { kv } from "./store";
import { formatDigest, sendHtml, sendText } from "./telegram";
import { DAY, HOUR, localDate, localTime } from "./time";

export type RunInput = { runId: string; manual: boolean };

type Plan = {
  kind: "scheduled" | "extra";
  startedAt: number;
  fromSec: number;
  toSec: number;
  profile: Profile;
  fetched: number;
  fresh: number;
  candidates: Story[];
  filteredOut: number[]; // evaluated by the Cheap filter, not deep-matched
  cappedBefore: boolean;
  /** The Deep match's Feedback examples block, one per Run ("" with no recent Reactions). */
  deepExamples: string;
  usd: number;
  tokens: number;
};

/** The stored Digest (`digest:<runId>`, 90 days): what Reactions and Issue proposals read. */
export type DigestRecord = {
  kind: Plan["kind"];
  items: Item[];
  messageIds: number[];
  sentAt: number;
  /** When the Profile its Items were matched against last changed. */
  profileAt?: number;
};

type DeepResult = {
  id: number;
  capped: boolean;
  item: Item | null;
  usd: number;
  tokens: number;
  article: string;
};

export async function dailyRun(input: RunInput) {
  "use workflow";
  try {
    const plan = await prepareRun(input);
    const results: DeepResult[] = [];
    let capped = plan.cappedBefore;
    for (const story of plan.candidates) {
      if (capped) break;
      const r = await deepMatchStory(story, plan.profile, plan.deepExamples);
      if (r.capped) capped = true;
      else results.push(r);
    }
    return await finishRun(input, plan, results, capped);
  } catch (e) {
    await failRun(input.runId, e instanceof Error ? e.message : String(e));
    throw e;
  }
}

async function prepareRun(input: RunInput): Promise<Plan> {
  "use step";
  const store = kv();
  const config = await loadConfig(store);
  const now = Date.now();
  const ledger = new CostLedger(store, config.costCapUsd, config.timeZone);
  const lastSent = await store.get<number>(K.digestLast);
  const today = localDate(now, config.timeZone);
  // /run after today's Digest runs a fresh window as an extra Digest; otherwise it is today's Run.
  const kind =
    input.manual && lastSent !== null && localDate(lastSent, config.timeZone) === today
      ? "extra"
      : "scheduled";
  // The window ends 4 h before the Run, so young Stories have time to reach the points threshold.
  const toSec = Math.floor((now - 4 * HOUR) / 1000);
  const fromSec = (await store.get<number>(K.windowEnd)) ?? toSec - 24 * 3600;
  const plan: Plan = {
    kind,
    startedAt: now,
    fromSec,
    toSec,
    profile: await loadProfile(store),
    fetched: 0,
    fresh: 0,
    candidates: [],
    filteredOut: [],
    cappedBefore: false,
    deepExamples: "",
    usd: 0,
    tokens: 0,
  };
  if (!(await ledger.canSpend())) return { ...plan, cappedBefore: true };
  if (fromSec >= toSec) return plan;

  const stories = await fetchWindow(fromSec, toSec, config.pointsThreshold);
  const seen = await store.smismember(
    K.seen,
    stories.map((s) => String(s.id)),
  );
  const fresh = stories.filter((_, i) => !seen[i]);
  plan.fetched = stories.length;
  plan.fresh = fresh.length;
  if (!fresh.length) return plan;

  // Recent Reactions as Feedback examples (ADR 0004); the Profile itself is never changed by them.
  const examples = pickExamples(await readFeedback(store), now);
  plan.deepExamples = deepExamplesText(examples.deep);

  try {
    const res = await structured({
      config,
      ledger,
      slot: "filter",
      schema: FilterSchema,
      name: "cheap_filter",
      ...cheapFilterPrompt(plan.profile, fresh, filterExamplesText(examples.filter)),
    });
    const candidates = topCandidates(fresh, res.output.scores, config.deepMatchCap);
    const ids = new Set(candidates.map((c) => c.id));
    return {
      ...plan,
      candidates,
      filteredOut: fresh.filter((s) => !ids.has(s.id)).map((s) => s.id),
      usd: res.usd ?? 0,
      tokens: res.usage.inputTokens + res.usage.outputTokens,
    };
  } catch (e) {
    if (e instanceof CostCapReached) return { ...plan, cappedBefore: true };
    throw e;
  }
}

async function deepMatchStory(
  story: Story,
  profile: Profile,
  examples: string,
): Promise<DeepResult> {
  "use step";
  const config = await loadConfig(kv());
  const ledger = new CostLedger(kv(), config.costCapUsd, config.timeZone);
  const none = { id: story.id, item: null, usd: 0, tokens: 0, article: "" };
  if (!(await ledger.canSpend())) return { ...none, capped: true };
  const [article, comments] = await Promise.all([
    articleFor(story),
    topComments(story.id).catch(() => []),
  ]);
  try {
    const res = await structured({
      config,
      ledger,
      slot: "deepMatch",
      schema: DeepSchema,
      name: "deep_match",
      ...deepMatchPrompt(profile, story, article, comments, examples),
    });
    const item = toItem(story, res.output, article.basedOn);
    // What this match read, in case the Item gets a Reaction (Article snapshots).
    if (item) await savePending(kv(), story.id, article, comments);
    return {
      id: story.id,
      capped: false,
      item,
      usd: res.usd ?? 0,
      tokens: res.usage.inputTokens + res.usage.outputTokens,
      article: article.status,
    };
  } catch (e) {
    if (e instanceof CostCapReached) return { ...none, capped: true };
    throw e;
  }
}

async function finishRun(input: RunInput, plan: Plan, results: DeepResult[], capped: boolean) {
  "use step";
  const store = kv();
  const config = await loadConfig(store);
  const now = Date.now();
  const t = localTime(now, config.timeZone);
  const cap = `$${config.costCapUsd.toFixed(2)}`;
  const items = pickItems(results.flatMap((r) => (r.item ? [r.item] : [])));
  const attempt = (await store.get<{ runId: string; replyTo?: string }[]>(K.attempts))?.find(
    (a) => a.runId === input.runId,
  );
  const replyTo = attempt?.replyTo;

  // The Run lock must still hold this Run's id, or a stalled Run could send after its replacement.
  if ((await store.get<string>(K.runLock)) !== input.runId) throw new FatalError("superseded");
  await store.pexpire(K.runLock, LOCK_TTL);

  let texts: string[];
  if (plan.cappedBefore) {
    texts = [`Daily cost cap (${cap}) was reached before this Run, so there is no Digest.`];
  } else if (plan.kind === "extra" && !items.length) {
    // The newest Digest that went out today. digest:last alone can be the onboarding marker (a
    // Profile built after the digest time), which is no Digest, and it ignores extra Digests.
    const today = localDate(now, config.timeZone);
    const recent = await store.lrange<{ kind: string; items?: number; finishedAt: number }>(
      K.runs,
      0,
      19,
    );
    const sent = recent.find(
      (r) =>
        (r.kind === "scheduled" || r.kind === "extra") &&
        (r.items ?? 0) > 0 &&
        localDate(r.finishedAt, config.timeZone) === today,
    );
    const last = sent?.finishedAt ?? (await store.get<number>(K.digestLast));
    texts = [
      `Nothing new since today's Digest at ${last ? localTime(last, config.timeZone).hhmm : "?"}.`,
    ];
  } else {
    const footer: string[] = [];
    if (capped) {
      footer.push(
        `Daily cost cap (${cap}) reached after ${results.length} of ${plan.candidates.length} deep matches.`,
      );
    }
    if (!plan.profile.stated.interests)
      footer.push("Tip: add your interests so I can send Worth reading Items too.");
    if (plan.kind === "scheduled" && t.weekday === "Mon")
      footer.push(usefulRateLine(usefulRate(await readFeedback(store), now - 7 * DAY, now)));
    footer.push(...(await alertFooter(store, config, now)));
    texts = formatDigest(`HN Scout · ${t.weekday} ${t.date}`, items, footer);
  }
  // The feedback keyboard sits under the last part: one numbered row per Item.
  const keyboard = items.length
    ? digestKeyboard(input.runId, items, new Map(), issuesEnabled())
    : null;
  const messageIds: number[] = [];
  for (const [i, text] of texts.entries()) {
    const opts = {
      ...(i === 0 && replyTo ? { replyTo } : {}),
      ...(i === texts.length - 1 && keyboard ? { replyMarkup: keyboard } : {}),
    };
    messageIds.push(await sendHtml(text, opts));
  }

  // Recorded right after the send: a duplicate needs a crash in this gap (at-least-once send).
  const digest: DigestRecord = {
    kind: plan.kind,
    items,
    messageIds,
    sentAt: now,
    profileAt: Math.max(plan.profile.builtAt ?? 0, plan.profile.stated.updatedAt ?? 0),
  };
  await store.set(`digest:${input.runId}`, digest, { px: 90 * DAY });
  if (plan.kind === "scheduled") await store.set(K.digestLast, now);
  if (!plan.cappedBefore) {
    // Seen only after the send, so a failed Run's Stories are evaluated again by the retry.
    await store.sadd(K.seen, [...plan.filteredOut, ...results.map((r) => r.id)].map(String));
    await store.set(K.windowEnd, plan.toSec);
  }
  const status = capped ? "capped" : "sent";
  await store.lpushTrim(
    K.runs,
    {
      runId: input.runId,
      kind: plan.kind,
      manual: input.manual,
      startedAt: plan.startedAt,
      finishedAt: now,
      status,
      window: [plan.fromSec, plan.toSec],
      fetched: plan.fetched,
      fresh: plan.fresh,
      deepMatches: results.length,
      items: items.length,
      articles: results.map((r) => r.article),
      tokens: plan.tokens + results.reduce((s, r) => s + r.tokens, 0),
      usd: plan.usd + results.reduce((s, r) => s + r.usd, 0),
      models: { filter: config.slots.filter.model, deepMatch: config.slots.deepMatch.model },
    },
    200,
  );
  await endRun(store, config, input.runId, status);
  return { status, items: items.length };
}

async function failRun(runId: string, error: string) {
  "use step";
  const store = kv();
  const config = await loadConfig(store);
  try {
    await endRun(store, config, runId, "failed", error);
  } catch (e) {
    // Last resort: the Owner should still hear about it, since Hobby keeps logs for only an hour.
    await sendText(
      `Run ${runId} failed: ${error} (and recording it failed: ${(e as Error).message})`,
    );
  }
}
