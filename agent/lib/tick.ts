// The 15-minute Tick (PRD section 5): plain code, never an agent session (ADR 0005). It records
// crashed Runs, then starts today's Run when it is due. Urgent alerts join it in stage 5.
import { start } from "eve/workflow/api";
import { type Config, readConfig } from "./config";
import { dailyRun } from "./daily-run";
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

export async function runTick(now = Date.now()): Promise<string> {
  const config = readConfig();
  const store = kv();
  await recoverCrashed(store, config, now);
  const due = isRunDue({
    now,
    timeZone: config.timeZone,
    digestTime: config.digestTime,
    lastSentAt: await store.get<number>(K.digestLast),
    attempts: (await store.get<Attempt[]>(K.attempts)) ?? [],
  });
  if (!due.due) return due.reason;
  const runId = await startRun(store, config, { now, manual: false });
  return runId ? `started ${runId} (${due.reason})` : "a Run is already in progress";
}
