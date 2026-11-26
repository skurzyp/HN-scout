// PROTOTYPE, throwaway. Digest formatting and a fake Bot API that enforces the real limits
// (4096 chars after entity parsing, callback_data 1–64 bytes, allowed HTML tags).
export type Button = { text: string; callback_data: string };
export type Sent = { id: number; text: string; silent: boolean; keyboard?: Button[][]; replyTo?: number; kind: string; at: number };

const ALLOWED = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "a", "code", "pre", "blockquote", "tg-spoiler", "span"]);

export class FakeTelegram {
  sent: Sent[] = [];
  errors: string[] = [];
  private next = 100;
  constructor(private now: () => number) {}
  sendMessage(kind: string, text: string, opts: { silent?: boolean; keyboard?: Button[][]; replyTo?: number } = {}): number | null {
    const visible = text.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    if (visible.length > 4096) {
      this.errors.push(`${kind}: ${visible.length} chars > 4096 (Bad Request: message is too long)`);
      return null;
    }
    for (const m of text.matchAll(/<\/?([a-z-]+)/g)) if (!ALLOWED.has(m[1])) this.errors.push(`${kind}: tag <${m[1]}> not allowed in parse_mode HTML`);
    for (const row of opts.keyboard ?? []) for (const b of row) if (Buffer.byteLength(b.callback_data) > 64) this.errors.push(`${kind}: callback_data ${b.callback_data.length}B > 64`);
    const id = this.next++;
    this.sent.push({ id, text, silent: !!opts.silent, keyboard: opts.keyboard, replyTo: opts.replyTo, kind, at: this.now() });
    return id;
  }
  editKeyboard(id: number, keyboard: Button[][]) {
    const m = this.sent.find((s) => s.id === id);
    if (m) m.keyboard = keyboard;
  }
}

export type Item = { hnId: number; title: string; url: string | null; outputType: string; target: string; body: string; why: string; confidence: number; topic: string; basedOn: string };

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const LABEL: Record<string, string> = { improvement: "🔧 Improvement", playground: "🧪 Playground project", tldr: "📘 TLDR lesson", worth_reading: "📰 Worth reading" };

export function digestKeyboard(items: Item[]): Button[][] {
  // One message can carry only ONE inline keyboard, under the whole message. "Buttons per item"
  // therefore means one numbered row per Item inside a single keyboard.
  return items.map((it, i) => [
    { text: `${i + 1} 👍`, callback_data: `r:${it.hnId}:up` },
    { text: "👎", callback_data: `r:${it.hnId}:down` },
    { text: "More", callback_data: `r:${it.hnId}:more` },
    ...(it.outputType === "improvement" ? [{ text: "Issue", callback_data: `r:${it.hnId}:issue` }] : []),
  ]);
}

export function formatDigest(date: string, items: Item[], footer: string[]): string {
  if (!items.length) return [`<b>HN Scout · ${date}</b>`, "Nothing matched today.", ...footer].join("\n");
  const blocks = items.map(
    (it, i) =>
      `<b>${i + 1}. ${LABEL[it.outputType] ?? it.outputType}</b> · ${esc(it.title)}\n${esc(it.body)}\n<i>Why you: ${esc(it.why)}</i>${it.basedOn === "discussion" ? " (based on discussion)" : ""}\n${
        it.url ? `<a href="${esc(it.url)}">article</a> · ` : ""
      }<a href="https://news.ycombinator.com/item?id=${it.hnId}">HN</a>`,
  );
  return [`<b>HN Scout · ${date}</b>`, ...blocks, ...footer].join("\n\n");
}
