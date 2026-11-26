// PROTOTYPE, throwaway. Turn filter + deep match + labels into the funnel numbers for #6.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { readJson, has, cost, MODELS, EFFORT, DEEP_OUT, type Story, type FilterScore, type Usage } from "./lib";

const THRESHOLDS = [20, 30, 50];
const CAPS = [5, 7, 10, 15];

const stories = readJson<Story[]>("stories.json");
const byId = new Map(stories.map((s) => [s.id, s]));
const filter = readJson<Record<string, { scores: FilterScore[]; usage: Usage }>>("filter.json");
type Res = { verdict: { verdict: string; output_type: string; project: string }; usage: Usage };
const deep = readJson<Record<number, { primary?: Res; confirm?: Res }>>(DEEP_OUT);
const content = readJson<Record<number, { status: string }>>("content.json");

const labelPath = [ "data/labels.json", `${homedir()}/Downloads/labels.json` ].find(existsSync);
const labels = labelPath ? JSON.parse(readFileSync(labelPath, "utf8")) as { wanted: number[] } : null;
const wanted = new Set(labels?.wanted ?? []);
const days = Object.keys(filter);

// The Owner reviewed only part of the week: day 1 fully, day 2's top half by points (the page
// sorted by points). Label metrics count only reviewed Stories; the rest are unknown, not "unwanted".
const REVIEW: Record<string, number> = { "2026-11-20": 1, "2026-11-21": 0.5 };
const reviewed = new Set<number>();
for (const [d, frac] of Object.entries(REVIEW)) {
  const ds = stories.filter((s) => s.day === d).sort((a, b) => b.points - a.points);
  ds.slice(0, Math.ceil(ds.length * frac)).forEach((s) => reviewed.add(s.id));
}
for (const id of wanted) reviewed.add(id);
const labelDays = Object.keys(REVIEW);

const out: string[] = [];
const p = (s = "") => out.push(s);
const f2 = (n: number) => n.toFixed(2);
const stat = (xs: number[]) =>
  `${Math.min(...xs)}–${Math.max(...xs)} (mean ${(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1)})`;

p(`# Matching funnel results (PROTOTYPE, #6)`);
p();
p(`${stories.length} Stories at 20+ points over ${days.length} daily windows (${days[0]} … ${days.at(-1)}).`);
p(labels ? `Labels: ${wanted.size} Stories marked wanted out of ${reviewed.size} reviewed (${Object.entries(REVIEW).map(([d, f]) => `${d} ${f === 1 ? "fully" : `top ${f * 100}% by points`}`).join(", ")}). Label metrics below use only reviewed Stories.` : `Labels: none yet.`);
p();

// ranked list per day
const ranked = Object.fromEntries(days.map((d) => [d,
  filter[d].scores.map((f) => ({ f, s: byId.get(f.id)! }))
    .sort((a, b) => b.f.score - a.f.score || b.s.points - a.s.points)]));

// ---- volumes and labels per threshold
p(`## Candidates and label recall by threshold`);
p();
p(`| Threshold | Candidates / day | Wanted in pool / day | Wanted below threshold (week) |`);
p(`| --- | --- | --- | --- |`);
for (const t of THRESHOLDS) {
  const cand = days.map((d) => ranked[d].filter((r) => r.s.points >= t).length);
  const wp = labelDays.map((d) => ranked[d].filter((r) => r.s.points >= t && wanted.has(r.f.id)).length);
  const below = stories.filter((s) => s.points < t && wanted.has(s.id)).length;
  p(`| ${t}+ | ${stat(cand)} | ${labels ? stat(wp) : "–"} | ${labels ? below : "–"} |`);
}
p();

