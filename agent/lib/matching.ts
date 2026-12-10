// Two-stage matching (PRD sections 3 and 4): one batched Cheap filter call over titles, then one
// Deep match per survivor. Prompts follow the matching-funnel prototype (#6), extended with
// interests, Skip topics and the Worth reading Output type.
import { z } from "zod";
import type { Article } from "./article";
import type { Story } from "./hn";
import { type Profile, profileText } from "./profile";

export const OUTPUT_TYPES = ["improvement", "playground", "tldr", "worth_reading"] as const;
export type OutputType = (typeof OUTPUT_TYPES)[number];

const domain = (url: string | null) => {
  if (!url) return "news.ycombinator.com";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "?";
  }
};

// ---------------------------------------------------------------- Cheap filter

export const FilterSchema = z.object({
  scores: z.array(z.object({ id: z.number().int(), score: z.number().int() })),
});

/** `examples` is the Feedback examples block, "" when there are no recent Reactions. */
export function cheapFilterPrompt(profile: Profile, stories: Story[], examples = "") {
  const system = `You are the cheap filter of HN Scout, a personal Hacker News digest agent.
You see only titles and domains. For each Story, score 0-10 how likely it is that a careful read
of the article would give the Owner something specific: an improvement to a named project,
file or dependency; a weekend playground project using new technology close to their stack or
interests; a short lesson on a concept they would use; or a story clearly tied to one of their
stated interests. Generic tech news, politics, business and culture score low unless they touch
the Owner's stack or a stated interest. Subjects under Skip topics score 0 unless they name one
of the Owner's dependencies. Score every Story in the list exactly once.

<profile>
${profileText(profile)}
</profile>${examples ? `\n\n${examples}` : ""}`;
  const prompt = `Stories (id | title | domain):\n${stories.map((s) => `${s.id} | ${s.title} | ${domain(s.url)}`).join("\n")}`;
  return { system, prompt };
}

/** Top `cap` Story ids by score (ties by points), dropping zeros and ids the model invented. */
export function topCandidates(
  stories: Story[],
  scores: { id: number; score: number }[],
  cap: number,
): Story[] {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const best = new Map<number, number>();
  for (const s of scores)
    if (byId.has(s.id)) best.set(s.id, Math.max(best.get(s.id) ?? 0, s.score));
  return [...best.entries()]
    .filter(([, score]) => score > 0)
    .map(([id, score]) => ({ story: byId.get(id) as Story, score }))
    .sort((a, b) => b.score - a.score || b.story.points - a.story.points)
    .slice(0, cap)
    .map((x) => x.story);
}

// ---------------------------------------------------------------- Deep match

export const DeepSchema = z.object({
  verdict: z.enum(["send", "skip"]),
  output_type: z.enum([...OUTPUT_TYPES, "none"]),
  project: z.string().describe("the one project this Item is grounded in, or 'none'"),
  interest: z.string().describe("for worth_reading: the stated interest it matches, else 'none'"),
  specific_link: z
    .string()
    .describe("the concrete repo/file/dependency link, or why there is none"),
  topic: z.string().describe("2-4 word topic slug, the same for Stories about the same thing"),
  headline: z.string().describe("short title for the Item"),
  body: z.string().describe("2-4 lines: what the Owner should do or learn"),
  why: z.string().describe("one line: why this Owner, naming the project or interest"),
  confidence: z.number().int().describe("0-10"),
});
export type DeepVerdict = z.infer<typeof DeepSchema>;

export function deepMatchPrompt(
  profile: Profile,
  story: Story,
  article: Article,
  comments: string[],
  examples = "",
) {
  const system = `You are the deep matcher of HN Scout, a personal Hacker News digest agent.
Read one Story (article text and top HN comments) next to the Owner's Profile and decide whether
there is a real, specific link to one of their projects or a stated interest. If yes, write it as
exactly one Item type:
- improvement: what to change, in which repo and file or dependency, and why. Must name a repo + file or dependency.
- playground: a weekend-sized project using the new technology, tied to the Owner's stack or interests. Must say what they would learn.
- tldr: the concept in at most 5 lines, worth knowing for their work.
- worth_reading: why the Story matters to one stated interest, in 2-3 lines. Only when no project link exists; name the interest.
How to find the link: the Story will almost never mention the Owner or their repos. Making the
connection is your job. A link exists when the article's technique, tool, release or finding
applies to something the Profile lists: a named dependency, the stack, a project's current focus,
or a stated interest. "Names a specific project" means YOU name it, citing the Profile entry.
Skip topics: never make a worth_reading or playground Item about them.

Quality rules (all must hold to send):
- Names a specific project, and for improvements a specific file or dependency from the Profile; worth_reading names the interest instead.
- Says only what the article or comments actually support; no invented facts or versions.
- Not generic advice ("add tests", "consider caching") that would apply to any project.
If any rule fails, verdict = skip. Most Stories should be skipped; send only what the Owner would
be glad to receive.

<profile>
${profileText(profile)}
</profile>${examples ? `\n\n${examples}` : ""}`;
  const source = article.text
    ? `Article text${article.basedOn === "discussion" ? " (partial)" : ""}:\n${article.text}`
    : "Article text: unavailable, judge from the discussion.";
  const prompt = `Story: ${story.title}\nURL: ${story.url ?? `https://news.ycombinator.com/item?id=${story.id}`}\nPoints: ${story.points}\n\n${source}\n\nTop comments:\n${comments.map((c, i) => `${i + 1}. ${c}`).join("\n") || "(none)"}`;
  return { system, prompt };
}

// ---------------------------------------------------------------- Items

export type Item = {
  hnId: number;
  title: string;
  url: string | null;
  outputType: OutputType;
  target: string; // repo or interest
  body: string;
  why: string;
  confidence: number;
  topic: string;
  basedOn: "article" | "discussion";
};

export function toItem(story: Story, v: DeepVerdict, basedOn: Item["basedOn"]): Item | null {
  if (v.verdict !== "send" || v.output_type === "none") return null;
  const target = v.output_type === "worth_reading" ? v.interest : v.project;
  if (!target || target === "none") return null; // no specific link: dropped
  return {
    hnId: story.id,
    title: v.headline || story.title,
    url: story.url,
    outputType: v.output_type,
    target,
    body: v.body,
    why: v.why,
    confidence: v.confidence,
    topic: v.topic.trim().toLowerCase(),
    basedOn,
  };
}

/** Same-topic Items become one (the most confident), then the top `max` by confidence. */
export function pickItems(items: Item[], max = 5): Item[] {
  const byTopic = new Map<string, Item>();
  for (const it of items) {
    const prev = byTopic.get(it.topic);
    if (!prev || prev.confidence < it.confidence) byTopic.set(it.topic, it);
  }
  return [...byTopic.values()].sort((a, b) => b.confidence - a.confidence).slice(0, max);
}
