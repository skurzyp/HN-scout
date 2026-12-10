import { describe, expect, test } from "bun:test";
import {
  applyTap,
  digestKeyboard,
  type Feedback,
  type FeedbackItem,
  parseTapData,
  pickExamples,
  usefulRate,
  usefulRateLine,
} from "./feedback";
import { DAY } from "./time";

const item = (hnId: number): FeedbackItem => ({
  hnId,
  title: `Story ${hnId}`,
  url: `https://example.com/${hnId}`,
  outputType: "improvement",
  target: "my-app",
  why: "uses x",
  runId: "run-1",
});
const meta = { profileAt: 1 };

const fb = (
  hnId: number,
  reaction: Feedback["reaction"],
  updatedAt: number,
  reason?: Feedback["reason"],
): Feedback => ({
  ...item(hnId),
  reaction,
  ...(reason ? { reason } : {}),
  profileAt: 1,
  createdAt: updatedAt,
  updatedAt,
});

describe("applyTap", () => {
  test("the latest Reaction tap wins and clears an earlier reason", () => {
    const down = applyTap(null, item(1), "down", 10, meta);
    expect(down?.reaction).toBe("down");
    expect(down?.reasonOpen).toBe(true);
    const reasoned = applyTap(down, item(1), "wrong", 11, meta);
    expect(reasoned).toMatchObject({ reaction: "down", reason: "wrong" });
    expect(reasoned?.reasonOpen).toBeUndefined();
    const up = applyTap(reasoned, item(1), "up", 12, meta);
    expect(up).toMatchObject({ reaction: "up", createdAt: 10, updatedAt: 12 });
    expect(up?.reason).toBeUndefined();
    expect(applyTap(up, item(1), "more", 13, meta)?.reaction).toBe("more");
  });

  test("an Issue tap records 👍 only when the Item has no Reaction", () => {
    expect(applyTap(null, item(1), "issue", 10, meta)?.reaction).toBe("up");
    const down = applyTap(null, item(1), "down", 10, meta);
    expect(applyTap(down, item(1), "issue", 11, meta)).toBeNull();
  });

  test("a reason counts only after 👎, and ↩ closes the reason row with no reason", () => {
    expect(applyTap(null, item(1), "off_topic", 10, meta)).toBeNull();
    const up = applyTap(null, item(1), "up", 10, meta);
    expect(applyTap(up, item(1), "wrong", 11, meta)).toBeNull();
    const down = applyTap(null, item(1), "down", 10, meta);
    const closed = applyTap(down, item(1), "no_reason", 11, meta);
    expect(closed).toMatchObject({ reaction: "down" });
    expect(closed?.reason).toBeUndefined();
    expect(closed?.reasonOpen).toBeUndefined();
  });

  test("tapping the Reaction already set changes nothing", () => {
    const up = applyTap(null, item(1), "up", 10, meta);
    expect(applyTap(up, item(1), "up", 11, meta)).toBeNull();
  });
});

