import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isSmsHttp, type MockGatewayConfig } from '@sms-lab/shared';
import type { EventRow, Submission } from './codec.js';
import type { SmsOutbox } from './outbox.js';

export function initJournal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS sms_push_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, instance TEXT NOT NULL, account TEXT NOT NULL,
    op TEXT NOT NULL, payload TEXT NOT NULL, destination TEXT NOT NULL, due INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, error TEXT, created INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS push_due ON sms_push_jobs(instance,state,op,due);
  CREATE INDEX IF NOT EXISTS push_failures ON sms_push_jobs(state,id);
  CREATE TABLE IF NOT EXISTS sms_push_controls(op TEXT PRIMARY KEY, paused INTEGER DEFAULT 0, tps INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS push_overrides(instance TEXT,op TEXT,paused INTEGER,tps INTEGER,PRIMARY KEY(instance,op));
  CREATE TABLE IF NOT EXISTS push_attempts(id INTEGER PRIMARY KEY, job INTEGER,instance TEXT,op TEXT,at INTEGER,result TEXT,ms INTEGER,attempt INTEGER);
  CREATE INDEX IF NOT EXISTS push_attempt_scope ON push_attempts(instance,op,id);
  CREATE TABLE IF NOT EXISTS push_dispatch(job INTEGER PRIMARY KEY,started INTEGER);
  DELETE FROM push_dispatch;
  CREATE TABLE IF NOT EXISTS sms_push_counts(op TEXT PRIMARY KEY, sent INTEGER NOT NULL, failed INTEGER NOT NULL);`);
}

export function pushOverview(db: DatabaseSync, instance = '') {
  const groups = db
    .prepare('SELECT op,state,count(*) n,min(created) oldest FROM sms_push_jobs GROUP BY op,state')
    .all();
  const failed = db
    .prepare(
      "SELECT id,instance,op,attempts,error,created FROM sms_push_jobs WHERE state='failed' ORDER BY id DESC LIMIT 100"
    )
    .all();
  const args = instance ? [instance] : [];
  const filter = instance ? ' WHERE instance=?' : '';
  return {
    groups,
    failed,
    controls: db.prepare('SELECT * FROM sms_push_controls').all(),
    counts: db.prepare('SELECT * FROM sms_push_counts').all(),
    overrides: db.prepare('SELECT * FROM push_overrides').all(),
    queues: db
      .prepare(
        `SELECT instance,op,CASE WHEN d.job IS NULL THEN state ELSE 'sending' END phase,count(*) n,min(created) oldest
       FROM sms_push_jobs j LEFT JOIN push_dispatch d ON d.job=j.id GROUP BY 1,2,3`
      )
      .all(),
    ...(instance
      ? {
          history: db
            .prepare('SELECT * FROM push_attempts' + filter + ' ORDER BY id DESC LIMIT 100')
            .all(...args),
          jobs: db
            .prepare(
              `SELECT j.id,instance,op,CASE WHEN d.job IS NULL THEN state ELSE 'sending' END phase,attempts,created,due,error,
        CASE WHEN length(account)>4 THEN substr(account,1,2)||'***'||substr(account,-2) ELSE '***' END account
        FROM sms_push_jobs j LEFT JOIN push_dispatch d ON d.job=j.id WHERE instance=?
        ORDER BY state='failed' DESC,id LIMIT 200`
            )
            .all(...args),
        }
      : {}),
  };
}
export function retryPush(db: DatabaseSync, ids: number[]) {
  if (!ids.length || ids.length > 100) throw Error('请选择 1 至 100 个失败任务');
  return Number(
    db
      .prepare(
        `UPDATE sms_push_jobs SET state='ready',attempts=0,error=NULL,due=?
    WHERE state='failed' AND id IN (${ids.map(() => '?')})`
      )
      .run(Date.now(), ...ids).changes
  );
}
export function controlPush(
  db: DatabaseSync,
  op: 'dr' | 'mo',
  paused: boolean,
  tps: number,
  instance?: string,
  inherit = false
) {
  if (instance) {
    if (inherit) db.prepare('DELETE FROM push_overrides WHERE instance=? AND op=?').run(instance, op);
    else db.prepare('INSERT OR REPLACE INTO push_overrides VALUES(?,?,?,?)').run(instance, op, +paused, tps);
    return;
  }
  db.prepare('INSERT OR REPLACE INTO sms_push_controls(op,paused,tps) VALUES(?,?,?)').run(op, +paused, tps);
}

type Job = {
  id: number;
  account: string;
  op: 'mo' | 'dr';
  payload: string;
  destination: string;
  attempts: number;
};
type Config = Pick<MockGatewayConfig, 'protocol' | 'httpReportCallbackUrl' | 'httpMoCallbackUrl'>;
const urlFor = (cfg: Config, op: string) => (op === 'dr' ? cfg.httpReportCallbackUrl : cfg.httpMoCallbackUrl);
function destination(cfg: Config, op: string) {
  // Do not duplicate secrets or redirect queued messages after a configuration change.
  return createHash('sha256')
    .update(JSON.stringify([cfg.protocol, urlFor(cfg, op) || '']))
    .digest('hex');
}
export type PushItem = { account: string; row: EventRow; delay: number };

export class PushJournal {
  private db: DatabaseSync;
  private timer?: NodeJS.Timeout;
  private inflight = new Set<number>();
  private quotas = new Map<string, { sec: number; used: number }>();
  private readonly instance: string;
  constructor(
    path: string,
    private config: () => MockGatewayConfig,
    private outbox: SmsOutbox,
    private notify: (ok: boolean, op: string, account: string, ms: number) => void
  ) {
    const cfg = config();
    if (!cfg.id) throw Error('可靠推送必须指定挡板实例');
    this.instance = cfg.id;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL');
    if (path === ':memory:') initJournal(this.db);
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (e) {
        console.error('[push]', (e as Error).message);
      }
    }, 50);
    this.timer.unref();
  }
  save(items: PushItem[]) {
    if (!items.length) return;
    const cfg = this.config(),
      now = Date.now();
    const stmt = this.db.prepare(
      'INSERT INTO sms_push_jobs(instance,account,op,payload,destination,due,state,created) VALUES(?,?,?,?,?,?,?,?)'
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { account, row, delay } of items)
        stmt.run(
          this.instance,
          account,
          row.op,
          JSON.stringify(row),
          destination(cfg, row.op),
          now + delay,
          urlFor(cfg, row.op) ? 'ready' : 'pull',
          now
        );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  pull(s: Submission) {
    const where =
      "instance=? AND account=? AND state='pull' AND due<=?" +
      (s.pull === 'dr' || s.pull === 'mo' ? ' AND op=?' : '');
    const args = [
      this.instance,
      s.account,
      Date.now(),
      ...(s.pull === 'dr' || s.pull === 'mo' ? [s.pull] : []),
    ];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare('SELECT id,payload FROM sms_push_jobs WHERE ' + where + ' ORDER BY id LIMIT ?')
        .all(...args, s.limit);
      const del = this.db.prepare('DELETE FROM sms_push_jobs WHERE id=?');
      let bytes = 0;
      const items: EventRow[] = [];
      for (const row of rows) {
        bytes += Buffer.byteLength(String(row.payload));
        if (bytes > 4 * 1024 * 1024 && items.length) break;
        items.push(JSON.parse(String(row.payload)));
        del.run(row.id);
      }
      this.db.exec('COMMIT');
      return items;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  tick() {
    const cfg = this.config();
    if (!cfg.httpReliablePush || !isSmsHttp(cfg.protocol)) return;
    const now = Date.now(),
      sec = Math.floor(now / 1000);
    for (const op of ['dr', 'mo'] as const) {
      const global = this.db.prepare('SELECT paused,tps FROM sms_push_controls WHERE op=?').get(op);
      const local = this.db
        .prepare('SELECT paused,tps FROM push_overrides WHERE instance=? AND op=?')
        .get(this.instance, op);
      if (global?.paused || local?.paused) continue;
      const ctrl = local ?? global;
      let rate = this.quotas.get(op);
      if (!rate || rate.sec !== sec) this.quotas.set(op, (rate = { sec, used: 0 }));
      const url = urlFor(cfg, op);
      const jobs = this.db
        .prepare(
          "SELECT * FROM sms_push_jobs WHERE instance=? AND state='ready' AND op=? AND due<=? ORDER BY due,id LIMIT 512"
        )
        .all(this.instance, op, now) as unknown as Job[];
      for (const job of jobs) {
        if (this.inflight.size >= 256 || (ctrl?.tps && rate.used >= Number(ctrl.tps))) break;
        if (this.inflight.has(job.id)) continue;
        if (!url || job.destination !== destination(cfg, op)) {
          this.db
            .prepare("UPDATE sms_push_jobs SET state='failed',error='回调地址已变更' WHERE id=?")
            .run(job.id);
          continue;
        }
        rate.used++;
        this.db.prepare('INSERT OR REPLACE INTO push_dispatch VALUES(?,?)').run(job.id, now);
        this.inflight.add(job.id);
        const row: EventRow = JSON.parse(job.payload);
        this.outbox.enqueue(
          job.account,
          row,
          url,
          {
            protocol: cfg.protocol,
            method: cfg.httpSmsPushMethod,
            batchSize: cfg.httpPlainBatchSize,
            user: cfg.httpPlainPushUser,
            password: cfg.httpPlainPushPassword,
          },
          (result, ms, status) => {
            if (!this.timer) return;
            this.inflight.delete(job.id);
            const ok = result === 'ok';
            try {
              this.db.exec('BEGIN IMMEDIATE');
              this.db.prepare('DELETE FROM push_dispatch WHERE job=?').run(job.id);
              const entry = this.db
                .prepare(
                  'INSERT INTO push_attempts(job,instance,op,at,result,ms,attempt) VALUES(?,?,?,?,?,?,?)'
                )
                .run(
                  job.id,
                  this.instance,
                  op,
                  Date.now(),
                  status ? result + ' · HTTP ' + status : result,
                  Math.round(ms),
                  job.attempts + 1
                );
              if (Number(entry.lastInsertRowid) % 100 === 0)
                this.db
                  .prepare('DELETE FROM push_attempts WHERE id<=?')
                  .run(Number(entry.lastInsertRowid) - 2000);
              if (ok) this.db.prepare('DELETE FROM sms_push_jobs WHERE id=?').run(job.id);
              else
                this.db
                  .prepare('UPDATE sms_push_jobs SET state=?,attempts=attempts+1,due=?,error=? WHERE id=?')
                  .run(
                    job.attempts >= 4 ? 'failed' : 'ready',
                    Date.now() + 1000 * 2 ** job.attempts,
                    result === 'overflow' ? '推送队列已满' : '连接异常、超时或对端应答失败',
                    job.id
                  );
              this.db
                .prepare(
                  `INSERT INTO sms_push_counts VALUES(?,?,?) ON CONFLICT(op)
                DO UPDATE SET sent=sent+excluded.sent,failed=failed+excluded.failed`
                )
                .run(op, +ok, +!ok);
              this.db.exec('COMMIT');
            } catch (e) {
              if (this.db.isTransaction) this.db.exec('ROLLBACK');
              console.error('[push commit]', (e as Error).message);
              return;
            }
            this.notify(ok, op, job.account, ms);
          },
          true
        );
      }
    }
  }
  close() {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.inflight.size)
      this.db
        .prepare('DELETE FROM push_dispatch WHERE job IN (SELECT id FROM sms_push_jobs WHERE instance=?)')
        .run(this.instance);
    this.db.close();
  }
}
