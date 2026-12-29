import type { MetricsSnapshot, ReceiptItem } from '@sms-lab/shared';

export type Row = Omit<ReceiptItem, 'pendingStatus' | 'pendingDelivered'> & {
  category: string | null;
  cost: number;
  manual: number;
  latestTime: number | null;
};

const pct = (n: number, d: number) => d ? Number((100 * n / d).toFixed(2)) : 0;

function adjustError(s: MetricsSnapshot, row: Row, n: number) {
  if (row.delivered) return;
  const key = row.protocol + ':RPT_' + row.status;
  const count = (s.errorCodes[key] ?? 0) + n;
  if (count > 0) s.errorCodes[key] = count;
  else delete s.errorCodes[key];
}

// Apply only the difference. Manual decisions never count as another callback.
export function credit(s: MetricsSnapshot, row: Row, old?: Row) {
  const ch = s.channelMetrics.find(c => c.channelId === row.channelId);
  const cat = s.categoryMetrics?.find(c => c.category === row.category);
  const first = old ? 0 : 1;
  const hits = row.hits - (old?.hits ?? 0);
  const conflicts = row.conflicts - (old?.conflicts ?? 0);
  const corrections = row.corrections - (old?.corrections ?? 0);
  const dup = hits - first - conflicts;
  const delivered = Number(row.delivered) - Number(old?.delivered ?? 0);
  const failed = first - delivered;
  s.totalReportsUnique ??= s.totalReportsReceived - (s.totalReportsDuplicate ?? 0) - (s.totalReportConflicts ?? 0);
  s.totalReportsReceived += hits;
  s.totalReportsUnique += first;
  s.totalReportsDuplicate = (s.totalReportsDuplicate ?? 0) + dup;
  s.totalReportConflicts = (s.totalReportConflicts ?? 0) + conflicts;
  s.totalReportCorrections = (s.totalReportCorrections ?? 0) + corrections;
  s.totalReportsDelivered += delivered;
  s.totalReportsFailed += failed;
  if (!s.lastReceiptAt || s.lastReceiptAt < row.lastAt) s.lastReceiptAt = row.lastAt;
  if (first) {
    s.lateReports = (s.lateReports ?? 0) + 1;
    s.pendingReports = Math.max(0, s.pendingReports - 1);
    s.totalBilledCost = (s.totalBilledCost ?? 0) + row.cost;
  }
  if (first || corrections) {
    if (old) adjustError(s, old, -1);
    adjustError(s, row, 1);
  }
  if (ch) {
    ch.reportsReceived += first;
    ch.reportsDelivered += delivered;
    ch.reportsFailed += failed;
  }
  if (cat) {
    cat.reportsUnique += first;
    cat.reportsDelivered += delivered;
    cat.reportsFailed += failed;
    cat.billedCost += first * row.cost;
    cat.reportsDuplicate += dup;
    cat.reportConflicts = (cat.reportConflicts ?? 0) + conflicts;
    cat.reportCorrections = (cat.reportCorrections ?? 0) + corrections;
  }
}

// The runtime latency samples and SLA are point-in-time observations.
export function refreshRates(s: MetricsSnapshot) {
  for (const cat of s.categoryMetrics ?? []) {
    if (cat.returnedSmsIds) {
      cat.deliveryRate = pct(cat.reportsDelivered, cat.returnedSmsIds);
      cat.reportRecoveryRate = Math.min(100, pct(cat.reportsUnique, cat.returnedSmsIds));
    }
    cat.duplicateRate = pct(cat.reportsDuplicate, cat.reportsUnique + cat.reportsDuplicate + (cat.reportConflicts ?? 0));
  }
  s.duplicateReportRate = pct(s.totalReportsDuplicate ?? 0, s.totalReportsReceived);
  s.reportRecoveryRate = Math.min(100, pct(s.totalReportsUnique ?? 0, s.totalReturnedSmsIds ?? s.totalPduSuccess));
  s.reportDeliveryRate = pct(s.totalReportsDelivered, s.totalReportsUnique ?? 0);
  for (const c of s.acceptanceChecks ?? []) {
    if (c.key === 'reportRecoveryRate') {
      c.actual = s.reportRecoveryRate + '%';
      c.passed = s.reportRecoveryRate >= 99;
    } else if (c.key === 'duplicateReportRate') {
      c.actual = s.duplicateReportRate + '%';
      c.passed = s.duplicateReportRate <= 1;
    } else if (c.key.startsWith('cat_')) {
      const cat = s.categoryMetrics?.find(x => 'cat_' + x.category === c.key);
      if (!cat) continue;
      c.actual = c.actual.replace(/状态 [\d.]+%/, '状态 ' + cat.deliveryRate + '%');
      c.passed = cat.category === 'batch' ? cat.deliveryRate >= 85 && cat.within30sRate >= 90
        : cat.deliveryRate >= 95 && cat.within10sRate >= 85;
    }
  }
}

