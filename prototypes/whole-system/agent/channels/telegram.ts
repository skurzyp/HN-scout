// PROTOTYPE, throwaway. Owner-only Telegram channel: allowlist, command routing, feedback buttons.
import { defaultTelegramAuth, telegramChannel } from "eve/channels/telegram";
import { start } from "eve/workflow/api";
import { dailyRun } from "../lib/daily-run";

const OWNER = process.env.TELEGRAM_OWNER_ID;

export default telegramChannel({
  botUsername: "hn_scout_bot",
  async onMessage(ctx, message) {
    if (String(message.from?.id) !== OWNER) return null; // everyone else: ignored, no session, no spend
    const text = message.text ?? "";
    if (text === "/run") {
      await start(dailyRun, [{ manual: true }]);
      await ctx.telegram.sendMessage("Running today's digest…");
      return null; // handled in code: no agent turn
    }
    if (text === "/profile" || text === "/settings" || text === "/refresh" || text === "/start") {
      // parse_mode is not in eve's TelegramMessageBody type; the raw request is the escape hatch.
      await ctx.telegram.request("sendMessage", { chat_id: ctx.telegram.chatId, text: `<b>${text}</b> (prototype)`, parse_mode: "HTML" });
      return null;
    }
    return { auth: defaultTelegramAuth(message) }; // anything else: the `agent` Model slot
  },
  async onCallbackQuery(ctx, query) {
    if (String(query.from.id) !== OWNER) return;
    const [kind, id, action] = (query.data ?? "").split(":");
    // r:<hnId>:up|down|more|issue → feedback; p:<proposalId>:apply|edit|cancel → Proposed change
    await ctx.telegram.answerCallbackQuery({ callbackQueryId: query.id, text: `${kind} ${id} ${action}` });
  },
});
