// PROTOTYPE, throwaway. Deep match cascade on each day's top survivors:
//   MODELS.deep (gpt-6-luna) deep-matches the union of the top 15 at thresholds 20/30/50;
//   if CONFIRM_MODEL is set (e.g. gpt-5.4-mini), it re-checks only what the first pass keeps.
// Resumable: results go to data/$DEEP_OUT (default deep.json), fetched content to data/content.json.
import { z } from "zod";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import {
  readJson, writeJson, has, pool, parse, MODELS, PROFILE, DEEP_OUT,
  type Story, type FilterScore, type Usage,
} from "./lib";

const TOP = 15;
const THRESHOLDS = [20, 30, 50];
const ARTICLE_CHARS = 40_000; // ~10K tokens; longer articles are cut (caveat in report)

const stories = readJson<Story[]>("stories.json");
const byId = new Map(stories.map((s) => [s.id, s]));
const filter = readJson<Record<string, { scores: FilterScore[] }>>("filter.json");

// ---- candidates
const candidates: { story: Story; f: FilterScore }[] = [];
for (const [day, { scores }] of Object.entries(filter)) {
  const ranked = scores
    .map((f) => ({ f, story: byId.get(f.id)! }))
    .sort((a, b) => b.f.score - a.f.score || b.story.points - a.story.points);
  const pick = new Set<number>();
  for (const t of THRESHOLDS) {
    ranked.filter((r) => r.story.points >= t).slice(0, TOP).forEach((r) => pick.add(r.f.id));
  }
  candidates.push(...ranked.filter((r) => pick.has(r.f.id)));
  console.log(`${day}: ${pick.size} candidates`);
}

// ---- content: article (readability) + top 10 ranked comments (official HN API)
type Content = { article: string; status: string; comments: string[] };
const content: Record<number, Content> = has("content.json") ? readJson("content.json") : {};

const strip = (h: string) =>
  parseHTML(`<html><body>${h}</body></html>`).document.body.textContent?.trim() ?? "";

async function getArticle(s: Story): Promise<{ article: string; status: string }> {
  if (s.kind === "ask_hn" || !s.url) return { article: strip(s.storyText ?? ""), status: "ask_hn" };
  try {
    const res = await fetch(s.url, {
      signal: AbortSignal.timeout(10_000),
      headers: { "user-agent": "Mozilla/5.0 (compatible; prototype-reader)" },
    });
    if (!res.ok) return { article: "", status: `http_${res.status}` };
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("html")) return { article: "", status: `type_${type.split(";")[0]}` };
    const { document } = parseHTML(await res.text());
    const parsed = new Readability(document as any).parse();
    const text = parsed?.textContent?.replace(/\s+\n/g, "\n").trim() ?? "";
    return { article: text, status: text.length < 1500 ? "too_short" : "ok" };
  } catch (e: any) {
    return { article: "", status: e?.name === "TimeoutError" ? "timeout" : "fetch_error" };
  }
}

async function getComments(id: number): Promise<string[]> {
  const item: any = await (await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`)).json();
  const kids: number[] = (item?.kids ?? []).slice(0, 10);
  const out = await Promise.all(
    kids.map(async (k) => {
      const c: any = await (await fetch(`https://hacker-news.firebaseio.com/v0/item/${k}.json`)).json();
      return c && !c.deleted && !c.dead && c.text ? strip(c.text) : "";
    }),
  );
  return out.filter(Boolean);
}

await pool(candidates.filter((c) => !content[c.story.id]), 8, async ({ story }) => {
  const [a, comments] = await Promise.all([getArticle(story), getComments(story.id)]);
  content[story.id] = { ...a, comments };
});
writeJson("content.json", content);
const statuses: Record<string, number> = {};
for (const c of candidates) statuses[content[c.story.id].status] = (statuses[content[c.story.id].status] ?? 0) + 1;
console.log("article status:", statuses);