type Group = Pick<Row, 'channelId' | 'protocol' | 'category' | 'delivered' | 'cost' | 'conflicts' | 'corrections' | 'hits'>
  & { failure: string | null; n: number };

const groupKey = (t: Group) => JSON.stringify([t.channelId,t.protocol,t.category,t.delivered,t.failure]);

// Keep one small set of counters per channel/category/outcome, not a second
// per-message ledger. This avoids rescanning a long run on every dashboard tick.
export class ReceiptRollup {
  private groups = new Map<string, Group>();
  private lastAt = '';
  constructor(readonly runId: string, rows: Array<Group & { lastAt: string }>) {
    for (const g of rows) {
      this.groups.set(groupKey(g),g);
      if (g.lastAt > this.lastAt) this.lastAt = g.lastAt;
    }
  }

  update(row: Row, old?: Row) {
    if (old) this.add(old,-1);
    this.add(row,1);
    if (row.lastAt > this.lastAt) this.lastAt = row.lastAt;
  }

  private add(row: Row, sign: number) {
    const group: Group = { channelId:row.channelId, protocol:row.protocol, category:row.category,
      delivered:row.delivered, failure:row.delivered ? null : row.status,
      n:0, hits:0, cost:0, corrections:0, conflicts:0 };
    const key = groupKey(group);
    const g = this.groups.get(key) ?? group;
    g.n += sign;
    g.cost += sign * row.cost;
    g.hits += sign * row.hits;
    g.corrections += sign * row.corrections;
    g.conflicts += sign * row.conflicts;
    if (g.n) this.groups.set(key,g);
    else this.groups.delete(key);
  }

  project(s: MetricsSnapshot) {
    s.lastReceiptAt = this.lastAt;
    for (const c of s.channelMetrics) c.reportsReceived = c.reportsDelivered = c.reportsFailed = 0;
    for (const c of s.categoryMetrics ?? []) {
      c.reportsUnique = c.reportsDelivered = c.reportsFailed = c.reportsDuplicate = 0;
      c.reportCorrections = c.reportConflicts = c.billedCost = 0;
    }
    for (const key of Object.keys(s.errorCodes)) if (key.includes(':RPT_')) delete s.errorCodes[key];
    s.totalReportsUnique = s.totalReportsReceived = s.totalReportsDelivered = s.totalReportsFailed = 0;
    s.totalBilledCost = s.totalReportConflicts = s.totalReportCorrections = s.totalReportsDuplicate = 0;
    for (const t of this.groups.values()) {
      const n = t.n, hits = t.hits, cost = t.cost;
      const conflicts = t.conflicts, corrections = t.corrections;
      const duplicates = hits - n - conflicts;
      const delivered = t.delivered ? n : 0;
      s.totalReportsUnique += n;
      s.totalReportsReceived += hits;
      s.totalBilledCost += cost;
      s.totalReportsDelivered += delivered;
      s.totalReportsFailed += n - delivered;
      s.totalReportsDuplicate += duplicates;
      s.totalReportConflicts += conflicts;
      s.totalReportCorrections += corrections;
      if (!delivered) {
        const key = t.protocol + ':RPT_' + t.failure;
        s.errorCodes[key] = (s.errorCodes[key] ?? 0) + n;
      }
      const ch = s.channelMetrics.find(c => c.channelId === t.channelId);
      if (ch) {
        ch.reportsReceived += n;
        ch.reportsDelivered += delivered;
        ch.reportsFailed += n - delivered;
      }
      const cat = s.categoryMetrics?.find(c => c.category === t.category);
      if (cat) {
        cat.reportsUnique += n;
        cat.reportsDelivered += delivered;
        cat.reportsFailed += n - delivered;
        cat.billedCost += cost;
        cat.reportsDuplicate += duplicates;
        cat.reportConflicts = (cat.reportConflicts ?? 0) + conflicts;
        cat.reportCorrections = (cat.reportCorrections ?? 0) + corrections;
      }
    }
    s.pendingReports = Math.max(0, (s.totalReturnedSmsIds ?? s.totalPduSuccess) - s.totalReportsUnique);
    refreshRates(s);
  }
}
