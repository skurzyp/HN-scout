// Run reliability (PRD section 5): the due rule, attempts counted at start, the Run lock holding the
// Run id, and the failure lines. Every time is a stored instant read in the current time zone.
import type { Config } from "./config";
import type { Kv } from "./store";
import { sendText } from "./telegram";
import { localDate, localTime, MINUTE } from "./time";

export const K = {
  digestLast: "digest:last", // send instant of the last scheduled Digest
  attempts: "digest:attempts", // recent Attempts, newest last
  gaveUp: "digest:gaveUp", // instant the 3-failures line was sent
  runLock: "run:lock", // the Run id, only while a Run is in progress
  windowEnd: "window:end", // seconds; where the next Run's window starts
  seen: "seen", // set of evaluated HN ids
  runs: "runs", // Run records, newest first
} as const;

export const LOCK_TTL = 30 * MINUTE;
export const MAX_ATTEMPTS = 3;

export type Outcome = "running" | "sent" | "capped" | "failed";
export type Attempt = {
  runId: string;
  at: number;
  manual: boolean;
  outcome: Outcome;
  error?: string;
  replyTo?: string;
};

const sent = (a: Attempt) => a.outcome === "sent" || a.outcome === "capped";

export function scheduledAttemptsToday(
  attempts: Attempt[],
  now: number,
  timeZone: string,
): Attempt[] {
  const today = localDate(now, timeZone);
  return attempts.filter((a) => !a.manual && localDate(a.at, timeZone) === today);
}

export type DueInput = {
  now: number;
  timeZone: string;
  digestTime: string;
  /** Until the first Profile build finishes, ticks skip the Digest. */
  profileReady: boolean;
  /** The last scheduled Digest's send instant, or the onboarding "today done" instant. */
  lastSentAt: number | null;
  attempts: Attempt[];
};

/** Is today's scheduled Run due? A Profile exists, past digest time, not sent today, fewer than 3 unsent attempts. */
export function isRunDue(s: DueInput): { due: boolean; reason: string } {
  if (!s.profileReady) return { due: false, reason: "no Profile yet" };
  const t = localTime(s.now, s.timeZone);
  if (t.hhmm < s.digestTime) return { due: false, reason: `before digest time ${s.digestTime}` };
  if (s.lastSentAt !== null && localDate(s.lastSentAt, s.timeZone) >= t.date) {
    return { due: false, reason: "today's Digest already went out" };
  }
  const unsent = scheduledAttemptsToday(s.attempts, s.now, s.timeZone).filter((a) => !sent(a));
  if (unsent.length >= MAX_ATTEMPTS)
    return { due: false, reason: `${MAX_ATTEMPTS} attempts today` };
  return { due: true, reason: unsent.length ? `retry ${unsent.length + 1}` : "due" };
}

const newRunId = (now: number) =>
  `run-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** Takes the Run lock and records the attempt at start. Null when another Run holds the lock. */
export async function beginRun(
  store: Kv,
  opts: { now: number; manual: boolean; replyTo?: string },
): Promise<string | null> {
  const runId = newRunId(opts.now);
  if (!(await store.set(K.runLock, runId, { nx: true, px: LOCK_TTL }))) return null;
  const attempts = (await store.get<Attempt[]>(K.attempts)) ?? [];
  attempts.push({
    runId,
    at: opts.now,
    manual: opts.manual,
    outcome: "running",
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
  });
  await store.set(K.attempts, attempts.slice(-30));
  return runId;
}

/** Records how a Run ended, releases its lock and sends the failure line when one is due. */
export async function endRun(
  store: Kv,
  config: Config,
  runId: string,
  outcome: Exclude<Outcome, "running">,
  error?: string,
  now = Date.now(),
): Promise<void> {
  const attempts = (await store.get<Attempt[]>(K.attempts)) ?? [];
  const attempt = attempts.find((a) => a.runId === runId);
  if (attempt && attempt.outcome === "running") {
    attempt.outcome = outcome;
    if (error) attempt.error = error;
    await store.set(K.attempts, attempts);
  }
  if ((await store.get<string>(K.runLock)) === runId) await store.del(K.runLock);
  if (outcome !== "failed" || !attempt) return;

  if (attempt.manual) {
    await sendText(
      `Run failed: ${error ?? "unknown error"}`,
      attempt.replyTo ? { replyTo: attempt.replyTo } : {},
    );
    return;
  }
  const today = scheduledAttemptsToday(attempts, now, config.timeZone);
  const failed = today.filter((a) => a.outcome === "failed").length;
  const gaveUp = await store.get<number>(K.gaveUp);
  const gaveUpToday =
    gaveUp !== null && localDate(gaveUp, config.timeZone) === localDate(now, config.timeZone);
  if (failed >= MAX_ATTEMPTS && !today.some(sent) && !gaveUpToday) {
    await sendText(
      `Today's Digest failed ${MAX_ATTEMPTS} times: ${error ?? "unknown error"}. /run to try again.`,
    );
    await store.set(K.gaveUp, now);
  }
}

/** A Run whose lock expired with no end recorded (a crash or a kill) is recorded as failed. */
export async function recoverCrashed(store: Kv, config: Config, now = Date.now()): Promise<void> {
  const lock = await store.get<string>(K.runLock);
  const attempts = (await store.get<Attempt[]>(K.attempts)) ?? [];
  for (const a of attempts) {
    if (a.outcome === "running" && a.runId !== lock) {
      await endRun(store, config, a.runId, "failed", "no end recorded", now);
    }
  }
}