// ---- funnel per threshold x cap
const deepCost = (r: Res | undefined) => (r ? cost(r.usage) : 0);
p(`## Funnel by threshold and cap`);
p();
p(`Items = Deep match "send" verdicts among the day's top N filter survivors. Cascade = ${MODELS.deep} deep match on all N, ${MODELS.confirm ?? "confirm (off)"} on its sends. Digest fill counts days with ≥ 3 Items.`);
p(`Recall = wanted Stories that survive the Cheap filter's top N ÷ all wanted Stories that day (any points). Precision = Items the Owner labelled wanted.`);
p();
p(`| T | N | Filter recall | Small Items / day | Small days ≥3 | Small precision | Cascade Items / day | Cascade days ≥3 | Cascade precision | $ / month (cascade) |`);
p(`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
for (const t of THRESHOLDS) {
  for (const n of CAPS) {
    let rec = 0, recDen = 0, costDay = 0;
    const hi: number[] = [], ci: number[] = [];
    let hW = 0, hN = 0, cW = 0, cN = 0, missing = 0;
    for (const d of days) {
      const pool = ranked[d].filter((r) => r.s.points >= t);
      const top = pool.slice(0, n);
      if (d in REVIEW) {
        rec += top.filter((r) => wanted.has(r.f.id)).length;
        recDen += stories.filter((s) => s.day === d && wanted.has(s.id)).length;
      }
      // filter cost scales with pool size (measured on the 20+ pool)
      costDay += cost(filter[d].usage) * (pool.length / ranked[d].length);
      let h = 0, c = 0;
      for (const r of top) {
        const row = deep[r.f.id];
        if (!row?.primary) { missing++; continue; }
        costDay += deepCost(row.primary) + deepCost(row.confirm);
        const known = reviewed.has(r.f.id);
        if (row.primary.verdict.verdict === "send") { h++; if (known) { hN++; if (wanted.has(r.f.id)) hW++; } }
        if (row.confirm?.verdict.verdict === "send") { c++; if (known) { cN++; if (wanted.has(r.f.id)) cW++; } }
      }
      hi.push(h); ci.push(c);
    }
    const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "–");
    p(`| ${t}+ | ${n} | ${labels ? pct(rec, recDen) : "–"} | ${stat(hi)} | ${hi.filter((x) => x >= 3).length}/${days.length} | ${labels ? pct(hW, hN) : "–"} | ${stat(ci)} | ${ci.filter((x) => x >= 3).length}/${days.length} | ${labels ? pct(cW, cN) : "–"} | ${f2((costDay / days.length) * 30)}${missing ? ` (${missing} unmatched)` : ""} |`);
  }
}
p();

// ---- per-call costs and agreement
const rows = Object.values(deep);
const per = (k: "primary" | "confirm") => {
  const rs = rows.map((r) => r[k]).filter(Boolean) as Res[];
  const inT = rs.reduce((a, r) => a + r.usage.input, 0) / rs.length;
  const outT = rs.reduce((a, r) => a + r.usage.output, 0) / rs.length;
  const c = rs.reduce((a, r) => a + cost(r.usage), 0) / rs.length;
  return `${rs.length} calls, avg ${Math.round(inT)} in / ${Math.round(outT)} out tokens, $${c.toFixed(4)} each`;
};
p(`## Per-call cost`);
p();
const fu = Object.values(filter).map((f) => f.usage);
p(`- Cheap filter (${MODELS.filter}, effort ${EFFORT}): avg ${Math.round(fu.reduce((a, u) => a + u.input, 0) / fu.length)} in / ${Math.round(fu.reduce((a, u) => a + u.output, 0) / fu.length)} out tokens per day, $${(fu.reduce((a, u) => a + cost(u), 0) / fu.length).toFixed(4)} per day`);
p(`- Deep match ${MODELS.deep} (effort ${EFFORT}): ${per("primary")}`);
p(`- Confirm ${MODELS.confirm ?? "confirm (off)"} (effort ${EFFORT}): ${per("confirm")}`);
const hs = rows.filter((r) => r.primary?.verdict.verdict === "send");
const agree = hs.filter((r) => r.confirm?.verdict.verdict === "send").length;
p(`- ${MODELS.deep} sent ${hs.length} of ${rows.filter((r) => r.primary).length}; ${MODELS.confirm ?? "confirm (off)"} confirmed ${agree} of those (${Math.round((100 * agree) / Math.max(hs.length, 1))}%).`);
const st: Record<string, number> = {};
for (const id of Object.keys(deep)) st[content[+id]?.status ?? "?"] = (st[content[+id]?.status ?? "?"] ?? 0) + 1;
p(`- Article status of deep-matched Stories: ${Object.entries(st).map(([k, v]) => `${k} ${v}`).join(", ")}`);
p();

// ---- wanted stories the funnel missed, and Items the Owner didn't want
if (labels) {
  p(`## Wanted Stories and where they fell out (threshold 20, top 15)`);
  p();
  p(`| Day | Points | Filter score | Rank | Small | Confirm | Title |`);
  p(`| --- | --- | --- | --- | --- | --- | --- |`);
  for (const d of days) {
    ranked[d].forEach((r, i) => {
      if (!wanted.has(r.f.id)) return;
      const row = deep[r.f.id];
      p(`| ${d.slice(5)} | ${r.s.points} | ${r.f.score} | ${i + 1} | ${row?.primary?.verdict.verdict ?? "–"} | ${row?.confirm?.verdict.verdict ?? "–"} | ${r.s.title.replace(/\|/g, "/")} |`);
    });
  }
  p();
}
p(`## Cascade Items (${MODELS.confirm ?? "confirm (off)"} send)`);
p();
p(`| Day | Type | Project | Wanted | Title |`);
p(`| --- | --- | --- | --- | --- |`);
for (const [id, r] of Object.entries(deep)) {
  if (r.confirm?.verdict.verdict !== "send") continue;
  const s = byId.get(+id)!;
  const w = !labels ? "–" : wanted.has(+id) ? "yes" : reviewed.has(+id) ? "no" : "not reviewed";
  p(`| ${s.day.slice(5)} | ${r.confirm.verdict.output_type} | ${r.confirm.verdict.project} | ${w} | ${s.title.replace(/\|/g, "/")} |`);
}

writeFileSync("RESULTS.md", out.join("\n") + "\n");
console.log(out.join("\n"));
