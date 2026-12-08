import type { StubReportRespLatency } from '@sms-lab/shared';

const MAX_PENDING_ENTRIES = 65_536;
const PENDING_TTL_MS = 60_000;
const MAX_SEC_SAMPLES = 4_096;
const MAX_OVERALL_RING = 4_096;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function computePercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[idx]!);
}

/**
 * High-throughput, memory-bounded tracker for measuring the round-trip latency
 * between a Carrier Stub pushing a status report (CMPP/SMGP DELIVER, SGIP REPORT,
 * SMPP deliver_sm, HTTP callback POST) and receiving the SP client's RESP.
 */
export class ReportRespLatencyTracker {
  private readonly pendingBySocket = new Map<object, Map<string | number, number>>();
  private pendingTotal = 0;

  // Current 1-second window accumulators
  private secCount = 0;
  private secSumMs = 0;
  private secMaxMs = 0;
  private secSamples: number[] = [];

  // Cumulative overall accumulators
  private overallCount = 0;
  private overallSumMs = 0;
  private overallMaxMs = 0;
  private readonly overallRing = new Float64Array(MAX_OVERALL_RING);
  private overallRingIdx = 0;
  private overallRingFilled = 0;

  // Latest completed 1-second snapshot
  private latestSecond: StubReportRespLatency = {
    count: 0,
    avgMs: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0,
  };

  markSent(socketKey: object, seqKey: string | number): void {
    if (this.pendingTotal >= MAX_PENDING_ENTRIES) {
      this.pruneExpired(performance.now());
      if (this.pendingTotal >= MAX_PENDING_ENTRIES) return;
    }
    let map = this.pendingBySocket.get(socketKey);
    if (!map) {
      map = new Map<string | number, number>();
      this.pendingBySocket.set(socketKey, map);
    }
    if (!map.has(seqKey)) {
      this.pendingTotal++;
    }
    map.set(seqKey, performance.now());
  }

  markAcked(socketKey: object, seqKey: string | number): number | null {
    const map = this.pendingBySocket.get(socketKey);
    if (!map) return null;
    const sentAt = map.get(seqKey);
    if (sentAt === undefined) return null;
    map.delete(seqKey);
    this.pendingTotal = Math.max(0, this.pendingTotal - 1);
    const latencyMs = Math.max(0, performance.now() - sentAt);
    this.recordDirect(latencyMs);
    return latencyMs;
  }

  recordDirect(latencyMs: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
    this.secCount++;
    this.secSumMs += latencyMs;
    if (latencyMs > this.secMaxMs) this.secMaxMs = latencyMs;
    if (this.secSamples.length < MAX_SEC_SAMPLES) {
      this.secSamples.push(latencyMs);
    } else {
      // Reservoir sampling to keep 1s percentile distribution unbiased at extreme TPS
      const j = Math.floor(Math.random() * this.secCount);
      if (j < MAX_SEC_SAMPLES) this.secSamples[j] = latencyMs;
    }

    this.overallCount++;
    this.overallSumMs += latencyMs;
    if (latencyMs > this.overallMaxMs) this.overallMaxMs = latencyMs;
    this.overallRing[this.overallRingIdx] = latencyMs;
    this.overallRingIdx = (this.overallRingIdx + 1) % MAX_OVERALL_RING;
    if (this.overallRingFilled < MAX_OVERALL_RING) this.overallRingFilled++;
  }

  clearSocket(socketKey: object): void {
    const map = this.pendingBySocket.get(socketKey);
    if (!map) return;
    this.pendingTotal = Math.max(0, this.pendingTotal - map.size);
    this.pendingBySocket.delete(socketKey);
  }

  pruneExpired(nowMs = performance.now()): void {
    if (this.pendingTotal === 0) return;
    for (const [sock, map] of this.pendingBySocket) {
      for (const [k, ts] of map) {
        if (nowMs - ts > PENDING_TTL_MS) {
          map.delete(k);
          this.pendingTotal = Math.max(0, this.pendingTotal - 1);
        }
      }
      if (map.size === 0) {
        this.pendingBySocket.delete(sock);
      }
    }
  }

  rotateSecond(): StubReportRespLatency {
    this.pruneExpired(performance.now());
    if (this.secCount === 0) {
      this.latestSecond = { count: 0, avgMs: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
      return this.latestSecond;
    }
    const sorted = this.secSamples.sort((a, b) => a - b);
    this.latestSecond = {
      count: this.secCount,
      avgMs: round2(this.secSumMs / this.secCount),
      p95Ms: computePercentile(sorted, 95),
      p99Ms: computePercentile(sorted, 99),
      maxMs: round2(this.secMaxMs),
    };
    this.secCount = 0;
    this.secSumMs = 0;
    this.secMaxMs = 0;
    this.secSamples = [];
    return this.latestSecond;
  }

  getLatestSecond(): StubReportRespLatency {
    return this.latestSecond;
  }

  getOverall(): StubReportRespLatency {
    if (this.overallCount === 0) {
      return { count: 0, avgMs: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }
    const arr = new Array<number>(this.overallRingFilled);
    for (let i = 0; i < this.overallRingFilled; i++) {
      arr[i] = this.overallRing[i]!;
    }
    arr.sort((a, b) => a - b);
    return {
      count: this.overallCount,
      avgMs: round2(this.overallSumMs / this.overallCount),
      p95Ms: computePercentile(arr, 95),
      p99Ms: computePercentile(arr, 99),
      maxMs: round2(this.overallMaxMs),
    };
  }

  getPendingCount(): number {
    return this.pendingTotal;
  }

  reset(): void {
    this.pendingBySocket.clear();
    this.pendingTotal = 0;
    this.secCount = 0;
    this.secSumMs = 0;
    this.secMaxMs = 0;
    this.secSamples = [];
    this.overallCount = 0;
    this.overallSumMs = 0;
    this.overallMaxMs = 0;
    this.overallRingIdx = 0;
    this.overallRingFilled = 0;
    this.latestSecond = { count: 0, avgMs: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
}
