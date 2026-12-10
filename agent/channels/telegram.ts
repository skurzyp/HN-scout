// Owner-only Telegram channel (PRD section 5). Commands are handled in code with no agent turn;
// the Conversation (an agent session) arrives in stage 3.
import { telegramChannel } from "eve/channels/telegram";
import { readConfig } from "../lib/config";
import { kv } from "../lib/store";
import { sendText } from "../lib/telegram";
import { startRun } from "../lib/tick";

const command = (text: string) =>
  /^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i.exec(text.trim())?.[1]?.toLowerCase() ?? null;

export default telegramChannel({
  async onMessage(_ctx, message) {
    const ownerId = process.env.TELEGRAM_OWNER_ID;
    if (message.chat.type !== "private" || !ownerId || message.from?.id !== ownerId) {
      // Silent to everyone else; the id is logged so a wrong TELEGRAM_OWNER_ID can be found.
      console.log(`[telegram] ignored message from user ${message.from?.id ?? "?"}`);
      return null;
    }
    const replyTo = message.messageId;
    switch (command(message.text)) {
      case "run": {
        const config = readConfig();
        const runId = await startRun(kv(), config, { now: Date.now(), manual: true, replyTo });
        if (!runId) await sendText("A Run is already in progress.", { replyTo });
        return null;
      }
      default:
        await sendText(
          "For now I only understand /run. Profile, settings and chat come in the next version.",
          {
            replyTo,
          },
        );
        return null;
    }
  },
  async onCallbackQuery(ctx, query) {
    await ctx.telegram.answerCallbackQuery({
      callbackQueryId: query.id,
      text: "Not available yet.",
    });
  },
});
