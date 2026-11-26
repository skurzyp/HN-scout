// PROTOTYPE, throwaway. A deterministic stand-in for the model: keyword overlap between a Story and
// the Profile. It answers in the JSON shape each schema asks for. Quality is NOT the question here;
// the prototype tests wiring, state and limits, so a dumb but stable scorer is what we want.

const DATA = /<<DATA>>([\s\S]*?)<<END>>/;
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9+#.]+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
const STOP = new Set(
  "the and for with from that this your you are was not but have has how why what into over about using use new show ask".split(
    " ",
  ),
);

export function allText(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(allText).join("\n");
  if (v && typeof v === "object") return Object.values(v).map(allText).join("\n");
  return "";
}

type Proj = { name: string; terms: string };
type FilterData = { profile: { projects: Proj[]; interests: string; skip: string }; stories: { id: number; text: string }[] };
type DeepData = {
  profile: { projects: (Proj & { deps: string[] })[]; interests: string; skip: string };
  story: { id: number; title: string; text: string };
};

function overlap(a: Set<string>, b: Set<string>) {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

export function fakeAnswer(schemaName: string, prompt: string): string {
  const m = prompt.match(DATA);
  const data = m ? JSON.parse(m[1]) : null;
  if (schemaName === "cheap_filter" && data) {
    const d = data as FilterData;
    const interests = words(d.profile.interests);
    const skip = words(d.profile.skip);
    const scores = d.stories.map((s) => {
      const w = words(s.text);
      let best = { project: "interest", score: Math.min(5, overlap(w, interests)) };
      for (const p of d.profile.projects) {
        const sc = Math.min(5, overlap(w, words(p.terms)) * 2);
        if (sc > best.score) best = { project: p.name, score: sc };
      }
      if (overlap(w, skip) > 0) best.score = Math.max(0, best.score - 3);
      return { id: s.id, score: best.score, project: best.project };
    });
    return JSON.stringify({ scores });
  }
  if (schemaName === "deep_match" && data) {
    const d = data as DeepData;
    const w = words(`${d.story.title} ${d.story.text}`);
    const titleW = words(d.story.title);
    for (const p of d.profile.projects) {
      const dep = p.deps.find((x) => titleW.has(x.toLowerCase()));
      if (dep)
        return JSON.stringify({
          verdict: "send",
          outputType: "improvement",
          project: p.name,
          interest: null,
          dependency: dep,
          confidence: 0.8,
          topic: dep,
          body: `The story is about ${dep}, which ${p.name} depends on. Check whether the change affects your usage.`,
          why: `${p.name} uses ${dep}.`,
        });
    }
    const interestHits = [...words(d.profile.interests)].filter((x) => titleW.has(x));
    const skip = overlap(w, words(d.profile.skip)) > 0;
    if (interestHits.length && !skip)
      return JSON.stringify({
        verdict: "send",
        outputType: interestHits.length > 1 ? "tldr" : "worth_reading",
        project: null,
        interest: interestHits.join(", "),
        dependency: null,
        confidence: Math.min(0.9, 0.4 + 0.15 * interestHits.length),
        topic: interestHits[0],
        body: `Matches your interest in ${interestHits.join(", ")}.`,
        why: `You follow ${interestHits[0]}.`,
      });
    return JSON.stringify({
      verdict: "skip",
      outputType: null,
      project: null,
      interest: null,
      dependency: null,
      confidence: 0.1,
      topic: null,
      body: "",
      why: "",
    });
  }
  if (schemaName === "profile_project" && data) {
    const d = data as { name: string; readme: string; languages: string[]; deps: string[]; commits: string[] };
    return JSON.stringify({
      summary: d.readme.replace(/\s+/g, " ").slice(0, 160) || `${d.name} (no README)`,
      stack: d.languages.slice(0, 3),
      focus: d.commits[0]?.slice(0, 80) ?? "no recent commits",
    });
  }
  return JSON.stringify({ text: "fake" });
}