describe("pickExamples", () => {
  const now = 200 * DAY;

  test("only the last 90 days count; with none, both blocks are empty", () => {
    expect(pickExamples([fb(1, "up", now - 91 * DAY)], now)).toEqual({ filter: [], deep: [] });
  });

  test("Cheap filter: every More like this first, then most recent, 👍 and 👎 within 2:1", () => {
    const records = [
      ...Array.from({ length: 10 }, (_, i) => fb(100 + i, "up", now - i * 1000)),
      fb(200, "down", now - 50_000),
      fb(201, "down", now - 60_000, "too_generic"), // feeds only the Deep match
      fb(300, "more", now - 80 * DAY),
    ];
    const { filter } = pickExamples(records, now);
    expect(filter[0]?.hnId).toBe(300);
    const pos = filter.filter((r) => r.reaction !== "down").length;
    const neg = filter.filter((r) => r.reaction === "down").length;
    expect(neg).toBe(1);
    expect(pos).toBe(2);
    expect(filter.map((r) => r.hnId)).not.toContain(201);
  });

  test("Cheap filter takes all of one side when the other has none", () => {
    const records = Array.from({ length: 25 }, (_, i) => fb(i + 1, "up", now - i));
    expect(pickExamples(records, now).filter).toHaveLength(20);
  });

  test("Deep match: up to 6, at least 2 positive and 2 negative when available", () => {
    const records = [
      ...Array.from({ length: 8 }, (_, i) => fb(100 + i, "up", now - i)),
      fb(200, "down", now - 100, "wrong"),
      fb(201, "down", now - 200),
      fb(202, "down", now - 300, "off_topic"), // feeds only the Cheap filter
    ];
    const { deep } = pickExamples(records, now);
    expect(deep).toHaveLength(6);
    expect(deep.filter((r) => r.reaction === "down").map((r) => r.hnId)).toEqual([200, 201]);
    expect(deep.map((r) => r.hnId)).not.toContain(202);
  });
});

describe("usefulRate", () => {
  test("counts rated Items in the window and 👎 reasons", () => {
    const records = [
      fb(1, "up", 10),
      fb(2, "more", 20),
      fb(3, "down", 30, "off_topic"),
      fb(4, "down", 40, "too_generic"),
      fb(5, "down", 50),
      fb(6, "up", 5), // before the window
    ];
    const r = usefulRate(records, 10, 100);
    expect(r).toEqual({ rated: 5, useful: 2, reasons: { off_topic: 1, too_generic: 1 } });
    expect(usefulRateLine(r)).toBe(
      "Last week: 2 of 5 rated Items useful · 👎: 1 off-topic, 1 too generic",
    );
    expect(usefulRateLine(usefulRate([], 0, 1))).toBe("Last week: no Items rated.");
  });
});

describe("digestKeyboard", () => {
  const items = [1, 2].map((hnId) => ({
    ...item(hnId),
    body: "b",
    confidence: 8,
    topic: `t${hnId}`,
    basedOn: "article" as const,
    outputType: hnId === 1 ? ("improvement" as const) : ("tldr" as const),
  }));
  const runId = "run-mbx1q2w3-ab12";

  test("one row per Item, Issue only on Improvements, callback_data round-trips within 64 bytes", () => {
    const kb = digestKeyboard(runId, items, new Map(), true);
    expect(kb.inline_keyboard.map((r) => r.map((b) => b.text))).toEqual([
      ["1 👍", "1 👎", "1 More", "1 Issue"],
      ["2 👍", "2 👎", "2 More"],
    ]);
    for (const b of kb.inline_keyboard.flat()) {
      const data = "callback_data" in b ? b.callback_data : "";
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(parseTapData(data)?.runId).toBe(runId);
    }
    expect(digestKeyboard(runId, items, new Map(), false).inline_keyboard[0]).toHaveLength(3);
  });

  test("an open reason row replaces the Item's row; a filed issue becomes a URL button", () => {
    const fb = new Map<number, Feedback>([
      [1, { ...fb1(), reaction: "down", reasonOpen: true }],
      [
        2,
        { ...fb1(), hnId: 2, reaction: "up", issue: { repo: "r", number: 42, url: "https://x" } },
      ],
    ]);
    const kb = digestKeyboard(runId, items, fb, true);
    expect(kb.inline_keyboard[0]?.map((b) => b.text)).toEqual([
      "1 off-topic",
      "1 generic",
      "1 wrong",
      "1 knew it",
      "↩",
    ]);
    expect(kb.inline_keyboard[1]?.map((b) => b.text)).toEqual([
      "2 👍 ✓",
      "2 👎",
      "2 More",
      "2 #42",
    ]);
  });
});

function fb1(): Feedback {
  return { ...item(1), reaction: "up", profileAt: 1, createdAt: 1, updatedAt: 1 };
}
