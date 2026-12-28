import type { LoadStage, LoadTestConfig } from '@sms-lab/shared';

export function getStagesTotalDurationSec(stages?: LoadStage[]): number {
  if (!Array.isArray(stages) || stages.length === 0) return 0;
  let total = 0;
  for (const st of stages) {
    total += Math.max(1, Math.round(st.durationSec || 0));
  }
  return total;
}

export function getRunLimits(config: LoadTestConfig): { maxDurationMs: number; targetTotalMsgs: number } {
  if (config.loadMode === 'fixed_count') {
    return { maxDurationMs: Infinity, targetTotalMsgs: config.totalMessages };
  }
  const stagesSec = config.loadMode === 'stages' ? getStagesTotalDurationSec(config.stages) : 0;
  return { maxDurationMs: Math.max(1, stagesSec || config.durationSec || 30) * 1000, targetTotalMsgs: Infinity };
}

export class DynamicRateLimiter {
  private readonly config: LoadTestConfig;
  private overrideQps: number | null = null;
  private tokens = 0;
  private lastRefillMs = performance.now();

  constructor(config: LoadTestConfig) {
    this.config = config;
    this.reset();
  }

  reset(): void {
    this.lastRefillMs = performance.now();
    // Start with small initial burst capacity (50ms worth) so QPS ramps smoothly
    this.tokens = Math.max(1, Math.min(20, this.getTargetQps(0) * 0.05));
  }

  setTargetQps(qps: number): void {
    this.overrideQps = Math.max(1, Math.min(100_000, qps));
  }

  getTargetQps(elapsedMs: number): number {
    if (this.overrideQps !== null) {
      return this.overrideQps;
    }
    const elapsedSec = Math.max(0, elapsedMs / 1000);
    switch (this.config.loadMode) {
      case 'step': {
        const stepInterval = Math.max(1, this.config.stepIntervalSec || 10);
        const steps = Math.floor(elapsedSec / stepInterval);
        const qps =
          (this.config.stepStartQps || 10) +
          steps * (this.config.stepIncrementQps || 10);
        return Math.min(this.config.stepMaxQps || 500, Math.max(1, qps));
      }
      case 'burst': {
        const cycle = Math.max(2, this.config.burstCycleSec || 20);
        const peak = Math.max(1, Math.min(cycle, this.config.burstPeakSec || 5));
        const pos = elapsedSec % cycle;
        return pos < peak
          ? Math.max(1, this.config.burstPeakQps || 200)
          : Math.max(1, this.config.burstBaseQps || 20);
      }
      case 'stages': {
        const stages = this.config.stages;
        if (!Array.isArray(stages) || stages.length === 0) {
          return Math.max(1, this.config.targetQps || 50);
        }
        let cursor = 0;
        for (let i = 0; i < stages.length; i++) {
          const st = stages[i];
          const dur = Math.max(1, st.durationSec || 1);
          if (elapsedSec <= cursor + dur || i === stages.length - 1) {
            const ratio = Math.max(0, Math.min(1, (elapsedSec - cursor) / dur));
            const startQ = Math.max(1, st.startQps || 1);
            const endQ = Math.max(1, st.endQps || startQ);
            return Math.max(1, Math.round(startQ + (endQ - startQ) * ratio));
          }
          cursor += dur;
        }
        return Math.max(1, stages[stages.length - 1].endQps || 50);
      }
      case 'fixed_count':
      case 'constant':
      default:
        return Math.max(1, this.config.targetQps || 50);
    }
  }

  /**
   * Try to consume up to `maxCount` tokens; returns actual granted tokens (0 if empty).
   */
  tryAcquire(elapsedMs: number, maxCount = 1): number {
    const now = performance.now();
    const dtSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    this.lastRefillMs = now;

    const qps = this.getTargetQps(elapsedMs);
    const maxBurst = Math.max(2, Math.min(10_000, qps * 0.25));
    this.tokens = Math.min(maxBurst, this.tokens + dtSec * qps);

    if (this.tokens < 1) {
      return 0;
    }
    const granted = Math.min(maxCount, Math.floor(this.tokens));
    this.tokens -= granted;
    return granted;
  }

  /**
   * Deduct extra tokens when limiting by underlying PDU count for multi-part SMS.
   * Clamps negative debt to avoid multi-second starvation stalls and returns whether
   * token budget remains positive for continuing the current grant batch.
   */
  consumeExtra(count: number, elapsedMs = 0): boolean {
    if (count <= 0) return this.tokens >= 1;
    const qps = this.getTargetQps(elapsedMs);
    const maxDebt = Math.max(1000, qps * 1.5);
    this.tokens = Math.max(-maxDebt, this.tokens - count);
    return this.tokens >= 1;
  }
}
