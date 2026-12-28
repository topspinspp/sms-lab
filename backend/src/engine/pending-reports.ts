import type { ProtocolType, ScenarioCategory } from '@sms-lab/shared';

import { messageKey } from '../protocols/common.js';

interface Entry {
  sentAtMs: number;
  remaining: number;
  category?: ScenarioCategory;
}

function keyFor(channelId: string, protocol: ProtocolType, msgId: string): string {
  return `${protocol}:${messageKey(channelId, msgId)}`;
}

/** Ordered by submit time. A batch has one lookup key but many outstanding reports. */
export class PendingReports {
  private readonly entries = new Map<string, Entry>();
  private pending = 0;
  private nextSweep = 0;

  constructor(private readonly sweepThreshold: number) {}

  get count(): number {
    return this.pending;
  }

  track(
    channelId: string, protocol: ProtocolType, msgId: string,
    recipients: number, category?: ScenarioCategory
  ): void {
    const now = performance.now();
    if (this.entries.size >= this.sweepThreshold && now >= this.nextSweep) {
      // Bound work per submission even after a long pause. Avoid repeatedly
      // visiting the same (still live) head on every acknowledgement.
      const removed = this.prune(60_000, 2048);
      this.nextSweep = now + (removed === 2048 ? 10 : 1000);
    }
    const key = keyFor(channelId, protocol, msgId);
    const old = this.entries.get(key);
    if (old) {
      this.pending -= old.remaining;
      this.entries.delete(key); // reinsertion keeps expiration order
    }
    const remaining = Math.max(1, recipients);
    this.entries.set(key, { sentAtMs: now, remaining, category });
    this.pending += remaining;
  }

  receive(channelId: string, protocol: ProtocolType, msgId: string, duplicate: boolean): Entry | undefined {
    const key = keyFor(channelId, protocol, msgId);
    const entry = this.entries.get(key);
    if (entry && !duplicate) {
      this.pending--;
      if (--entry.remaining === 0) this.entries.delete(key);
    }
    return entry;
  }

  prune(maxAgeMs: number, limit = Infinity): number {
    const cutoff = performance.now() - maxAgeMs;
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.sentAtMs >= cutoff || removed >= limit) break;
      this.pending -= entry.remaining;
      this.entries.delete(key);
      removed++;
    }
    return removed;
  }
}
