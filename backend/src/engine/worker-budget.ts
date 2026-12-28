import type { DynamicRateLimiter } from './rate-limiter.js';

// Allocate integers by largest remainder. In particular, workers may receive zero.
export function allocateMessages(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => total * (w / sum));
  const counts = exact.map(Math.floor);
  const order = exact.map((x, i) => ({ i, remainder: x - counts[i] }))
    .sort((a, b) => b.remainder - a.remainder);
  const left = total - counts.reduce((a, b) => a + b, 0);
  for (let j = 0; j < left; j++) counts[order[j].i]++;
  return counts;
}

// One global token bucket for the entire run, including ramps and live QPS
// overrides. Each worker consumes only its slot. The last slot carries excess
// PDU/recipient costs of already dispatched batches back to the global bucket.
export class WorkerBudget {
  readonly slots: Int32Array;
  private readonly scores: number[];
  private readonly grants: number[];
  private readonly weights: number[];

  constructor(weights: number[], private readonly variableCost: boolean) {
    this.weights = weights.slice();
    this.scores = weights.map(() => 0);
    this.grants = weights.map(() => 0);
    this.slots = new Int32Array(new SharedArrayBuffer((weights.length + 1) * Int32Array.BYTES_PER_ELEMENT));
  }

  retire(workerId: number): void {
    this.weights[workerId] = 0;
    Atomics.store(this.slots, workerId, 0);
  }

  distribute(limiter: DynamicRateLimiter, elapsed: number): void {
    const count = this.weights.length;
    // A single request can cost more than a whole refill (e.g. 100 phones
    // at 40 SMS/s). Wait for its actual cost before granting the next batch.
    if (this.variableCost && this.weights.some((_, i) => Atomics.load(this.slots, i) > 0)) return;
    const debt = Atomics.exchange(this.slots, count, 0);
    if (debt) limiter.consumeExtra(debt, elapsed);
    const tokens = limiter.tryAcquire(elapsed, 10_000);
    if (!tokens) return;
    const sum = this.weights.reduce((a, b) => a + b, 0);
    if (!sum) return;
    this.grants.fill(0);
    // Smooth weighted round robin also works below one token per worker per second.
    const chunk = this.variableCost ? tokens : 1;
    for (let n = 0; n < tokens; n += chunk) {
      let best = -1;
      for (let i = 0; i < count; i++) {
        if (!this.weights[i]) continue;
        this.scores[i] += this.weights[i] * chunk;
        if (best < 0 || this.scores[i] > this.scores[best]) best = i;
      }
      this.scores[best] -= sum * chunk;
      if (this.variableCost) {
        Atomics.store(this.slots, best, chunk);
        return;
      }
      this.grants[best]++;
    }
    const qps = limiter.getTargetQps(elapsed);
    for (let i = 0; i < count; i++) {
      if (!this.grants[i]) continue;
      const cap = Math.max(1, Math.ceil(qps * 0.25 * this.weights[i] / sum));
      const room = cap - Atomics.load(this.slots, i);
      if (room > 0) Atomics.add(this.slots, i, Math.min(room, this.grants[i]));
    }
  }
}

// Only this worker consumes its slot. Settle the batch before releasing it so
// the producer always sees excess cost before it can issue the next grant.
export function settleGrant(slots: Int32Array, id: number, granted: number, remaining: number): void {
  if (remaining < 0) Atomics.add(slots, slots.length - 1, -remaining);
  Atomics.sub(slots, id, granted);
}
