import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { statSync, statfsSync } from 'node:fs';
import os from 'node:os';
import type { SmsLabDatabase } from '../db/database.js';
import { SqliteAdapter } from '../db/storage.js';

export class SystemMonitor {
  private readonly histogram = monitorEventLoopDelay({ resolution: 10 });
  private usage = process.cpuUsage();
  private loop = performance.eventLoopUtilization();
  private written = 0;
  private when = performance.now();
  private timer: NodeJS.Timeout;
  private sample = { cpu: 0, loop: 0, p99: 0, writeRate: 0 };
  getWaiting = () => 0;
  private samples: {
    time: number;
    cpu: number;
    p99: number;
    rss: number;
    writeRate: number;
    waiting: number;
    queue: number;
    commit: number;
    free: number | null;
    worker: number;
  }[] = [];
  trend(seconds: number) {
    const range = Math.min(3600, Math.max(10, seconds));
    const result = this.samples.filter((s) => s.time >= Date.now() - range * 1000);
    const step = Math.ceil(result.length / 120);
    return result.filter((_, i) => i === result.length - 1 || i % step === 0);
  }
  constructor(private db: SmsLabDatabase) {
    this.histogram.enable();
    this.timer = setInterval(() => {
      const now = performance.now(),
        cpu = process.cpuUsage(),
        loop = performance.eventLoopUtilization();
      const written = db.storage.stats.written;
      const elapsed = Math.max(1, now - this.when);
      this.sample = {
        cpu:
          (cpu.user + cpu.system - this.usage.user - this.usage.system) /
          (10 * elapsed * os.availableParallelism()),
        loop: performance.eventLoopUtilization(loop, this.loop).utilization * 100,
        p99: this.histogram.percentile(99) / 1e6,
        writeRate: Math.round(((written - this.written) * 1000) / elapsed),
      };
      try {
        const m = this.snapshot();
        this.samples.push({
          ...this.sample,
          waiting: this.getWaiting(),
          time: m.time,
          rss: m.rss,
          free: m.free,
          queue: m.storage.queued,
          commit: m.storage.latencyMs,
          worker: Math.max(0, ...m.lanes.map((l) => l.util)),
        });
        if (this.samples.length > 3600) this.samples.shift();
      } catch {
        /* disk may be temporarily unavailable */
      }
      this.histogram.reset();
      this.written = written;
      this.when = now;
      this.loop = loop;
      this.usage = cpu;
    }, 1000);
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
    this.histogram.disable();
  }
  snapshot() {
    const path = this.db.dbFilePath;
    const { adapter, stats, capacity } = this.db.storage;
    const size = (p: string) => {
      try {
        return statSync(p).size;
      } catch {
        return 0;
      }
    };
    const disk = path === ':memory:' ? null : statfsSync(path);
    const mem = process.memoryUsage();
    return {
      ...this.sample,
      time: Date.now(),
      cores: os.availableParallelism(),
      rss: mem.rss,
      heap: mem.heapUsed,
      dbBytes: disk ? size(path) : 0,
      walBytes: disk ? size(path + '-wal') : 0,
      free: disk ? disk.bavail * disk.bsize : null,
      storage: { ...stats, capacity, age: stats.oldestAt ? Date.now() - stats.oldestAt : 0 },
      lanes:
        adapter instanceof SqliteAdapter
          ? [adapter.writer, adapter.reader].map((l) => ({ ...l.stats, util: l.load }))
          : [],
      retention: {
        waveDays: Number(process.env.SMS_LAB_WAVE_DAYS) || 0,
        traceDays: Number(process.env.SMS_LAB_TRACE_DAYS) || 0,
      },
    };
  }
  prometheus() {
    const s = this.db.storage.stats;
    return Object.entries({
      event_loop_p99_ms: this.sample.p99,
      process_cpu_percent: this.sample.cpu,
      storage_queued: s.queued,
      storage_failed_total: s.failed,
      storage_rejected_total: s.rejected,
      storage_written_total: s.written,
      storage_commit_ms: s.latencyMs,
    })
      .map(([name, v]) => 'sms_lab_' + name + ' ' + v + '\n')
      .join('');
  }
}
