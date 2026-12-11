// `bun run setup:telegram <production-url>` (PRD → Self-hosting setup, step 6). Registers the
// webhook on the production alias with the secret token, sets the command menu, and prints
// getWebhookInfo. Reads TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET_TOKEN; Bun loads .env.
import { webhookUrl } from "../agent/lib/setup-check";

const COMMANDS = [
  { command: "start", description: "Start, or show your profile" },
  { command: "profile", description: "Show your profile" },
  { command: "settings", description: "Show runtime settings" },
  { command: "refresh", description: "Rebuild your profile" },
  { command: "run", description: "Run the digest now" },
];

const arg = process.argv[2];
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
if (!arg) {
  console.error("usage: bun run setup:telegram <production-url>, e.g. https://hn-scout.vercel.app");
  process.exit(1);
}
if (!token || !secret) {
  console.error(
    "Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET_TOKEN (the same values as on Vercel).",
  );
  process.exit(1);
}
if (/-[a-z0-9]{9}-[^.]+\.vercel\.app/i.test(arg))
  console.warn(
    "warn: that looks like a deployment URL, which changes on every deploy. Use the production alias.",
  );

async function call<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!json.ok) throw new Error(`${method}: ${json.description ?? res.status}`);
  return json.result;
}

const url = webhookUrl(arg);
await call("setWebhook", {
  url,
  secret_token: secret,
  allowed_updates: ["message", "callback_query"],
});
console.log(`setWebhook: ${url}`);
await call("setMyCommands", { commands: COMMANDS });
console.log(`setMyCommands: ${COMMANDS.map((c) => `/${c.command}`).join(" ")}`);
console.log("getWebhookInfo:", JSON.stringify(await call("getWebhookInfo"), null, 2));
