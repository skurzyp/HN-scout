// The 15-minute Tick (PRD section 5): plain code, never an agent session (ADR 0005). It runs the
// Urgent alert check first, records crashed Runs and builds, starts today's Run when it is due, and
// starts the weekly Profile rebuild. A failure in one step never blocks the others.
import { start } from "eve/workflow/api";
import { checkAlerts } from "./alerts";
import {
  BK,
  type BuildAttempt,
  type BuildReason,
  beginBuild,
  endBuild,
  isBuildDue,
  recoverCrashedBuild,
} from "./builds";
import { type Config, loadConfig } from "./config";
import { dailyRun } from "./daily-run";
import { PK } from "./profile";
import { profileBuild } from "./profile-build";
import { type Attempt, beginRun, endRun, isRunDue, K, recoverCrashed } from "./runs";
import { type Kv, kv } from "./store";

export async function startRun(
  store: Kv,
  config: Config,
  opts: { now: number; manual: boolean; replyTo?: string },
): Promise<string | null> {
  const runId = await beginRun(store, opts);
  if (!runId) return null;
  try {
    await start(dailyRun, [{ runId, manual: opts.manual }]);
  } catch (e) {
    await endRun(store, config, runId, "failed", `could not start: ${(e as Error).message}`);
    throw e;
  }
  return runId;
}

/** Starts a Profile build under its own lock. Null when a build is already running. */
export async function startBuild(
  store: Kv,
  config: Config,
  opts: { now: number; reason: BuildReason; replyTo?: string },
): Promise<string | null> {
  const buildId = await beginBuild(store, opts);
  if (!buildId) return null;
  try {
    await start(profileBuild, [{ buildId, reason: opts.reason }]);
  } catch (e) {
    await endBuild(store, config, buildId, "failed", `could not start: ${(e as Error).message}`);
    throw e;
  }
  return buildId;
}

export const hasProfile = async (store: Kv) => (await store.get(PK.inferred)) !== null;

export async function runTick(now = Date.now()): Promise<string> {
  const store = kv();
  const config = await loadConfig(store);
  const out: string[] = [];
  try {
    out.push(await checkAlerts(store, config, { now }));
  } catch (e) {
    // checkAlerts records its own failures; this is Upstash or Telegram failing under it.
    out.push(`alerts: failed (${(e as Error).message})`);
  }
  await recoverCrashed(store, config, now);
  await recoverCrashedBuild(store, config, now);

  const due = isRunDue({
    now,
    timeZone: config.timeZone,
    digestTime: config.digestTime,
    profileReady: await hasProfile(store),
    lastSentAt: await store.get<number>(K.digestLast),
    attempts: (await store.get<Attempt[]>(K.attempts)) ?? [],
  });
  if (!due.due) out.push(`digest: ${due.reason}`);
  else {
    const runId = await startRun(store, config, { now, manual: false });
    out.push(runId ? `digest: started ${runId} (${due.reason})` : "digest: a Run is in progress");
  }

  const build = isBuildDue({
    now,
    timeZone: config.timeZone,
    lastBuiltAt: await store.get<number>(BK.last),
    attempts: (await store.get<BuildAttempt[]>(BK.attempts)) ?? [],
  });
  if (!build.due) out.push(`build: ${build.reason}`);
  else {
    const buildId = await startBuild(store, config, { now, reason: "weekly" });
    out.push(buildId ? `build: started ${buildId} (${build.reason})` : "build: one is in progress");
  }
  return out.join("; ");
}
