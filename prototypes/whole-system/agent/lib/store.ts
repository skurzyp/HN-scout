// PROTOTYPE, throwaway. In-memory stand-in for Upstash Redis with the PRD's key names. It counts
// commands so the simulation can check the 500K/month free tier and the PRD's "~5 per tick" claim.
export class Store {
  kv = new Map<string, unknown>();
  expiry = new Map<string, number>();
  commands = 0;
  byPrefix: Record<string, number> = {};
  constructor(private now: () => number) {}
  private count(key: string) {
    this.commands++;
    const p = key.split(":")[0];
    this.byPrefix[p] = (this.byPrefix[p] ?? 0) + 1;
  }
  private alive(key: string) {
    const e = this.expiry.get(key);
    if (e !== undefined && e <= this.now()) {
      this.kv.delete(key);
      this.expiry.delete(key);
    }
    return this.kv.has(key);
  }
  get<T>(key: string): T | undefined {
    this.count(key);
    return this.alive(key) ? (structuredClone(this.kv.get(key)) as T) : undefined;
  }
  set(key: string, v: unknown, ttlMs?: number) {
    this.count(key);
    this.kv.set(key, structuredClone(v));
    if (ttlMs) this.expiry.set(key, this.now() + ttlMs);
    else this.expiry.delete(key);
  }
  del(key: string) {
    this.count(key);
    this.kv.delete(key);
  }
  // SADD/SISMEMBER over a Set value; one command each, as in Redis.
  sadd(key: string, ...members: string[]) {
    this.count(key);
    const s = new Set((this.kv.get(key) as string[]) ?? []);
    for (const m of members) s.add(m);
    this.kv.set(key, [...s]);
  }
  smembers(key: string): string[] {
    this.count(key);
    return ((this.kv.get(key) as string[]) ?? []).slice();
  }
  // INCRBYFLOAT for the daily spend record.
  incrByFloat(key: string, by: number): number {
    this.count(key);
    const v = Number(this.kv.get(key) ?? 0) + by;
    this.kv.set(key, v);
    return v;
  }
  lpushTrim(key: string, v: unknown, max: number) {
    this.count(key);
    const list = ((this.kv.get(key) as unknown[]) ?? []).slice();
    list.unshift(v);
    this.kv.set(key, list.slice(0, max));
  }
}
