// Profile build reliability (PRD section 1): its own lock, separate from the Run lock; the weekly
// rebuild's due rule (7+ days since the last successful build, from 03:00, 3 attempts a day); and the
// failure lines. Like Runs, every time is a stored instant read in the current time zone.
import type { Config } from "./config";
import type { Kv } from "./store";
import { sendText } from "./telegram";
import { DAY, localDate, localTime, MINUTE } from "./time";

export const BK = {
  last: "build:last", // instant of the last successful Profile build
  attempts: "build:attempts", // recent BuildAttempts, newest last
  lock: "build:lock", // the build id, only while a build is in progress
  gaveUp: "build:gaveUp", // instant the weekly 3-failures line was sent
} as const;

export const BUILD_LOCK_TTL = 30 * MINUTE;
export const MAX_WEEKLY_ATTEMPTS = 3;
export const WEEKLY_FROM = "03:00";

export type BuildReason = "start" | "refresh" | "weekly" | "settings";
export type BuildOutcome = "running" | "built" | "failed" | "capped";
export type BuildAttempt = {
  buildId: string;
  at: number;
  reason: BuildReason;
  outcome: BuildOutcome;
  error?: string;
  replyTo?: string;
};

export type BuildDueInput = {
  now: number;
  timeZone: string;
  lastBuiltAt: number | null;
  attempts: BuildAttempt[];
};

/** Is the weekly rebuild due? The 7 days count from the last build's stored instant. */
export function isBuildDue(s: BuildDueInput): { due: boolean; reason: string } {
  if (s.lastBuiltAt === null) return { due: false, reason: "no Profile yet: /start builds it" };
  if (s.now - s.lastBuiltAt < 7 * DAY) return { due: false, reason: "last build under 7 days old" };
  const t = localTime(s.now, s.timeZone);
  if (t.hhmm < WEEKLY_FROM) return { due: false, reason: `before ${WEEKLY_FROM}` };
  const today = s.attempts.filter(
    (a) => a.reason === "weekly" && localDate(a.at, s.timeZone) === t.date,
  );
  // A build cut off by the Cost cap is not a failure: it tries again at the next day's 03:00 tick.
  if (today.some((a) => a.outcome === "capped"))
    return { due: false, reason: "cost cap reached today" };
  const tried = today.filter((a) => a.outcome !== "built").length;
  if (tried >= MAX_WEEKLY_ATTEMPTS)
    return { due: false, reason: `${MAX_WEEKLY_ATTEMPTS} attempts today` };
  return { due: true, reason: tried ? `retry ${tried + 1}` : "weekly rebuild due" };
}

const newBuildId = (now: number) =>
  `build-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** Takes the build lock and records the attempt at start. Null when a build is already running. */
export async function beginBuild(
  store: Kv,
  opts: { now: number; reason: BuildReason; replyTo?: string },
): Promise<string | null> {
  const buildId = newBuildId(opts.now);
  if (!(await store.set(BK.lock, buildId, { nx: true, px: BUILD_LOCK_TTL }))) return null;
  const attempts = (await store.get<BuildAttempt[]>(BK.attempts)) ?? [];
  attempts.push({
    buildId,
    at: opts.now,
    reason: opts.reason,
    outcome: "running",
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
  });
  await store.set(BK.attempts, attempts.slice(-30));
  return buildId;
}

export async function buildAttempt(store: Kv, buildId: string): Promise<BuildAttempt | null> {
  const attempts = (await store.get<BuildAttempt[]>(BK.attempts)) ?? [];
  return attempts.find((a) => a.buildId === buildId) ?? null;
}

/** Records how a build ended, releases its lock and sends the failure line when one is due. */
export async function endBuild(
  store: Kv,
  config: Config,
  buildId: string,
  outcome: Exclude<BuildOutcome, "running">,
  error?: string,
  now = Date.now(),
): Promise<void> {
  const attempts = (await store.get<BuildAttempt[]>(BK.attempts)) ?? [];
  const attempt = attempts.find((a) => a.buildId === buildId);
  if (attempt && attempt.outcome === "running") {
    attempt.outcome = outcome;
    if (error) attempt.error = error;
    await store.set(BK.attempts, attempts);
  }
  if ((await store.get<string>(BK.lock)) === buildId) await store.del(BK.lock);
  if (outcome !== "failed" || !attempt) return;

  if (attempt.reason !== "weekly") {
    await sendText(
      `Profile build failed: ${error ?? "unknown error"}. Your current Profile stays; /refresh to try again.`,
      attempt.replyTo ? { replyTo: attempt.replyTo } : {},
    );
    return;
  }
  const tz = config.timeZone;
  const today = attempts.filter(
    (a) => a.reason === "weekly" && localDate(a.at, tz) === localDate(now, tz),
  );
  const failed = today.filter((a) => a.outcome === "failed").length;
  const gaveUp = await store.get<number>(BK.gaveUp);
  const gaveUpToday = gaveUp !== null && localDate(gaveUp, tz) === localDate(now, tz);
  if (failed >= MAX_WEEKLY_ATTEMPTS && !gaveUpToday) {
    await sendText(
      `Weekly Profile rebuild failed ${MAX_WEEKLY_ATTEMPTS} times: ${error ?? "unknown error"}. /refresh to try again.`,
    );
    await store.set(BK.gaveUp, now);
  }
}

/** A build whose lock expired with no end recorded is recorded as failed. */
export async function recoverCrashedBuild(store: Kv, config: Config, now = Date.now()) {
  const lock = await store.get<string>(BK.lock);
  const attempts = (await store.get<BuildAttempt[]>(BK.attempts)) ?? [];
  for (const a of attempts) {
    if (a.outcome === "running" && a.buildId !== lock) {
      await endBuild(store, config, a.buildId, "failed", "no end recorded", now);
    }
  }
}
