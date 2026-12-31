import { Worker } from 'node:worker_threads';
import type { SmsLabDatabase } from './database.js';
import type { ReceiptStore } from './receipts.js';
import type { ReceiptEvent } from '../engine/receipt-events.js';
import type { TestRunRecord } from '@sms-lab/shared';

type Operations = Pick<ReceiptStore, 'list' | 'history' | 'resolve' | 'resolveBatch' | 'importTargets' | 'write'> &
  Pick<
    SmsLabDatabase,
    | 'getTestRunDetail' | 'reportSnapshot' | 'studioReview'
    | 'appendRunSnapshot'
    | 'saveTick'
    | 'finishRun'
    | 'deleteTestRun'
    | 'compactHistory'
    | 'listTestRuns'
    | 'upsertStubMoBatch'
    | 'pushOverview'
    | 'retryPush'
    | 'controlPush'
  >;
export type Method = keyof Operations;
export type Command = { [K in Method]: { method: K; args: Parameters<Operations[K]> } }[Method];
export interface StorageAdapter {
  readonly driver: 'sqlite' | 'mysql';
  call<K extends Method>(method: K, ...args: Parameters<Operations[K]>): Promise<ReturnType<Operations[K]>>;
  close(): Promise<void>;
}
export function execute(db: SmsLabDatabase, command: Command) {
  const { method, args } = command;
  const store = method in db.receipts ? db.receipts : db;
  const op = (store as unknown as Operations)[method] as (...args: unknown[]) => unknown;
  return op.apply(store, args);
}
type Reply = { id: number; result?: unknown; error?: string; ms: number };
type Job = { resolve: (v: unknown) => void; reject: (e: Error) => void; start: number };

class Lane {
  private seq = 0;
  // :memory: cannot be opened by another connection. Keep it FIFO and yield
  // between transactions so a burst of worker messages cannot starve sockets.
  private local = Promise.resolve();
  private jobs = new Map<number, Job>();
  private worker?: Worker;
  private fault?: Error;
  readonly stats = { completed: 0, errors: 0, lastMs: 0, peakMs: 0, waiting: 0 };
  constructor(
    private db: SmsLabDatabase,
    reader: boolean
  ) {
    if (db.dbFilePath === ':memory:') return;
    const ts = import.meta.url.endsWith('.ts');
    const entry = new URL(ts ? './storage-worker.ts' : './storage-worker.js', import.meta.url);
    const workerData = { path: db.dbFilePath, reader, entry: entry.href };
    this.worker = ts
      ? new Worker(
          `
      import('tsx/esm/api').then(m=>{m.register();return import(require('node:worker_threads').workerData.entry)})
    `,
          { eval: true, execArgv: [], workerData }
        )
      : new Worker(entry, { workerData, execArgv: [] });
    this.worker.on('message', (reply: Reply) => this.complete(reply));
    this.worker.on('error', (e) => this.fail(e instanceof Error ? e : Error(String(e))));
    this.worker.on('exit', () => this.fail(Error('存储线程已退出')));
  }
  get load() {
    return this.worker?.performance.eventLoopUtilization().utilization ?? 0;
  }
  private fail(error: Error) {
    this.fault = error;
    for (const job of this.jobs.values()) job.reject(error);
    this.jobs.clear();
    this.stats.waiting = 0;
  }
  private complete({ id, result, error, ms }: Reply) {
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);
    this.stats.waiting = this.jobs.size;
    this.stats.lastMs = ms;
    this.stats.peakMs = Math.max(this.stats.peakMs, ms);
    if (error) {
      this.stats.errors++;
      job.reject(Error(error));
    } else {
      this.stats.completed++;
      job.resolve(result);
    }
  }
  send(command: Command): Promise<unknown> {
    if (this.fault) return Promise.reject(this.fault);
    if (this.jobs.size >= 256) return Promise.reject(Error('存储请求队列已满'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const start = performance.now();
      this.jobs.set(id, { resolve, reject, start });
      this.stats.waiting = this.jobs.size;
      try {
        if (this.worker) this.worker.postMessage({ command, id });
        else
          this.local = this.local.then(
            () =>
              new Promise<void>((done) =>
                setImmediate(() => {
                  const t = performance.now();
                  try {
                    this.complete({ id, result: execute(this.db, command), ms: performance.now() - t });
                  } catch (e) {
                    this.complete({ id, error: (e as Error).message, ms: performance.now() - t });
                  } finally {
                    done();
                  }
                })
              )
          );
      } catch (e) {
        this.complete({ id, error: (e as Error).message, ms: performance.now() - start });
      }
    });
  }
  async close() {
    if (!this.worker) return this.local;
    if (!this.fault) {
      this.worker.postMessage({ close: true });
      await new Promise<void>((resolve) => this.worker!.once('exit', () => resolve()));
    }
  }
}

