// PROTOTYPE, throwaway. SPIKE: can plain code (a schedule or channel handler) run the daily Run as
// a durable workflow with one step per deep match? Uses only the public eve/workflow entries.
import { FatalError } from "eve/workflow";

type Candidate = { id: number; title: string; url: string | null };

export async function dailyRun(opts: { manual?: boolean }) {
  "use workflow";
  const candidates = await fetchAndFilter(!!opts.manual);
  const verdicts: { id: number; send: boolean }[] = [];
  for (const c of candidates) verdicts.push(await deepMatch(c)); // one durable step each
  await sendDigest(verdicts.filter((v) => v.send).map((v) => v.id));
  return { matched: verdicts.length };
}

async function fetchAndFilter(manual: boolean): Promise<Candidate[]> {
  "use step";
  if (manual && process.env.REFUSE_MANUAL) throw new FatalError("refused");
  console.log(`[spike] step fetchAndFilter manual=${manual}`);
  return [1, 2, 3].map((id) => ({ id, title: `story ${id}`, url: null }));
}

async function deepMatch(c: Candidate) {
  "use step";
  console.log(`[spike] step deepMatch ${c.id}`);
  return { id: c.id, send: c.title.length > 0 };
}

async function sendDigest(ids: number[]) {
  "use step";
  // Real app: Bot API sendMessage with TELEGRAM_BOT_TOKEN (portable credentials). With Vercel
  // Connect the deployment holds no bot token, so a schedule could only post through an agent turn.
  console.log(`[spike] step sendDigest ${ids.length} items`);
  return ids.length;
}
