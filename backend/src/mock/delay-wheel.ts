import type net from 'node:net';
import { performance } from 'node:perf_hooks';

interface WheelTask {
  fn: () => void;
  socket?: net.Socket;
  targetStep: number;
}

/**
 * Coarse hashed timing wheel for stub response/report delays.
 * Uses monotonic performance.now() so NTP clock jumps never stall due tasks,
 * and corks target sockets once per batch to coalesce TCP writes.
 */
export class DelayWheel {
  private readonly tickMs: number;
  private readonly wheelSize: number;
  private readonly maxPending: number;
  private readonly buckets: WheelTask[][];
  private timer: NodeJS.Timeout | null = null;
  private startTimeMs = 0;
  private lastFlushedStep = 0;
  private pending = 0;
  private generation = 0;

  constructor(tickMs = 10, wheelSize = 4096, maxPending = 250_000) {
    this.tickMs = Math.max(1, tickMs);
    this.wheelSize = Math.max(64, wheelSize);
    this.maxPending = Math.max(1000, maxPending);
    this.buckets = Array.from({ length: this.wheelSize }, () => []);
  }

  size(): number {
    return this.pending;
  }

  schedule(fn: () => void, delayMs: number, socket?: net.Socket): boolean {
    if (!Number.isFinite(delayMs) || delayMs <= 0) {
      fn();
      return true;
    }
    if (this.pending >= this.maxPending) {
      return false;
    }

    const now = performance.now();
    if (!this.timer) {
      this.startTimeMs = now;
      this.lastFlushedStep = 0;
      this.timer = setInterval(() => this.flushDue(), this.tickMs);
      this.timer.unref();
    }

    const currentStep = Math.max(
      this.lastFlushedStep,
      Math.floor((now - this.startTimeMs) / this.tickMs)
    );
    const delaySteps = Math.max(1, Math.round(delayMs / this.tickMs));
    const targetStep = currentStep + delaySteps;
    const slot = targetStep % this.wheelSize;
    this.buckets[slot].push({ fn, socket, targetStep });
    this.pending++;
    return true;
  }

  private flushDue(): void {
    if (this.pending === 0) {
      this.stopTimer();
      return;
    }

    const nowStep = Math.floor((performance.now() - this.startTimeMs) / this.tickMs);
    if (nowStep <= this.lastFlushedStep) return;

    const delta = nowStep - this.lastFlushedStep;
    const slotsToCheck = Math.min(this.wheelSize, delta);
    const due: WheelTask[] = [];

    for (let i = 1; i <= slotsToCheck; i++) {
      const step = this.lastFlushedStep + i;
      const slot = step % this.wheelSize;
      const bucket = this.buckets[slot];
      if (bucket.length === 0) continue;

      const remaining: WheelTask[] = [];
      for (const task of bucket) {
        if (task.targetStep <= nowStep) {
          due.push(task);
          this.pending--;
        } else {
          remaining.push(task);
        }
      }
      this.buckets[slot] = remaining;
    }

    this.lastFlushedStep = nowStep;

    if (due.length > 0) {
      const gen = this.generation;
      const corked = new Set<net.Socket>();
      for (const t of due) {
        if (t.socket && !t.socket.destroyed && !corked.has(t.socket)) {
          t.socket.cork();
          corked.add(t.socket);
        }
      }
      try {
        for (const t of due) {
          if (this.generation !== gen) break;
          try {
            t.fn();
          } catch {
            // Isolate individual callback failures so the wheel keeps draining
          }
        }
      } finally {
        for (const sock of corked) {
          if (!sock.destroyed) {
            sock.uncork();
          }
        }
      }
    }

    if (this.pending === 0) {
      this.stopTimer();
    }
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  clear(): void {
    this.generation++;
    this.stopTimer();
    for (let i = 0; i < this.wheelSize; i++) {
      if (this.buckets[i].length > 0) {
        this.buckets[i] = [];
      }
    }
    this.pending = 0;
  }
}
