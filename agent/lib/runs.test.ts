import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Config } from "./config";
import { type Attempt, beginRun, endRun, isRunDue, K, recoverCrashed } from "./runs";
import { MemoryKv } from "./store";
import { HOUR, MINUTE } from "./time";

const at = (iso: string) => Date.parse(iso);
const config = { timeZone: "Europe/Warsaw", digestTime: "07:00" } as Config;

describe("isRunDue", () => {
  const base = {
    timeZone: "Europe/Warsaw",
    digestTime: "07:00",
    profileReady: true,
    lastSentAt: null,
    attempts: [],
  };

  test("waits for the digest time in the Owner's zone", () => {
    expect(isRunDue({ ...base, now: at("2026-12-10T05:59:00Z") }).due).toBe(false); // 06:59 Warsaw
    expect(isRunDue({ ...base, now: at("2026-12-10T06:00:00Z") }).due).toBe(true); // 07:00 Warsaw
  });

  test("not due once today's Digest went out, due again tomorrow", () => {
    const lastSentAt = at("2026-12-10T06:02:00Z");
    expect(isRunDue({ ...base, lastSentAt, now: at("2026-12-10T18:00:00Z") }).due).toBe(false);
    expect(isRunDue({ ...base, lastSentAt, now: at("2026-12-11T06:15:00Z") }).due).toBe(true);
  });

  test("a time zone change never skips a day (PRD example: Tokyo → Warsaw)", () => {
    // Nov 30 Digest at 07:00 Tokyo = 23:00 Nov 29 Warsaw. After the switch it reads as Nov 29.
    const lastSentAt = at("2026-11-29T22:00:00Z");
    const nov30Warsaw0700 = at("2026-11-30T06:00:00Z");
    expect(isRunDue({ ...base, lastSentAt, now: nov30Warsaw0700 }).due).toBe(true);
  });

  test("gives up after 3 unsent scheduled attempts; manual ones don't count", () => {
    const now = at("2026-12-10T09:00:00Z");
    const failed = (i: number, manual = false): Attempt => ({
      runId: `r${i}`,
      at: now - i * HOUR,
      manual,
      outcome: "failed",
    });
    expect(isRunDue({ ...base, now, attempts: [failed(1), failed(2), failed(3, true)] }).due).toBe(
      true,
    );
    expect(isRunDue({ ...base, now, attempts: [failed(1), failed(2), failed(3)] }).due).toBe(false);
  });
});

describe("Run lock and failure lines", () => {
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    sent.length = 0;
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_OWNER_ID = "1";
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("a second Run can't start while the lock is held; ending releases it", async () => {
    const store = new MemoryKv();
    const a = await beginRun(store, { now: 1, manual: false });
    expect(a).not.toBeNull();
    expect(await beginRun(store, { now: 2, manual: true })).toBeNull();
    await endRun(store, config, a as string, "sent");
    expect(await store.get(K.runLock)).toBeNull();
    expect(await beginRun(store, { now: 3, manual: true })).not.toBeNull();
  });

  test("ending never releases another Run's lock", async () => {
    const store = new MemoryKv();
    const a = await beginRun(store, { now: 1, manual: false });
    await endRun(store, config, "someone-else", "failed", "x");
    expect(await store.get<string>(K.runLock)).toBe(a);
  });

  test("the third failed scheduled attempt sends one line, a manual failure replies", async () => {
    let now = at("2026-12-10T06:00:00Z");
    const store = new MemoryKv(() => now);
    for (let i = 0; i < 3; i++) {
      const id = (await beginRun(store, { now, manual: false })) as string;
      await endRun(store, config, id, "failed", "Algolia HTTP 503", now);
      now += 15 * MINUTE;
    }
    expect(sent).toEqual(["Today's Digest failed 3 times: Algolia HTTP 503. /run to try again."]);
    const manual = (await beginRun(store, { now, manual: true, replyTo: "42" })) as string;
    await endRun(store, config, manual, "failed", "boom", now);
    expect(sent.at(-1)).toBe("Run failed: boom");
  });

  test("a Run whose lock expired with no end recorded is marked failed", async () => {
    let now = 0;
    const store = new MemoryKv(() => now);
    const id = (await beginRun(store, { now, manual: false })) as string;
    now += 31 * MINUTE; // lock TTL passed
    await recoverCrashed(store, config, now);
    const attempts = (await store.get<Attempt[]>(K.attempts)) ?? [];
    expect(attempts.find((a) => a.runId === id)).toMatchObject({
      outcome: "failed",
      error: "no end recorded",
    });
  });
});