export class SqliteAdapter implements StorageAdapter {
  readonly driver = 'sqlite';
  readonly reader: Lane;
  readonly writer: Lane;
  constructor(db: SmsLabDatabase) {
    this.reader = new Lane(db, true);
    this.writer = new Lane(db, false);
  }
  call<K extends Method>(method: K, ...args: Parameters<Operations[K]>) {
    const lane = ['list', 'history', 'getTestRunDetail', 'studioReview', 'reportSnapshot', 'listTestRuns', 'pushOverview'].includes(method)
      ? this.reader
      : this.writer;
    return lane.send({ method, args } as Command) as Promise<ReturnType<Operations[K]>>;
  }
  async close() {
    await Promise.all([this.reader.close(), this.writer.close()]);
  }
}

type Batch = {
  events: ReceiptEvent[];
  runId?: string;
  weight: number;
  start: number;
  resolve: () => void;
  reject: (e: Error) => void;
};
export class StoragePipeline {
  private queue: Batch[] = [];
  private timer?: NodeJS.Timeout;
  private buffered = 0;
  private pending = new Set<Promise<void>>();
  private activeTimes = new Map<Batch, number>();
  private failures = new Map<string, string>();
  private closed = false;
  readonly stats = {
    queued: 0,
    peak: 0,
    written: 0,
    rejected: 0,
    failed: 0,
    batches: 0,
    latencyMs: 0,
    oldestAt: 0,
  };
  constructor(
    readonly adapter: StorageAdapter,
    readonly capacity = 32768,
    readonly batchSize = 256,
    readonly waitMs = 8
  ) {}
  get busy() {
    return this.stats.queued >= this.capacity * 0.7;
  }
  enqueue(events: ReceiptEvent[], runId?: string): Promise<void> {
    if (!events.length) return Promise.resolve();
    const weight = events.reduce((n, e) => n + (e.type === 'targets' ? Math.max(1, e.targets.length) : 1), 0);
    if (this.closed || weight + this.stats.queued > this.capacity) {
      this.stats.rejected += weight;
      return Promise.reject(Error('回执队列已满或已关闭，请稍后重试'));
    }
    const start = Date.now();
    this.stats.oldestAt ||= start;
    this.stats.queued += weight;
    this.stats.peak = Math.max(this.stats.peak, this.stats.queued);
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ events, weight, runId, start, resolve, reject });
      this.buffered += weight;
      if (this.buffered >= this.batchSize) this.flush();
      else this.timer ??= setTimeout(() => this.flush(), this.waitMs);
    });
  }
  track(p: Promise<unknown>, runId?: string) {
    const task = p
      .then(
        () => {},
        (e: Error) => {
          if (runId) this.failures.set(runId, e.message);
          else console.error('[storage]', e.message);
        }
      )
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.buffered = 0;
    const waiting = this.queue;
    this.queue = [];
    // Preserve order across different run owners. A callback batch is never split.
    for (let i = 0; i < waiting.length; ) {
      const first = waiting[i],
        jobs: Batch[] = [];
      let weight = 0;
      do {
        const job = waiting[i++];
        jobs.push(job);
        weight += job.weight;
      } while (i < waiting.length && weight + waiting[i].weight <= this.batchSize);
      this.stats.batches++;
      this.activeTimes.set(first, first.start);
      const events = jobs.flatMap((j) =>
        j.events.map((e) => (e.type === 'targets' ? { ...e, ownerRun: j.runId } : e))
      );
      const task = this.adapter
        .call('write', events)
        .then(
          () => {
            this.stats.written += weight;
            for (const j of jobs) j.resolve();
          },
          (error: Error) => {
            this.stats.failed += weight;
            for (const j of jobs) j.reject(error);
          }
        )
        .finally(() => {
          this.stats.latencyMs = Date.now() - first.start;
          this.stats.queued -= weight;
          this.activeTimes.delete(first);
          this.stats.oldestAt = this.activeTimes.values().next().value ?? this.queue[0]?.start ?? 0;
          this.pending.delete(task);
        });
      this.pending.add(task);
    }
  }
  async barrier() {
    this.flush();
    await Promise.all([...this.pending]);
  }
  async finish(run: TestRunRecord) {
    await this.barrier();
    const error = this.failures.get(run.id);
    this.failures.delete(run.id);
    if (error && run.summary) {
      run.status = run.summary.status = 'failed';
      run.summary.failureReason = error;
    }
    this.flush();
    return this.adapter.call('finishRun', run);
  }
  async close() {
    this.closed = true;
    await this.barrier();
    await this.adapter.close();
  }
}
