import type { DatabaseSync } from 'node:sqlite';

// The key includes the run so moving an unmatched receipt into a legacy run
// changes both buckets in the same transaction as crediting that run.
const counts = {
  total: '1',
  unmatched: 'runId IS NULL',
  duplicates: 'hits-1-conflicts',
  conflicts: 'conflicts',
  corrections: 'corrections',
  pending: 'pendingId IS NOT NULL',
  late: 'late',
};
const columns = Object.keys(counts);
const values = (prefix: string) =>
  Object.values(counts).map(
    (expr) =>
      '(' + expr.replace(/\b(runId|hits|conflicts|corrections|pendingId|late)\b/g, prefix + '$1') + ')'
  );
const group = (p: string) => `${p}channelId,${p}protocol,ifnull(${p}runId,'')`;
const key = 'channelId,protocol,runId';
export const aggregate = columns.map((c) => 'coalesce(sum(' + c + '),0) ' + c).join(',');
export const rawAggregate = values('')
  .map((expr, i) => 'coalesce(sum(' + expr + '),0) ' + columns[i])
  .join(',');
const remove = `UPDATE receipt_totals SET ${columns.map((k, i) => k + '=' + k + '-' + values('OLD.')[i])}
  WHERE OLD.hits>0 AND (${key})=(${group('OLD.')});`;

// Group changes by owner and flush once per bucket inside the ledger transaction.
type CounterRow = {
  channelId: string;
  protocol: string;
  runId?: string | null;
  hits: number;
  conflicts: number;
  corrections: number;
  pendingId?: number | null;
  late?: number | null;
};
export class CounterChanges {
  private buckets = new Map<string, { key: string[]; delta: number[] }>();
  add(r: CounterRow, sign = 1) {
    const key = [r.channelId, r.protocol, r.runId ?? ''];
    const id = JSON.stringify(key);
    let bucket = this.buckets.get(id);
    if (!bucket) {
      bucket = { key, delta: Array(columns.length).fill(0) };
      this.buckets.set(id, bucket);
    }
    const d = bucket.delta;
    d[0] += sign;
    if (!r.runId) d[1] += sign;
    d[2] += sign * (r.hits - 1 - r.conflicts);
    d[3] += sign * r.conflicts;
    d[4] += sign * r.corrections;
    if (r.pendingId != null) d[5] += sign;
    if (r.late) d[6] += sign;
  }
  get size() {
    return this.buckets.size;
  }
  commit(stmt: import('node:sqlite').StatementSync) {
    for (const { key, delta } of this.buckets.values()) stmt.run(...key, ...delta);
  }
}
export const incrementSql = `INSERT INTO receipt_totals VALUES(?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(${key}) DO UPDATE SET ${columns.map((k) => k + '=' + k + '+excluded.' + k)}`;

export function installReceiptIndex(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='dr_total_delete'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS receipt_totals(channelId TEXT, protocol TEXT, runId TEXT,
      ${columns.map((k) => k + ' INTEGER NOT NULL')},PRIMARY KEY(${key})) WITHOUT ROWID;
      DELETE FROM receipt_totals;
      INSERT INTO receipt_totals SELECT ${group('')},${rawAggregate} FROM delivery_receipts
        WHERE hits>0 GROUP BY ${group('')};
      DROP INDEX IF EXISTS dr_recent;
      CREATE INDEX dr_recent ON delivery_receipts(lastAt) WHERE hits>0;
      CREATE INDEX IF NOT EXISTS dr_total_run ON receipt_totals(runId);
      CREATE INDEX IF NOT EXISTS dr_pending ON delivery_receipts(lastAt) WHERE hits>0 AND pendingId IS NOT NULL;
      CREATE INDEX IF NOT EXISTS dr_unmatched ON delivery_receipts(lastAt) WHERE hits>0 AND runId IS NULL;
      CREATE INDEX IF NOT EXISTS dr_conflict ON delivery_receipts(lastAt) WHERE hits>0 AND conflicts>0;
      CREATE INDEX IF NOT EXISTS dr_duplicate ON delivery_receipts(lastAt) WHERE hits>0 AND hits>1+conflicts;
      CREATE TRIGGER IF NOT EXISTS dr_total_delete AFTER DELETE ON delivery_receipts WHEN OLD.hits>0 BEGIN ${remove} END;
      COMMIT`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
