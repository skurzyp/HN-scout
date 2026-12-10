// The cross-run store (PRD → System architecture → State). Upstash Redis in production, an
// in-memory map in tests. Only the commands HN Scout uses are exposed.
import { Redis } from "@upstash/redis";

export type SetOptions = { nx?: boolean; px?: number };

export interface Kv {
  get<T>(key: string): Promise<T | null>;
  /** Returns false when `nx` is set and the key already exists. */
  set(key: string, value: unknown, opts?: SetOptions): Promise<boolean>;
  del(key: string): Promise<void>;
  pexpire(key: string, ms: number): Promise<void>;
  sadd(key: string, members: string[]): Promise<void>;
  smismember(key: string, members: string[]): Promise<boolean[]>;
  incrbyfloat(key: string, by: number): Promise<number>;
  lpushTrim(key: string, value: unknown, max: number): Promise<void>;
  lrange<T>(key: string, start: number, stop: number): Promise<T[]>;
  hgetall<T>(key: string): Promise<Record<string, T>>;
  hset(key: string, field: string, value: unknown): Promise<void>;
  hdel(key: string, field: string): Promise<void>;
}

class UpstashKv implements Kv {
  // Redis.fromEnv() reads UPSTASH_REDIS_REST_URL/TOKEN, or the Marketplace's KV_REST_API_URL/TOKEN.
  constructor(private redis = Redis.fromEnv()) {}
  get<T>(key: string) {
    return this.redis.get<T>(key);
  }
  async set(key: string, value: unknown, opts: SetOptions = {}) {
    const res = opts.nx
      ? opts.px
        ? await this.redis.set(key, value, { nx: true, px: opts.px })
        : await this.redis.set(key, value, { nx: true })
      : opts.px
        ? await this.redis.set(key, value, { px: opts.px })
        : await this.redis.set(key, value);
    return res === "OK";
  }
  async del(key: string) {
    await this.redis.del(key);
  }
  async pexpire(key: string, ms: number) {
    await this.redis.pexpire(key, ms);
  }
  async sadd(key: string, members: string[]) {
    if (!members.length) return;
    const [first, ...rest] = members as [string, ...string[]];
    await this.redis.sadd(key, first, ...rest);
  }
  async smismember(key: string, members: string[]) {
    if (!members.length) return [];
    const res = await this.redis.smismember(key, members);
    return res.map((x) => x === 1);
  }
  async incrbyfloat(key: string, by: number) {
    return Number(await this.redis.incrbyfloat(key, by));
  }
  async lpushTrim(key: string, value: unknown, max: number) {
    const p = this.redis.pipeline();
    p.lpush(key, value);
    p.ltrim(key, 0, max - 1);
    await p.exec();
  }
  lrange<T>(key: string, start: number, stop: number) {
    return this.redis.lrange<T>(key, start, stop);
  }
  async hgetall<T>(key: string) {
    return ((await this.redis.hgetall<Record<string, T>>(key)) ?? {}) as Record<string, T>;
  }
  async hset(key: string, field: string, value: unknown) {
    await this.redis.hset(key, { [field]: value });
  }
  async hdel(key: string, field: string) {
    await this.redis.hdel(key, field);
  }
}

export class MemoryKv implements Kv {
  private data = new Map<string, unknown>();
  private expiry = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}
  private live(key: string) {
    const e = this.expiry.get(key);
    if (e !== undefined && e <= this.now()) {
      this.data.delete(key);
      this.expiry.delete(key);
    }
    return this.data.has(key);
  }
  async get<T>(key: string) {
    return this.live(key) ? (structuredClone(this.data.get(key)) as T) : null;
  }
  async set(key: string, value: unknown, opts: SetOptions = {}) {
    if (opts.nx && this.live(key)) return false;
    this.data.set(key, structuredClone(value));
    if (opts.px) this.expiry.set(key, this.now() + opts.px);
    else this.expiry.delete(key);
    return true;
  }
  async del(key: string) {
    this.data.delete(key);
    this.expiry.delete(key);
  }
  async pexpire(key: string, ms: number) {
    if (this.live(key)) this.expiry.set(key, this.now() + ms);
  }
  async sadd(key: string, members: string[]) {
    const s = new Set((this.live(key) ? (this.data.get(key) as string[]) : []) ?? []);
    for (const m of members) s.add(m);
    this.data.set(key, [...s]);
  }
  async smismember(key: string, members: string[]) {
    const s = new Set((this.live(key) ? (this.data.get(key) as string[]) : []) ?? []);
    return members.map((m) => s.has(m));
  }
  async incrbyfloat(key: string, by: number) {
    const v = Number(this.live(key) ? this.data.get(key) : 0) + by;
    this.data.set(key, v);
    return v;
  }
  async lpushTrim(key: string, value: unknown, max: number) {
    const list = ((this.live(key) ? this.data.get(key) : []) as unknown[]).slice();
    list.unshift(structuredClone(value));
    this.data.set(key, list.slice(0, max));
  }
  async lrange<T>(key: string, start: number, stop: number) {
    const list = (this.live(key) ? this.data.get(key) : []) as T[];
    return list.slice(start, stop < 0 ? undefined : stop + 1);
  }
  private hash(key: string) {
    return (this.live(key) ? this.data.get(key) : {}) as Record<string, unknown>;
  }
  async hgetall<T>(key: string) {
    return structuredClone(this.hash(key)) as Record<string, T>;
  }
  async hset(key: string, field: string, value: unknown) {
    this.data.set(key, { ...this.hash(key), [field]: structuredClone(value) });
  }
  async hdel(key: string, field: string) {
    const h = { ...this.hash(key) };
    delete h[field];
    this.data.set(key, h);
  }
}

let shared: Kv | null = null;
export function kv(): Kv {
  shared ??= new UpstashKv();
  return shared;
}
