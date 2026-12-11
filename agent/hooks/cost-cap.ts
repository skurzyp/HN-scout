// The `agent` slot's Cost cap (PRD section 7). eve's agent loop makes these model calls, not the
// provider layer, so the ledger is checked before each one and charged after it here. The
// Conversation is already refused before its turn starts at the cap; this stops a turn that reaches
// the cap partway, and counts what the Conversation spends.
import { defineHook } from "eve/hooks";
import { loadConfig } from "../lib/config";
import { CostLedger, callCost } from "../lib/cost";
import { kv } from "../lib/store";
import { sendText } from "../lib/telegram";

async function ledger() {
  const store = kv();
  const config = await loadConfig(store);
  return { config, ledger: new CostLedger(store, config.costCapUsd, config.timeZone) };
}

export default defineHook({
  events: {
    async "model.requested"(_event, ctx) {
      const { config, ledger: l } = await ledger();
      if (await l.canSpend()) return;
      await sendText(
        `Daily cost cap ($${config.costCapUsd.toFixed(2)}) reached; I'll answer again after midnight.`,
      );
      ctx.cancel("Daily cost cap reached");
    },
    async "usage.recorded"(event) {
      if (event.data.kind !== "model") return;
      const { config, ledger: l } = await ledger();
      const u = event.data.usage;
      // eve's input count includes cache reads and writes, as the AI SDK's does. Compaction runs on
      // the turn's model, so the `agent` slot's price covers it too.
      const usd = callCost(
        {
          inputTokens: u.inputTokens,
          cachedInputTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          outputTokens: u.outputTokens,
          reasoningTokens: 0,
        },
        config.slots.agent.price,
      );
      await l.add(usd);
    },
  },
});
