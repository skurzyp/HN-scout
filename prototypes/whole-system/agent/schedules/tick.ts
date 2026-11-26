// PROTOTYPE, throwaway. The one 15-minute tick: alert check, then "is the digest due?" from stored
// settings (the cron is fixed at build time; the Owner's digest time is not).
import { defineSchedule } from "eve/schedules";
import { start } from "eve/workflow/api";
import { dailyRun } from "../lib/daily-run";

export default defineSchedule({
  cron: "*/15 * * * *",
  async run({ waitUntil }) {
    // alerts.check() runs here as plain code: no session, no workflow events.
    const digestDue = true; // planTick(store, Date.now(), settings) in the real app
    if (digestDue) waitUntil(start(dailyRun, [{}]));
  },
});
