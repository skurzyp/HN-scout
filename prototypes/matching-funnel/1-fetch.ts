// PROTOTYPE, throwaway. Fetch 7 daily windows of HN stories (20+ points) from Algolia.
// Window D = the 24 h before 07:00 Europe/Warsaw on day D (the #5 default digest time).
// Caveat: points are read now, so older windows show settled points, not points at run time.
import { writeJson, type Story } from "./lib";

const DAYS = 7;
const MIN_POINTS = 20;
// 2026-11-26 07:00 Europe/Warsaw (CET, UTC+1) = 06:00 UTC
const LAST_RUN = Date.UTC(2026, 10, 26, 6, 0, 0) / 1000;

const stories: Story[] = [];
for (let d = DAYS - 1; d >= 0; d--) {
  const end = LAST_RUN - d * 86400;
  const start = end - 86400;
  const day = new Date((end + 3600) * 1000).toISOString().slice(0, 10);
  const url =
    `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=1000` +
    `&numericFilters=created_at_i>${start},created_at_i<=${end},points>=${MIN_POINTS}`;
  const res = await fetch(url);
  const json: any = await res.json();
  for (const h of json.hits) {
    const tags: string[] = h._tags ?? [];
    stories.push({
      id: Number(h.objectID),
      day,
      title: h.title,
      url: h.url ?? null,
      domain: h.url ? new URL(h.url).hostname.replace(/^www\./, "") : "news.ycombinator.com",
      points: h.points,
      comments: h.num_comments ?? 0,
      createdAt: h.created_at_i,
      storyText: h.story_text ?? null,
      kind: tags.includes("ask_hn") ? "ask_hn" : tags.includes("show_hn") ? "show_hn" : "link",
    });
  }
  const n = json.hits.length;
  const n50 = json.hits.filter((h: any) => h.points >= 50).length;
  console.log(`${day}: ${n} stories at ${MIN_POINTS}+ points, ${n50} at 50+`);
}
writeJson("stories.json", stories);
console.log(`total ${stories.length} -> data/stories.json`);
