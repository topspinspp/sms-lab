import type { ReceiptChange, ReceiptPolicy, ProtocolType } from '@sms-lab/shared';
import type { Row } from './receipt-stats.js';

// Plain/Techown use Beijing time without a zone. Reject calendar rollovers and
// short/ambiguous protocol timestamps instead of comparing arbitrary strings.
export function reportTime(raw: string, protocol: ProtocolType): number | null {
  let value = raw.trim();
  if (/^(cmpp2|cmpp3|smgp3|smpp34)$/.test(protocol) && /^\d{10}(\d\d)?$/.test(value)) {
    value = '20' + value.padEnd(12, '0');
  }
  value = value.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d{0,3})$/,
    (_, y, m, d, h, min, s, fraction) => y + '-' + m + '-' + d + 'T' + h + ':' + min + ':' + s +
      (fraction ? '.' + fraction : ''));
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(\.\d{1,3})?(Z|[+-]\d\d:\d\d)?$/.exec(value);
  if (!m) return null;
  const iso = m[1] + 'T' + m[2];
  const calendar = new Date(iso + 'Z');
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0,19) !== iso) return null;
  const t = Date.parse(iso + (m[3] ?? '') + (m[4] ?? '+08:00'));
  return Number.isFinite(t) ? t : null;
}

export type Settings = { receiptPolicy: ReceiptPolicy; receiptTimeOrder: boolean };
export type Incoming = Pick<ReceiptChange, 'status' | 'delivered' | 'doneTime' | 'at'>;
export function decide(old: Row, next: Incoming, pending: ReceiptChange | undefined, settings: Settings) {
  const time = reportTime(next.doneTime,old.protocol);
  const previous = old.latestTime ?? reportTime(old.doneTime,old.protocol);
  const pendingTime = pending && reportTime(pending.doneTime,old.protocol);
  const same = (a: Incoming | Row) => a.status === next.status && a.delivered === next.delivered;
  const action = (): ReceiptChange['action'] => {
    if (same(old) || (pending && settings.receiptPolicy === 'manual' && same(pending))) return 'duplicate';
    if (settings.receiptTimeOrder && time != null && (
      (previous != null && time < previous) ||
      (pendingTime != null && time < pendingTime)
    )) return 'older';
    switch (settings.receiptPolicy) {
      case 'first': return 'kept';
      case 'success': return old.delivered ? 'kept' : 'applied';
      case 'manual': return 'pending';
      default: return 'applied';
    }
  };
  const result = action();
  const accepted = result === 'applied';
  const duplicate = result === 'duplicate';
  // A fresher retry of the same candidate keeps one pending decision and
  // advances its ordering timestamp. Invalidate an already open confirmation.
  const refreshPending = duplicate && pending && same(pending) && time != null &&
    (pendingTime == null || time > pendingTime);
  const supersede = pending && (accepted || refreshPending || result === 'pending' ||
    (duplicate && same(old) && settings.receiptTimeOrder && time != null && pendingTime != null && time > pendingTime));
  const row = { ...old };
  row.hits++;
  row.lastAt = next.at > row.lastAt ? next.at : row.lastAt;
  if (!duplicate) row.conflicts++;
  if (supersede) row.pendingId = null;
  if (accepted || (duplicate && same(old) && time != null && (previous == null || time > previous))) {
    row.latestTime = time ?? previous;
    row.doneTime = next.doneTime;
  }
  if (accepted) {
    row.status = next.status;
    row.delivered = next.delivered;
    row.corrections++;
  }
  return { row, action: refreshPending ? 'pending' as const : result, supersede };
}