// ---- deep match
const Verdict = z.object({
  verdict: z.enum(["send", "skip"]),
  output_type: z.enum(["improvement", "playground", "tldr", "none"]),
  project: z.string().describe("the one project this Item is grounded in, or 'none'"),
  specific_link: z.string().describe("the concrete repo/file/dependency link, or why there is none"),
  headline: z.string(),
  body: z.string().describe("2-4 lines, what the Owner should do or learn"),
  confidence: z.number().int().describe("0-10"),
});
type Verdict = z.infer<typeof Verdict>;

const SYSTEM = `You are the deep matcher of HN Scout, a personal Hacker News digest agent.
Read one Story (article text and top HN comments) next to the Owner's Profile and decide whether
there is a real, specific link to one of their projects. If yes, write it as exactly one Item type:
- improvement: what to change, in which repo and file or dependency, and why. Must name a repo + file or dependency.
- playground: a weekend-sized project using the new technology, tied to the Owner's stack. Must say what they would learn.
- tldr: the concept in at most 5 lines, worth knowing for their work.
How to find the link: the Story will almost never mention the Owner or their repos. Making the
connection is your job. A link exists when the article's technique, tool, release or finding
applies to something the Profile lists: a named dependency, the stack, or a project's current focus.
"Names a specific project" means YOU name it in your output, citing the Profile entry it touches.

Quality rules (all must hold to send):
- Names a specific project, and for improvements a specific file or dependency from the Profile.
- Says only what the article or comments actually support; no invented facts or versions.
- Not generic advice ("add tests", "consider caching") that would apply to any project.
If any rule fails, verdict = skip. Most Stories should be skipped; send only what the Owner would
be glad to receive.

<profile>
${PROFILE}
</profile>`;

type Result = { verdict: Verdict; usage: Usage; ms: number };
type Row = { id: number; day: string; primary?: Result; confirm?: Result };
const deep: Record<number, Row> = has(DEEP_OUT) ? readJson(DEEP_OUT) : {};

async function match(model: string, s: Story, f: FilterScore): Promise<Result> {
  const c = content[s.id];
  const based = c.status === "ok" || c.status === "ask_hn" ? "" :
    "\n(Article text unavailable or too short; judge from the title and discussion, and say the Item is based on discussion.)";
  const user =
    `<story>\nTitle: ${s.title}\nURL: ${s.url ?? "(Ask HN)"}\nPoints: ${s.points}\n` +
    `Cheap filter suggested project: ${f.project}\n</story>\n` +
    `<article>\n${c.article.slice(0, ARTICLE_CHARS)}\n</article>\n` +
    `<comments>\n${c.comments.map((t, i) => `[${i + 1}] ${t}`).join("\n\n")}\n</comments>${based}`;
  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      const { out, usage } = await parse(model, Verdict, "deep_match_verdict", SYSTEM, user);
      return { verdict: out, usage, ms: Date.now() - t0 };
    } catch (e) {
      if (attempt >= 1) throw new Error(`${s.id}: ${(e as Error).message}`);
    }
  }
}

let done = 0;
await pool(candidates, 5, async ({ story, f }) => {
  const row = (deep[story.id] ??= { id: story.id, day: story.day });
  try {
    row.primary ??= await match(MODELS.deep, story, f);
    if (MODELS.confirm && row.primary.verdict.verdict === "send") row.confirm ??= await match(MODELS.confirm, story, f);
  } catch (e: any) {
    console.error(`skip ${story.id}: ${e.message}`);
  }
  if (++done % 10 === 0) { writeJson(DEEP_OUT, deep); console.log(`${done}/${candidates.length}`); }
});
writeJson(DEEP_OUT, deep);

const rows = Object.values(deep);
const hs = rows.filter((r) => r.primary?.verdict.verdict === "send").length;
const ss = rows.filter((r) => r.confirm?.verdict.verdict === "send").length;
console.log(`${MODELS.deep}: ${rows.filter((r) => r.primary).length} matched, ${hs} send` + (MODELS.confirm ? `; ${MODELS.confirm}: ${ss} send of ${hs}` : ""));
