// The Cost cap (PRD section 7): model spend per local day across every Model slot. A call is refused
// before it starts once the day's spend has reached the cap, so it overshoots by at most one call.
import type { Price } from "./config";
import type { Kv } from "./store";
import { DAY, localDate } from "./time";

export type Usage = {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
};

export class CostCapReached extends Error {
  constructor(readonly capUsd: number) {
    super(`Daily cost cap ($${capUsd.toFixed(2)}) reached`);
  }
}

/** Dollars for one call, or null when the model has no known price. */
export function callCost(u: Usage, price: Price | null): number | null {
  if (!price) return null;
  // OpenAI's output count already includes reasoning tokens, so they are not added again.
  const uncached = Math.max(0, u.inputTokens - u.cachedInputTokens - u.cacheWriteTokens);
  return (
    (uncached * price.in +
      u.cachedInputTokens * price.cachedIn +
      u.cacheWriteTokens * price.cacheWrite +
      u.outputTokens * price.out) /
    1e6
  );
}

export class CostLedger {
  constructor(
    private store: Kv,
    private capUsd: number,
    private timeZone: string,
    private now: () => number = Date.now,
  ) {}

  private key() {
    return `spend:${localDate(this.now(), this.timeZone)}`;
  }

  async spent(): Promise<number> {
    return Number((await this.store.get<number>(this.key())) ?? 0);
  }

  async canSpend(): Promise<boolean> {
    if (this.capUsd === 0) return true;
    return (await this.spent()) < this.capUsd;
  }

  async assertCanSpend(): Promise<void> {
    if (!(await this.canSpend())) throw new CostCapReached(this.capUsd);
  }

  async add(usd: number | null): Promise<void> {
    const key = usd === null ? `${this.key()}:unknown` : this.key();
    await this.store.incrbyfloat(key, usd ?? 1);
    await this.store.pexpire(key, 3 * DAY);
  }
}
