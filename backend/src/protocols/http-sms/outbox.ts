import http from 'node:http';
import https from 'node:https';
import { isHttpPushUrl } from '@sms-lab/shared';
import type { EventRow, Submission } from './codec.js';
import { acceptedPush, encodePush, type PushRequest, type PushSettings } from './push.js';

interface Task {
  durable?: boolean;
  account: string;
  row: EventRow;
  done: (result: 'ok' | 'failed' | 'overflow', latency: number,status?:number) => void;
}

interface Batch {
  tasks: Task[];
  url: string;
  settings: PushSettings;
  timer?: NodeJS.Timeout;
}

// Rows are either pending a push or available to pull, never in both places.
export class SmsOutbox {
  private readonly queues = new Map<string, Map<number, EventRow>>();
  private readonly pending = new Map<number, Batch>();
  private readonly batches = new Map<string, Batch>();
  private waiting = 0;
  constructor(private readonly capture: (op: EventRow['op'], request: PushRequest) => void) {}
  private readonly active = new Set<http.ClientRequest>();
  private seq = 0;
  private queued = 0;
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

  private retain(account: string, row: EventRow): boolean {
    if (this.queued >= 50000) return false;
    const key = row.op + ':' + account;
    let queue = this.queues.get(key);
    if (!queue) this.queues.set(key, queue = new Map());
    queue.set(++this.seq, row);
    this.queued++;
    return true;
  }

  pull(s: Submission): EventRow[] {
    const data: EventRow[] = [];
    const drKey = 'dr:' + s.account;
    const moKey = 'mo:' + s.account;
    const dr = s.pull === 'mo' ? undefined : this.queues.get(drKey);
    const mo = s.pull === 'dr' ? undefined : this.queues.get(moKey);
    let size = 0;
    const reports = dr?.entries();
    const messages = mo?.entries();
    let r = reports?.next().value;
    let m = messages?.next().value;
    while ((r || m) && data.length < s.limit) {
      const next = r && (!m || r[0] < m[0]) ? r : m!;
      size += Buffer.byteLength(JSON.stringify(next[1]));
      if (size > 4 * 1024 * 1024 && data.length) break;
      if (r && next === r) {
        data.push(r[1]);
        dr!.delete(r[0]);
        r = reports!.next().value;
      } else if (m) {
        data.push(m[1]);
        mo!.delete(m[0]);
        m = messages!.next().value;
      }
    }
    if (dr?.size === 0) this.queues.delete(drKey);
    if (mo?.size === 0) this.queues.delete(moKey);
    this.queued -= data.length;
    return data;
  }

  enqueue(account: string, row: EventRow, url: string | undefined, settings: PushSettings, done: Task['done'], durable=false): boolean {
    if (!url) {
      if (this.retain(account, row)) return true;
      done('overflow', 0);
      return false;
    }
    if (this.waiting >= 10000 || !isHttpPushUrl(url)) {
      done('overflow', 0);
      return false;
    }
    this.waiting++;
    const task = { account, row, done, durable };
    if (settings.protocol === 'http_plain' && row.op === 'dr' && settings.batchSize) {
      // Don't combine different SPs, endpoints or credentials across config edits.
      const key = JSON.stringify([account, url, settings]);
      let batch = this.batches.get(key);
      if (!batch) {
        batch = { tasks: [], url, settings, timer: setTimeout(() => this.flush(key), 50) };
        this.batches.set(key, batch);
      }
      batch.tasks.push(task);
      if (batch.tasks.length >= settings.batchSize) this.flush(key);
    } else {
      this.pending.set(++this.seq, { tasks: [task], url, settings });
      this.pump();
    }
    return true;
  }

  private flush(key: string): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.batches.delete(key);
    this.pending.set(++this.seq, batch);
    this.pump();
  }

  private pump(): void {
    while (this.active.size < 64 && this.pending.size) {
      const [key, { url, tasks, settings }] = this.pending.entries().next().value!;
      this.pending.delete(key);
      this.waiting -= tasks.length;
      const start = performance.now();
      const op = tasks[0].row.op;
      const wire = encodePush(settings, tasks.map(t => t.row));
      const target = new URL(url);
      const tls = target.protocol === 'https:';
      const post = wire.method === 'POST';
      if (!post) target.search += (target.search ? '&' : '') + wire.payload;
      this.capture(op, wire);
      const finish = (ok: boolean,status?:number) => {
        clearTimeout(deadline);
        if (!this.active.delete(req)) return;
        const elapsed = performance.now() - start;
        for (const task of tasks) {
          task.done(ok ? 'ok' : task.durable || this.retain(task.account, task.row) ? 'failed' : 'overflow', elapsed,status);
        }
        this.pump();
      };
      const req = (tls ? https : http).request(target, {
        method: wire.method, agent: tls ? this.httpsAgent : this.httpAgent,
        headers: post ? { 'Content-Type': wire.contentType, 'Content-Length': Buffer.byteLength(wire.payload) } : undefined,
      }, res => {
        let firstByte: number | undefined;
        res.on('error', () => finish(false));
        res.on('data', (chunk: Buffer) => { firstByte ??= chunk[0]; });
        res.on('end', () => finish(acceptedPush(settings.protocol, op, res.statusCode ?? 0, firstByte),res.statusCode));
      });
      this.active.add(req);
      const timeout = settings.protocol === 'http_techown' && op === 'dr' ? 20000 : 30000;
      const deadline = setTimeout(() => req.destroy(new Error('Callback timeout')), timeout);
      deadline.unref();
      req.once('error', () => finish(false));
      req.end(post ? wire.payload : undefined);
    }
  }

  clear(): void {
    for (const batch of this.batches.values()) clearTimeout(batch.timer);
    this.batches.clear();
    this.waiting = 0;
    this.pending.clear();
    for (const req of this.active) req.destroy(new Error('Stopping'));
    this.active.clear();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.queues.clear();
    this.queued = 0;
  }
}
