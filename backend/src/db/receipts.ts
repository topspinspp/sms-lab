import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { MetricsSnapshot, ReceiptPage, ReceiptItem, ProtocolType } from '@sms-lab/shared';
import { receiptPhone, type ReceiptEvent } from '../engine/receipt-events.js';

const pct = (n: number, d: number) => d ? Number((100 * n / d).toFixed(2)) : 0;
type Row = ReceiptItem & { category: string | null; cost: number; manual: number };

// Keep the original timed samples and SLA intact. Only the cumulative report is amended.
function credit(s: MetricsSnapshot, row: Row, first: boolean, count: number) {
  const cat = s.categoryMetrics?.find(c => c.category === row.category);
  const ch = s.channelMetrics?.find(c => c.channelId === row.channelId);
  const dup = count - Number(first);
  s.totalReportsUnique ??= s.totalReportsReceived - (s.totalReportsDuplicate ?? 0);
  s.totalReportsReceived += count;
  s.totalReportsDuplicate = (s.totalReportsDuplicate ?? 0) + dup;
  if (!s.lastReceiptAt || s.lastReceiptAt < row.lastAt) s.lastReceiptAt = row.lastAt;
  if (first) {
    s.lateReports = (s.lateReports ?? 0) + 1;
    s.totalReportsUnique++;
    s.pendingReports = Math.max(0, s.pendingReports - 1);
    s.totalBilledCost = (s.totalBilledCost ?? 0) + row.cost;
    if (row.delivered) s.totalReportsDelivered++;
    else {
      s.totalReportsFailed++;
      const key = row.protocol + ':RPT_' + row.status;
      s.errorCodes[key] = (s.errorCodes[key] ?? 0) + 1;
    }
    if (ch) {
      ch.reportsReceived++;
      if (row.delivered) ch.reportsDelivered++;
      else ch.reportsFailed++;
    }
    if (cat) {
      cat.reportsUnique++;
      cat.billedCost += row.cost;
      if (row.delivered) cat.reportsDelivered++;
      else cat.reportsFailed++;
    }
  }
  if (cat) {
    cat.reportsDuplicate += dup;
    cat.deliveryRate = pct(cat.reportsDelivered, cat.returnedSmsIds);
    cat.reportRecoveryRate = pct(cat.reportsUnique, cat.returnedSmsIds);
    cat.duplicateRate = pct(cat.reportsDuplicate, cat.reportsUnique + cat.reportsDuplicate);
  }
  s.duplicateReportRate = pct(s.totalReportsDuplicate, s.totalReportsReceived);
  s.reportRecoveryRate = Math.min(100, pct(s.totalReportsUnique, s.totalReturnedSmsIds ?? s.totalPduSuccess));
  s.reportDeliveryRate = pct(s.totalReportsDelivered, s.totalReportsUnique);
  for (const c of s.acceptanceChecks ?? []) {
    if (c.key === 'reportRecoveryRate') {
      c.actual = s.reportRecoveryRate + '%';
      c.passed = s.reportRecoveryRate >= 99;
    } else if (c.key === 'duplicateReportRate') {
      c.actual = s.duplicateReportRate + '%';
      c.passed = s.duplicateReportRate <= 1;
    } else if (cat && c.key === 'cat_' + cat.category) {
      c.actual = c.actual.replace(/状态 [\d.]+%/, '状态 ' + cat.deliveryRate + '%');
      c.passed = cat.category === 'batch' ? cat.deliveryRate >= 85 && cat.within30sRate >= 90
        : cat.deliveryRate >= 95 && cat.within10sRate >= 85;
    }
  }
}

