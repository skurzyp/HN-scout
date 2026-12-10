import { defineSchedule } from "eve/schedules";
import { runTick } from "../lib/tick";

export default defineSchedule({
  cron: "*/15 * * * *",
  async run({ waitUntil }) {
    waitUntil(
      runTick().then(
        (result) => console.log(`[tick] ${result}`),
        (e) => console.error("[tick] failed", e),
      ),
    );
  },
});
