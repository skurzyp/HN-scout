// Direct Bot API sends (PRD section 5): scheduled work never uses eve's to(telegram).send, because
// that would start an agent session (ADR 0005). HTML parse mode, escaped, split between Items.
import type { Item } from "./matching";

export const MAX_MESSAGE = 4096;

export const escapeHtml = (t: string) =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (t: string) => escapeHtml(t).replace(/"/g, "&quot;");

const LABEL: Record<Item["outputType"], string> = {
  improvement: "🔧 Improvement",
  playground: "🧪 Playground project",
  tldr: "📘 TLDR lesson",
  worth_reading: "📰 Worth reading",
};

export function formatItem(it: Item, n: number): string {
  const links = [
    it.url ? `<a href="${escapeAttr(it.url)}">article</a>` : null,
    `<a href="https://news.ycombinator.com/item?id=${it.hnId}">HN</a>`,
  ]
    .filter(Boolean)
    .join(" · ");
  const based = it.basedOn === "discussion" ? " (based on discussion)" : "";
  return [
    `<b>${n}. ${LABEL[it.outputType]}</b> · ${escapeHtml(it.title)}`,
    escapeHtml(it.body),
    `<i>Why you (${escapeHtml(it.target)}): ${escapeHtml(it.why)}</i>${based}`,
    links,
  ].join("\n");
}

/**
 * The Digest as one or more messages. Splits only between blocks (header, Items, footer), never
 * inside a tag. Raw length is counted, which is never less than what Telegram counts.
 */
export function formatDigest(heading: string, items: Item[], footer: string[]): string[] {
  const blocks = [
    `<b>${escapeHtml(heading)}</b>`,
    ...(items.length ? items.map((it, i) => formatItem(it, i + 1)) : ["Nothing matched today."]),
    ...(footer.length ? [footer.map((f) => `<i>${escapeHtml(f)}</i>`).join("\n")] : []),
  ];
  return packBlocks(blocks);
}

export function packBlocks(blocks: string[], max = MAX_MESSAGE): string[] {
  const out: string[] = [];
  let cur = "";
  for (const b of blocks) {
    const block = b.length > max ? `${b.slice(0, max - 1)}…` : b;
    if (cur && cur.length + 2 + block.length > max) {
      out.push(cur);
      cur = block;
    } else {
      cur = cur ? `${cur}\n\n${block}` : block;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export type SendOptions = {
  silent?: boolean;
  replyTo?: string | number;
  replyMarkup?: Record<string, unknown>;
};

export async function botApi<T>(method: string, body: Record<string, unknown>): Promise<T> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description ?? res.status}`);
  return json.result;
}

/** Sends one HTML message to the Owner and returns its message id. */
export async function sendHtml(text: string, opts: SendOptions = {}): Promise<number> {
  const chatId = process.env.TELEGRAM_OWNER_ID;
  if (!chatId) throw new Error("TELEGRAM_OWNER_ID is not set");
  const msg = await botApi<{ message_id: number }>("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    disable_notification: opts.silent ?? false,
    ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
    ...(opts.replyTo
      ? {
          reply_parameters: { message_id: Number(opts.replyTo), allow_sending_without_reply: true },
        }
      : {}),
  });
  return msg.message_id;
}

export const sendText = (text: string, opts: SendOptions = {}) => sendHtml(escapeHtml(text), opts);
