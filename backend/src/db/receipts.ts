import { CounterChanges, incrementSql, aggregate, rawAggregate, installReceiptIndex } from './receipt-index.js';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { MetricsSnapshot, ReceiptPage, ReceiptChange, ReceiptHistory, ProtocolType } from '@sms-lab/shared';
import { receiptPhone, type ReceiptEvent } from '../engine/receipt-events.js';
import { credit, refreshRates, ReceiptRollup, type Row } from './receipt-stats.js';
import { decide, reportTime, type Incoming, type Settings } from './receipt-policy.js';

const keyOf = (r: Row) => [r.channelId, r.protocol, r.messageId, r.phone];
const match = 'channelId=? AND protocol=? AND messageId=? AND phone=?';
const fields = 'eventId,at,previousStatus,previousDelivered,status,delivered,doneTime,policy,action,decidedAt';

export class ReceiptStore {
  private live?: ReceiptRollup;
  private changes?:CounterChanges;
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync, initialized = false) {
    if (initialized) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_receipts (
        channelId TEXT NOT NULL, protocol TEXT NOT NULL, messageId TEXT NOT NULL, phone TEXT NOT NULL,
        runId TEXT, category TEXT, manual INTEGER NOT NULL DEFAULT 0,
        firstAt TEXT, lastAt TEXT, status TEXT, delivered INTEGER, doneTime TEXT, cost INTEGER,
        hits INTEGER NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0, conflicts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(channelId,protocol,messageId,phone)
      );
      CREATE INDEX IF NOT EXISTS dr_run ON delivery_receipts(runId);
      CREATE INDEX IF NOT EXISTS dr_recent ON delivery_receipts(lastAt) WHERE hits>0;
      CREATE INDEX IF NOT EXISTS dr_message ON delivery_receipts(messageId) WHERE hits>0;
      CREATE TRIGGER IF NOT EXISTS dr_remove_run AFTER DELETE ON test_runs
      BEGIN DELETE FROM delivery_receipts WHERE runId=OLD.id; END;
      CREATE TABLE IF NOT EXISTS receipt_changes (
        eventId INTEGER PRIMARY KEY AUTOINCREMENT,
        channelId TEXT NOT NULL, protocol TEXT NOT NULL, messageId TEXT NOT NULL, phone TEXT NOT NULL,
        at TEXT NOT NULL, previousStatus TEXT, previousDelivered INTEGER,
        status TEXT NOT NULL, delivered INTEGER NOT NULL, doneTime TEXT NOT NULL,
        policy TEXT, action TEXT NOT NULL, decidedAt TEXT
      );
      CREATE INDEX IF NOT EXISTS rc_key ON receipt_changes(channelId,protocol,messageId,phone,eventId DESC);
      CREATE INDEX IF NOT EXISTS dr_repeats ON delivery_receipts(runId) WHERE hits>1;
      CREATE TRIGGER IF NOT EXISTS dr_remove_changes AFTER DELETE ON delivery_receipts
      WHEN OLD.hits>1 BEGIN DELETE FROM receipt_changes WHERE channelId=OLD.channelId AND protocol=OLD.protocol
        AND messageId=OLD.messageId AND phone=OLD.phone; END;
    `);
    const columns = this.db.prepare('PRAGMA table_info(delivery_receipts)').all();
    if (!columns.some(c => c.name === 'corrections')) {
      this.transaction(() => {
        db.exec(`ALTER TABLE delivery_receipts ADD COLUMN corrections INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE delivery_receipts ADD COLUMN pendingId INTEGER;
          ALTER TABLE delivery_receipts ADD COLUMN latestTime INTEGER;`);
        // v1.6.0 counted conflicts as duplicates. No historical payloads exist to replay.
        for (const run of this.sql(`SELECT runId,category,sum(conflicts) n FROM delivery_receipts
          WHERE hits>1 AND conflicts>0 AND runId IS NOT NULL GROUP BY runId,category`).all()) {
          const s = this.summary(String(run.runId));
          if (!s) continue;
          const n = Number(run.n);
          s.totalReportConflicts = (s.totalReportConflicts ?? 0) + n;
          s.totalReportsDuplicate = Math.max(0, (s.totalReportsDuplicate ?? 0) - n);
          const cat = s.categoryMetrics?.find(c => c.category === run.category);
          if (cat) {
            cat.reportConflicts = (cat.reportConflicts ?? 0) + n;
            cat.reportsDuplicate = Math.max(0, cat.reportsDuplicate - n);
          }
          this.save(String(run.runId), s);
        }
      });
    }
    installReceiptIndex(db);
  }

  private sql(sql: string) {
    let st = this.statements.get(sql);
    if (!st) this.statements.set(sql, st = this.db.prepare(sql));
    return st;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.changes=new CounterChanges();
      const value = fn();
      if(this.changes.size) this.changes.commit(this.sql(incrementSql));
      this.changes=undefined;
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      this.changes=undefined;
      this.live = undefined;
      this.db.exec('ROLLBACK');
      throw err;
    }
  }


  private summary(id: string): MetricsSnapshot | null {
    const record = this.sql("SELECT summary_json FROM test_runs WHERE id=? AND status IN ('completed','stopped','failed')").get(id);
    return record?.summary_json ? JSON.parse(String(record.summary_json)) : null;
  }

  private settings(id: string): Settings {
    const result = this.sql(`SELECT json_extract(extra_json,'$.receiptPolicy') policy,
      json_extract(extra_json,'$.receiptTimeOrder') timeOrder FROM channels WHERE id=?`).get(id);
    return { receiptPolicy: (result?.policy ?? 'latest') as Settings['receiptPolicy'], receiptTimeOrder: result?.timeOrder !== 0 };
  }

  // A single hit already contains the complete initial state. Materialise its
  // history only on a resend to keep the normal load path at one row per target.
  private change(row: Row, next: Incoming, action: ReceiptChange['action'], policy: Settings['receiptPolicy'] | null) {
    return Number(this.sql(`INSERT INTO receipt_changes(channelId,protocol,messageId,phone,
      at,previousStatus,previousDelivered,status,delivered,doneTime,policy,action)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(...keyOf(row), next.at,
        action === 'initial' ? null : row.status, action === 'initial' ? null : row.delivered,
        next.status,next.delivered,next.doneTime,policy,action).lastInsertRowid);
  }

  private update(row: Row) {
    this.sql(`UPDATE delivery_receipts SET status=?,delivered=?,doneTime=?,hits=?,lastAt=?,conflicts=?,
      corrections=?,pendingId=?,latestTime=? WHERE ${match}`).run(row.status,row.delivered,row.doneTime,
      row.hits,row.lastAt,row.conflicts,row.corrections,row.pendingId,row.latestTime,...keyOf(row));
  }

  private repeat(old: Row, next: Incoming, options: Settings) {
    if (old.hits === 1 || !this.sql(`SELECT 1 FROM receipt_changes WHERE ${match} LIMIT 1`).get(...keyOf(old))) {
      this.change(old, { ...old, doneTime: old.doneTime ?? '', at: old.firstAt }, 'initial', null);
    }
    const pending = old.pendingId
      ? this.sql('SELECT * FROM receipt_changes WHERE eventId=?').get(old.pendingId) as unknown as ReceiptChange
      : undefined;
    const { row, action, supersede } = decide(old, next, pending, options);
    if (supersede) this.sql("UPDATE receipt_changes SET action='superseded',decidedAt=? WHERE eventId=?")
      .run(next.at,old.pendingId);
    const id = this.change(old,next,action,options.receiptPolicy);
    if (action === 'pending') row.pendingId = id;
    this.update(row);
    return row;
  }

  write(events: (ReceiptEvent & {ownerRun?:string})[], defaultRun?: string) {
    if (!events.length) return;
    this.transaction(() => {
      const summaries = new Map<string, MetricsSnapshot | null>();
      const policies = new Map<string, Settings>();
      for (const event of events) {
        if (event.type === 'targets') {
          const runId=event.ownerRun ?? defaultRun;
          if (!runId) continue;
          for (const t of event.targets) {
            if (!t.id || !t.phone) continue;
            const target = this.sql(`INSERT INTO delivery_receipts(channelId,protocol,messageId,phone,runId,category)
              VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET runId=excluded.runId, category=excluded.category
              WHERE runId IS NULL AND firstAt >= (SELECT started_at FROM test_runs WHERE id=excluded.runId) RETURNING hits`)
              .get(event.channelId, event.protocol, t.id, receiptPhone(t.phone), runId, event.category ?? null);
            // An early callback just acquired its owner. Rebuild on the next tick.
            if(target?.hits) {
              const attached=this.sql('SELECT * FROM delivery_receipts WHERE '+match)
                .get(event.channelId,event.protocol,t.id,receiptPhone(t.phone)) as unknown as Row;
              this.changes!.add({...attached,runId:null},-1);
              this.changes!.add(attached);
              if(this.live?.runId===runId) this.live=undefined;
            }
          }
          continue;
        }
        const r = event.report;
        const id = r.smsId || r.msgId;
        if (!id || !r.channelId) continue;
        const key = [r.channelId, r.protocol, id, receiptPhone(r.destPhone || '')];
        const incoming = { status: r.stat, delivered: Number(r.isDelivered), at: event.at, doneTime: r.doneTime ?? '' };
        let row = this.sql(`INSERT INTO delivery_receipts
          (channelId,protocol,messageId,phone,firstAt,lastAt,status,delivered,doneTime,cost,hits)
          VALUES(?,?,?,?,?,?,?,?,?,?,1)
          ON CONFLICT DO UPDATE SET hits=1,firstAt=excluded.firstAt,lastAt=excluded.lastAt,
            status=excluded.status,delivered=excluded.delivered,doneTime=excluded.doneTime,cost=excluded.cost
          WHERE hits=0 RETURNING *`).get(...key,event.at,event.at,r.stat,
          incoming.delivered,incoming.doneTime,r.cost && r.cost > 0 ? r.cost : 1) as unknown as Row;
        let old: Row | undefined;
        if (!row) {
          old = this.sql(`SELECT * FROM delivery_receipts WHERE ${match}`).get(...key) as unknown as Row;
          if (!policies.has(r.channelId)) policies.set(r.channelId, this.settings(r.channelId));
          row = this.repeat(old, incoming, policies.get(r.channelId)!);
        }
        if(old) this.changes!.add(old,-1);
        this.changes!.add(row);
        if (!row.runId) continue;
        if (!summaries.has(row.runId)) summaries.set(row.runId, this.summary(row.runId));
        const summary = summaries.get(row.runId);
        if (!summary) {
          if (this.live?.runId === row.runId) this.live.update(row,old);
          continue;
        }
        if (!old) {
          this.markLate(row);
          this.changes!.add(row,-1);
          this.changes!.add({...row,late:1});
        }
        credit(summary, row, old);
      }
      for (const [id, s] of summaries) if (s) this.save(id, s);
    });
  }

  history(receiptId: number, offset: number, limit: number): ReceiptHistory | undefined {
    const row = this.sql('SELECT * FROM delivery_receipts WHERE rowid=? AND hits>0').get(receiptId) as unknown as Row;
    if (!row) return;
    const key = keyOf(row);
    const total = Number(this.sql(`SELECT count(*) n FROM receipt_changes WHERE ${match}`).get(...key)!.n);
    if (!total) return { total: 1, items: offset ? [] : [{
      eventId: 0, at: row.firstAt, previousStatus: null, previousDelivered: null, status: row.status,
      delivered: row.delivered, doneTime: row.doneTime, action: 'initial', policy: null, decidedAt: null,
    }] };
    const items = this.sql(`SELECT ${fields} FROM receipt_changes WHERE ${match}
      ORDER BY eventId DESC LIMIT ? OFFSET ?`).all(...key,limit,offset);
    return { total, items: items as unknown as ReceiptChange[] };
  }

  resolve(receiptId: number, eventId: number, approve: boolean) {
    return this.transaction(()=>this.decidePending(receiptId,eventId,approve));
  }
  resolveBatch(items:{id:number;eventId:number}[],approve:boolean){
    return this.transaction(()=>{
      for(const {id,eventId} of items){
        if(!this.sql('SELECT 1 FROM delivery_receipts WHERE rowid=? AND pendingId=?').get(id,eventId))throw Error('候选已变化，整批未处理，请刷新');
      }
      return items.map(({id,eventId})=>this.decidePending(id,eventId,approve));
    });
  }
  private decidePending(receiptId:number,eventId:number,approve:boolean){
      const old = this.sql('SELECT * FROM delivery_receipts WHERE rowid=? AND pendingId=?')
        .get(receiptId,eventId) as unknown as Row;
      if (!old) throw Error('此回执已处理或候选状态发生变化，请刷新后重试');
      const candidate = this.sql(`SELECT * FROM receipt_changes WHERE eventId=? AND action='pending' AND ${match}`)
        .get(eventId,...keyOf(old)) as unknown as ReceiptChange;
      if (!candidate) throw Error('找不到待确认的状态');
      const action = approve ? 'approved' : 'rejected';
      this.sql('UPDATE receipt_changes SET action=?,decidedAt=? WHERE eventId=?').run(action,new Date().toISOString(),eventId);
      const row: Row = { ...old, pendingId: null };
      if (approve) {
        row.status = candidate.status;
        row.delivered = candidate.delivered;
        row.doneTime = candidate.doneTime;
        row.latestTime = reportTime(candidate.doneTime,old.protocol) ?? old.latestTime ?? reportTime(old.doneTime,old.protocol);
        row.corrections++;
        const s = old.runId && this.summary(old.runId);
        if (this.live?.runId === old.runId) this.live.update(row,old);
        if (s && old.runId) {
          credit(s, row, old);
          this.save(old.runId,s);
        }
      }
      this.update(row);
      this.changes!.add(old,-1);
      this.changes!.add(row);
      return { action, status: row.status, runId: row.runId };
  }

  // Worker counters only distinguish first vs repeat. After the first resend
  // use the committed ledger for both live and final snapshots.
  reconcile(s: MetricsSnapshot, force = false) {
    if (force) this.live = undefined;
    if (!s.runId) return;
    if (this.live?.runId !== s.runId) {
      this.live = undefined;
      if (!this.sql(force ? 'SELECT 1 FROM delivery_receipts WHERE runId=? AND hits>0 LIMIT 1' :
        'SELECT 1 FROM delivery_receipts WHERE runId=? AND hits>1 LIMIT 1').get(s.runId)) return;
      const totals = this.sql(`SELECT channelId,protocol,category,delivered,
        CASE WHEN delivered=0 THEN status END failure, count(*) n, sum(hits) hits, sum(cost) cost,
        sum(conflicts) conflicts,sum(corrections) corrections,max(lastAt) lastAt
        FROM delivery_receipts WHERE runId=? AND hits>0
        GROUP BY channelId,protocol,category,delivered,failure`).all(s.runId);
      this.live = new ReceiptRollup(s.runId,totals as unknown as ConstructorParameters<typeof ReceiptRollup>[1]);
    }
    this.live.project(s);
  }

  private save(id: string, summary: MetricsSnapshot) {
    refreshRates(summary);
    this.sql('UPDATE test_runs SET summary_json=? WHERE id=?').run(JSON.stringify(summary), id);
  }

  private markLate(r: Row) {
    this.sql('UPDATE delivery_receipts SET late=1 WHERE channelId=? AND protocol=? AND messageId=? AND phone=?')
      .run(r.channelId, r.protocol, r.messageId, r.phone);
  }

  // Legacy runs had no per-recipient send ledger. Never infer their ownership from a time range.
  importTargets(runId: string, channelId: string, targets: { id: string; phone: string }[]) {
    return this.transaction(() => {
      const run = this.sql("SELECT * FROM test_runs WHERE id=? AND status IN ('completed','stopped','failed')").get(runId);
      if (!run?.summary_json) throw Error('请选择已结束的历史任务');
      if (JSON.parse(String(run.config_json)).executionMode==='performance')
        throw Error('极限性能模式不支持历史补关联');
      const s: MetricsSnapshot = JSON.parse(String(run.summary_json));
      const ch = s.channelMetrics.find(c => c.channelId === channelId);
      if (!ch || !JSON.parse(String(run.config_json)).enableReportTracking) throw Error('通道不属于该任务或未开启回执追踪');
      const existing = this.sql('SELECT count(*) n, min(manual) manual FROM delivery_receipts WHERE runId=?').get(runId)!;
      if (existing.manual === 0 || (s.totalReportsUnique ?? s.totalReportsReceived) !== (s.lateReports ?? 0))
        throw Error('只能为缺少逐条提交记录且原回执数为零的旧任务导入');
      let registered = 0, credited = 0;
      for (const t of targets) {
        const key = [channelId, ch.protocol, t.id, receiptPhone(t.phone)];
        const old = this.sql('SELECT * FROM delivery_receipts WHERE channelId=? AND protocol=? AND messageId=? AND phone=?')
          .get(...key) as unknown as Row | undefined;
        if (old?.runId === runId) continue;
        if (old?.runId || (old && old.firstAt < String(run.started_at))) throw Error('清单有归属冲突，未导入任何记录');
        if (++registered + Number(existing.n) > (s.totalReturnedSmsIds ?? s.totalPduSuccess))
          throw Error('清单超过任务受理数量，未导入任何记录');
        this.sql(`INSERT INTO delivery_receipts(channelId,protocol,messageId,phone,runId,manual)
          VALUES(?,?,?,?,?,1) ON CONFLICT DO UPDATE SET runId=excluded.runId,manual=1,late=1`).run(...key,runId);
        if (old) {
          this.changes!.add(old,-1);
          this.changes!.add({...old,runId,late:1});
          credit(s, old); credited++;
        }
      }
      if (credited) this.save(runId, s);
      return { registered, credited };
    });
  }

  list(filters: Parameters<ReceiptStore['queryPage']>[0]):ReceiptPage {
    if(this.db.isTransaction) return this.queryPage(filters);
    this.db.exec('BEGIN');
    try {
      const result=this.queryPage(filters);
      this.db.exec('COMMIT');
      return result;
    } catch(err){this.db.exec('ROLLBACK');throw err;}
  }

  private queryPage(filters: { state?: string; channelId?: string; runId?: string; messageId?: string; phone?: string;
    protocol?: ProtocolType; status?: string; categories?:boolean; beforeAt?: string; beforeId?: number; offset: number; limit: number }): ReceiptPage {
    const where = ['hits>0'];
    const args: (string|number)[] = [];
    for (const key of ['channelId','runId','messageId','phone','protocol','status'] as const) {
      const value = filters[key];
      if (value) { where.push(key + '=?'); args.push(key === 'phone' ? receiptPhone(value) : value); }
    }
    const states: Record<string,string> = { unmatched:'runId IS NULL', matched:'runId IS NOT NULL',
      late:'late=1', pending:'pendingId IS NOT NULL', corrected:'corrections>0', duplicate:'hits>1+conflicts', failed:'delivered=0', conflict:'conflicts>0' };
    const categories = filters.categories
      ? this.db
          .prepare(
            'SELECT count(*) AS total,' +
              Object.entries(states)
                .map(([k, v]) => 'count(*) FILTER (WHERE ' + v + ') AS "' + k + '"')
                .join(',') +
              ' FROM delivery_receipts WHERE ' +
              where.join(' AND ')
          )
          .get(...args)
      : undefined;
    if (filters.state && Object.hasOwn(states, filters.state)) where.push(states[filters.state]);
    // With identical lastAt keys, SQLite can otherwise choose the global
    // time index for sparse queues and walk the entire ledger on an empty page.
    const sparse:Record<string,string> = {
      pending:'dr_pending', unmatched:'dr_unmatched', conflict:'dr_conflict', duplicate:'dr_duplicate',
    };
    const index = filters.state && Object.hasOwn(sparse,filters.state) && !filters.messageId
      ? ' INDEXED BY '+sparse[filters.state] : '';
    const from = ' FROM delivery_receipts'+index+' WHERE ' + where.join(' AND ');
    const simple = !filters.state && !filters.messageId && !filters.phone && !filters.status;
    const totals = simple
      ? this.sql('SELECT '+aggregate+' FROM receipt_totals WHERE '+['total>0',...where.slice(1)].join(' AND ')).get(...args)
      : this.sql('SELECT '+rawAggregate+from).get(...args);
    const seek = filters.beforeAt && filters.beforeId ? ' AND (lastAt,rowid)<(?,?)' : '';
    if (seek) args.push(filters.beforeAt!,filters.beforeId!);
    const items = this.db.prepare(`SELECT rowid AS receiptId,channelId,protocol,messageId,
      CASE WHEN length(phone)>7 THEN substr(phone,1,3)||'****'||substr(phone,-4) ELSE '***' END phone,
      status,delivered,runId,late,hits,firstAt,lastAt,doneTime,conflicts,corrections,pendingId,
      (SELECT status FROM receipt_changes WHERE eventId=pendingId) pendingStatus,
      (SELECT delivered FROM receipt_changes WHERE eventId=pendingId) pendingDelivered` + from +
      seek+' ORDER BY lastAt DESC,rowid DESC LIMIT ? OFFSET ?').all(...args,filters.limit,seek ? 0 : filters.offset);
    const channels = this.sql('SELECT DISTINCT channelId FROM receipt_totals WHERE total>0').all().map(r => String(r.channelId));
    return { ...totals, items, channels, ...(categories ? { categories } : {}) } as unknown as ReceiptPage;
  }
}