export class ReceiptStore {
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_receipts (
        channelId TEXT NOT NULL, protocol TEXT NOT NULL, messageId TEXT NOT NULL, phone TEXT NOT NULL,
        runId TEXT, category TEXT, manual INTEGER NOT NULL DEFAULT 0,
        firstAt TEXT, lastAt TEXT, status TEXT, delivered INTEGER, doneTime TEXT, cost INTEGER,
        hits INTEGER NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0, conflicts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(channelId,protocol,messageId,phone)
      );
      CREATE INDEX IF NOT EXISTS dr_run ON delivery_receipts(runId);
      CREATE INDEX IF NOT EXISTS dr_recent ON delivery_receipts(lastAt DESC) WHERE hits>0;
      CREATE INDEX IF NOT EXISTS dr_message ON delivery_receipts(messageId) WHERE hits>0;
      CREATE TRIGGER IF NOT EXISTS dr_remove_run AFTER DELETE ON test_runs
      BEGIN DELETE FROM delivery_receipts WHERE runId=OLD.id; END;
    `);
  }

  private sql(sql: string) {
    let st = this.statements.get(sql);
    if (!st) this.statements.set(sql, st = this.db.prepare(sql));
    return st;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  write(events: ReceiptEvent[], runId?: string) {
    if (!events.length) return;
    this.transaction(() => {
      const summaries = new Map<string, MetricsSnapshot | null>();
      for (const event of events) {
        if (event.type === 'targets') {
          if (!runId) continue;
          for (const t of event.targets) {
            if (!t.id || !t.phone) continue;
            this.sql(`INSERT INTO delivery_receipts(channelId,protocol,messageId,phone,runId,category)
              VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET runId=excluded.runId, category=excluded.category
              WHERE runId IS NULL AND firstAt >= (SELECT started_at FROM test_runs WHERE id=excluded.runId)`)
              .run(event.channelId, event.protocol, t.id, receiptPhone(t.phone), runId, event.category ?? null);
          }
          continue;
        }
        const r = event.report;
        const id = r.smsId || r.msgId;
        if (!id || !r.channelId) continue;
        const row = this.sql(`INSERT INTO delivery_receipts
          (channelId,protocol,messageId,phone,firstAt,lastAt,status,delivered,doneTime,cost,hits)
          VALUES(?,?,?,?,?,?,?,?,?,?,1)
          ON CONFLICT DO UPDATE SET hits=hits+1, lastAt=max(coalesce(lastAt,''),excluded.lastAt),
            firstAt=coalesce(firstAt,excluded.firstAt), status=coalesce(status,excluded.status),
            delivered=coalesce(delivered,excluded.delivered), doneTime=coalesce(doneTime,excluded.doneTime),
            cost=coalesce(cost,excluded.cost),
            conflicts=conflicts+(hits>0 AND (status<>excluded.status OR delivered<>excluded.delivered))
          RETURNING *`).get(r.channelId, r.protocol, id, receiptPhone(r.destPhone || ''), event.at,
            event.at, r.stat, Number(r.isDelivered), r.doneTime ?? '', r.cost && r.cost > 0 ? r.cost : 1) as unknown as Row;
        if (!row.runId) continue;
        if (!summaries.has(row.runId)) {
          const record = this.sql("SELECT summary_json FROM test_runs WHERE id=? AND status IN ('completed','stopped','failed')")
            .get(row.runId);
          summaries.set(row.runId, record?.summary_json ? JSON.parse(String(record.summary_json)) : null);
        }
        const summary = summaries.get(row.runId);
        if (!summary) continue;
        if (row.hits === 1) this.markLate(row);
        credit(summary, row, row.hits === 1, 1);
      }
      for (const [id, s] of summaries) if (s) this.save(id, s);
    });
  }

  private save(id: string, summary: MetricsSnapshot) {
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
        if (old) { credit(s, old, true, old.hits); credited++; }
      }
      if (credited) this.save(runId, s);
      return { registered, credited };
    });
  }

  list(filters: { state?: string; channelId?: string; runId?: string; messageId?: string; phone?: string;
    protocol?: ProtocolType; status?: string; offset: number; limit: number }): ReceiptPage {
    const where = ['hits>0'];
    const args: string[] = [];
    for (const key of ['channelId','runId','messageId','phone','protocol','status'] as const) {
      const value = filters[key];
      if (value) { where.push(key + '=?'); args.push(key === 'phone' ? receiptPhone(value) : value); }
    }
    const states: Record<string,string> = { unmatched:'runId IS NULL', matched:'runId IS NOT NULL',
      late:'late=1', duplicate:'hits>1', failed:'delivered=0', conflict:'conflicts>0' };
    if (filters.state && Object.hasOwn(states, filters.state)) where.push(states[filters.state]);
    const from = ' FROM delivery_receipts WHERE ' + where.join(' AND ');
    const totals = this.db.prepare(`SELECT count(*) total,coalesce(sum(runId IS NULL),0) unmatched,
      coalesce(sum(hits-1),0) duplicates,coalesce(sum(late),0) late` + from).get(...args);
    const items = this.db.prepare(`SELECT rowid AS receiptId,channelId,protocol,messageId,
      CASE WHEN length(phone)>7 THEN substr(phone,1,3)||'****'||substr(phone,-4) ELSE '***' END phone,
      status,delivered,runId,late,hits,firstAt,lastAt,doneTime,conflicts` + from +
      ' ORDER BY lastAt DESC,rowid DESC LIMIT ? OFFSET ?').all(...args,filters.limit,filters.offset);
    const channels = this.sql('SELECT DISTINCT channelId FROM delivery_receipts WHERE hits>0').all().map(r => String(r.channelId));
    return { ...totals, items, channels } as unknown as ReceiptPage;
  }
}
