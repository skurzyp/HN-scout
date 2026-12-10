// Article text for the Deep match (PRD section 2, #12): Readability over linkedom. About a quarter
// of linked Stories give too little text; those are judged from the HN discussion instead.
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { Story } from "./hn";

export type Article = { basedOn: "article" | "discussion"; status: string; text: string };

const MAX_CHARS = 40_000; // ~10K tokens; longer articles are cut
const MIN_CHARS = 1_500;

export async function articleFor(story: Story): Promise<Article> {
  if (!story.url) {
    const text = story.storyText ?? "";
    return { basedOn: text.length >= 200 ? "article" : "discussion", status: "ask_hn", text };
  }
  try {
    const res = await fetch(story.url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; hn-scout)" },
      signal: AbortSignal.timeout(10_000),
      redirect: "follow",
    });
    if (!res.ok) return { basedOn: "discussion", status: `http_${res.status}`, text: "" };
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("html")) return { basedOn: "discussion", status: "not_html", text: "" };
    const { document } = parseHTML(await res.text());
    const parsed = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
    ).parse();
    const text = (parsed?.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length < MIN_CHARS) return { basedOn: "discussion", status: "too_short", text };
    return { basedOn: "article", status: "ok", text: text.slice(0, MAX_CHARS) };
  } catch (e) {
    return {
      basedOn: "discussion",
      status: (e as Error).name === "TimeoutError" ? "timeout" : "fetch_error",
      text: "",
    };
  }
}
