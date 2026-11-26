// PROTOTYPE, throwaway. Cheap filter: one batched small-model call per day over every 20+ point Story.
// Thresholds 30/50 are simulated later by subsetting these scores (ranking is per-story, so the
// subset order is close to what a smaller batch would give; noted as a caveat in the report).
import { z } from "zod";
import { readJson, writeJson, parse, MODELS, PROFILE, type Story, type FilterScore, type Usage } from "./lib";

const MODEL = MODELS.filter;
const stories = readJson<Story[]>("stories.json");
const days = [...new Set(stories.map((s) => s.day))];

const Schema = z.object({
  scores: z.array(
    z.object({
      id: z.number().int(),
      score: z.number().int().describe("0-10"),
      project: z.string().describe("most relevant project name, or 'none'"),
    }),
  ),
});

const SYSTEM = `You are the cheap filter of HN Scout, a personal Hacker News digest agent.
You see only titles and domains. For each Story, score 0-10 how likely it is that a careful read
of the article would give the Owner something specific for one of their projects below:
an improvement to a named repo/file/dependency, a weekend playground project using new technology
close to their stack, or a short lesson on a concept they would use. Generic tech news, politics,
business and culture stories score low unless they clearly touch the Owner's stack.
Score every Story in the list exactly once.

<profile>
${PROFILE}
</profile>`;

const results: Record<string, { scores: FilterScore[]; usage: Usage }> = {};
for (const day of days) {
  const batch = stories.filter((s) => s.day === day);
  const list = batch.map((s) => `${s.id} | ${s.title} | ${s.domain}`).join("\n");
  const { out, usage } = await parse(MODEL, Schema, "filter_scores", SYSTEM, `Stories (id | title | domain):\n${list}`);
  const ids = new Set(batch.map((s) => s.id));
  const scores = out.scores.filter((s) => ids.has(s.id));
  const missing = batch.length - new Set(scores.map((s) => s.id)).size;
  results[day] = { scores, usage };
  console.log(
    `${day}: ${batch.length} stories, ${scores.length} scored, ${missing} missing, ` +
      `${usage.input} in / ${usage.output} out tokens`,
  );
}
// FILTER_OUT lets another model's filter run sit beside filter.json (which 4-deep reads).
writeJson(process.env.FILTER_OUT ?? "filter.json", results);
