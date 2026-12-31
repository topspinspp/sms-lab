import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestRunRecord } from '@sms-lab/shared';
import { SmsLabDatabase } from '../db/database.js';
import type { ISmsClient, DeliveryReportEvent } from '../protocols/common.js';
import { observeReceipts, type ReceiptEvent } from '../engine/receipt-events.js';

const id = '00000000001234567890';
const phone = '13800000001';
const second = '13800000002';
const run = (name: string) => ({
  id: name, name, status: 'completed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z',
  config: { channelIds: ['a'], enableReportTracking: true },
  summary: {
    totalReportsUnique: 0, totalReportsReceived: 0, totalReportsDelivered: 0, totalReportsFailed: 0,
    totalReturnedSmsIds: 2, pendingReports: 2, errorCodes: {},
    channelMetrics: [{ protocol: 'http_techown', channelId: 'a', reportsReceived: 0, reportsDelivered: 0, reportsFailed: 0 }],
    categoryMetrics: [{ category:'otp', returnedSmsIds:2, reportsUnique:0, reportsDelivered:0, reportsFailed:0,
      reportsDuplicate:0, billedCost:0, within10sRate:0 }],
    acceptanceChecks: [{ key: 'reportRecoveryRate', passed:false }],
  },
} as unknown as TestRunRecord);
const callback = (destPhone = phone, channelId = 'a'): ReceiptEvent => ({
  type:'receipt', at:'2026-01-01T01:00:00.000Z', report: {
    channelId, protocol:'http_techown', msgId:id, destPhone, srcId:'', stat:'DELIVRD', isDelivered:true, errCode:0,
  },
});
const targets: ReceiptEvent = {
  type:'targets', channelId:'a', protocol:'http_techown', category:'otp', targets:[{id,phone},{id,phone:second}],
};
const page = { limit: 30, offset: 0 };

test('retries on another socket count once across the same channel, but stay independent by phone', () => {
  const seen = new Set<string>();
  const live: boolean[] = [];
  const received: ReceiptEvent[] = [];
  const clients = [1,2].map(() => {
    const client: Pick<ISmsClient, 'protocol' | 'channelId' | 'onReport'> = {
      channelId:'cmpp', protocol:'cmpp2', onReport: r => { live.push(!!r.isDuplicate); },
    };
    observeReceipts(client, event => received.push(event), seen);
    return client;
  });
  const r: DeliveryReportEvent = {
    channelId:'cmpp',protocol:'cmpp2',msgId:id,srcId:'',destPhone:phone,stat:'DELIVRD',errCode:0,isDelivered:true,
  };
  clients[0].onReport?.({...r});
  clients[1].onReport?.({...r,destPhone:'86'+phone});
  clients[1].onReport?.({...r,destPhone:second});
  assert.deepEqual(live,[false,true,false]);
  assert.equal(received.length,3);
});

test('receipt ledger survives restart, isolates channels and recipients and never counts a retry as a delivery', () => {
  const dir = mkdtempSync(join(tmpdir(),'sms-receipts-'));
  const file = join(dir, 'test.sqlite');
  let db = new SmsLabDatabase(file);
  try {
    db.insertTestRun(run('r'));
    db.receipts.write([targets], 'r');
    db.close();
    db = new SmsLabDatabase(file);
    db.receipts.write([callback(phone,'b'),callback(),callback('+86' + phone),callback(second)]);
    const result = db.receipts.list({ ...page, runId:'r' });
    assert.deepEqual([result.total,result.duplicates,result.late],[2,1,2]);
    assert.ok(result.items.every(r => r.messageId===id && r.phone.includes('****')));
    assert.equal(db.receipts.list({...page,state:'unmatched'}).total,1);
    db.close();
    db = new SmsLabDatabase(file);
    db.receipts.write([callback()]);
    const summary = db.getTestRunDetail('r')!.run.summary!;
    assert.deepEqual([summary.totalReportsUnique,summary.totalReportsDuplicate,summary.totalBilledCost,
      summary.categoryMetrics![0].reportsUnique,summary.categoryMetrics![0].reportsDuplicate],[2,2,2,2,2]);
    assert.equal(summary.acceptanceChecks![0].passed,true);
    assert.equal(db.deleteTestRun('r'),true);
    assert.equal(db.receipts.list(page).total,1);
  } finally { db.close(); rmSync(dir,{force:true,recursive:true}); }
});

test('legacy association is atomic, idempotent, exact and supports reports received before and after import', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    db.insertTestRun(run('old'));
    db.insertTestRun(run('other'));
    db.receipts.write([callback(),callback(),callback(phone,'b')]);
    const associate = (key: string, phones: string[]) =>
      db.receipts.importTargets(key,'a',phones.map(value => ({id,phone:value})));
    assert.throws(() => associate('old',[phone,second,'13800000003']), /超过/);
    assert.equal(db.receipts.list({...page,state:'unmatched'}).total,2);
    assert.deepEqual(associate('old',[phone,phone]), { registered:1,credited:1 });
    assert.deepEqual(associate('old',[phone]), { registered:0,credited:0 });
    assert.throws(() => associate('other',[second,phone]), /冲突/);
    assert.deepEqual(associate('old',[second]), { registered:1,credited:0 });
    db.receipts.write([callback(second),callback(second)]);
    const s = db.getTestRunDetail('old')!.run.summary!;
    assert.deepEqual([s.totalReportsReceived,s.totalReportsUnique,s.totalReportsDuplicate,s.pendingReports,s.lateReports],[4,2,2,0,2]);
    assert.equal(db.getTestRunDetail('other')!.run.summary!.totalReportsReceived,0);
    assert.equal(db.receipts.list({...page,channelId:'b',state:'unmatched'}).total,1);
  } finally { db.close(); }
});

test('callback racing submission binds once and does not retroactively attach older unmatched messages', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    const r = run('active');
    db.insertTestRun({ ...r,status:'running', finishedAt:undefined,summary:undefined });
    db.receipts.write([callback(),{ ...callback(second), at:'2025-12-31T23:59:00.000Z' } as ReceiptEvent]);
    db.receipts.write([targets],r.id);
    assert.equal(db.receipts.list({...page,runId:r.id}).total,1);
    assert.equal(db.receipts.list({...page,state:'unmatched'}).total,1);
    assert.equal(db.receipts.list({...page,state:'late'}).total,0);
  } finally { db.close(); }
});

function report(status: string, doneTime = '', cost = 1, channelId = 'a') {
  const event = callback(phone,channelId);
  if (event.type !== 'receipt') throw Error('invalid fixture');
  return { ...event, report: { ...event.report, stat: status, isDelivered: status === 'DELIVRD', doneTime, cost } };
}

function policy(db: SmsLabDatabase, receiptPolicy: 'latest'|'first'|'success'|'manual', channelId = 'a', receiptTimeOrder = true) {
  db.upsertChannel({ ...db.listChannels()[0], id:channelId, name:channelId, protocol:'http_techown',
    receiptPolicy, receiptTimeOrder, isBuiltinMock:false });
}

test('latest default fixes late failures, error codes, channel and category without rebilling or rewriting samples', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    const original = run('r');
    db.insertTestRun(original);
    db.appendRunSnapshot('r', {...original.summary!,elapsedMs:1000});
    const before = db.getTestRunDetail('r')!.snapshots;
    db.receipts.write([targets], 'r');
    db.receipts.write([report('A','20261229110500',3),report('B','20261229110501',8)]);
    const summary = () => db.getTestRunDetail('r')!.run.summary!;
    assert.deepEqual(summary().errorCodes,{'http_techown:RPT_B':1});
    db.receipts.write([report('DELIVRD','20261229110502',99),report('DELIVRD','20261229110503'),
      report('A','2026-12-29T03:05:02Z')]);
    const s = summary();
    assert.deepEqual([s.totalReportsReceived,s.totalReportsUnique,s.totalReportsDuplicate,s.totalReportConflicts,
      s.totalReportCorrections,s.totalReportsDelivered,s.totalReportsFailed,s.pendingReports,s.totalBilledCost,s.lateReports],
      [5,1,1,3,2,1,0,1,3,1]);
    assert.deepEqual(s.errorCodes,{});
    assert.deepEqual([s.reportDeliveryRate,s.reportRecoveryRate,s.duplicateReportRate],[100,50,20]);
    const c = s.categoryMetrics![0], ch = s.channelMetrics[0];
    assert.deepEqual([ch.reportsReceived,ch.reportsDelivered,ch.reportsFailed],[1,1,0]);
    assert.deepEqual([c.reportsUnique,c.reportsDelivered,c.reportsFailed,c.billedCost,c.deliveryRate,c.duplicateRate,
      c.reportCorrections,c.reportConflicts],[1,1,0,3,50,20,2,3]);
    const item = db.receipts.list({...page,state:'corrected'}).items[0];
    assert.equal(item.status,'DELIVRD');
    assert.deepEqual(db.receipts.history(item.receiptId,0,10)!.items.map(x => x.action),
      ['older','duplicate','applied','applied','initial']);
    db.receipts.write([report('B','2026-12-29 11:05:03')]);
    assert.equal(summary().totalReportsFailed,1);
    assert.equal(summary().totalBilledCost,3);
    assert.deepEqual(db.getTestRunDetail('r')!.snapshots,before);
  } finally { db.close(); }
});

test('first, success and latest are independent per channel, switch without reconnect, optionally order by arrival', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    policy(db,'first');
    policy(db,'success','b');
    policy(db,'latest','c',false);
    for (const key of ['a','b','c']) db.receipts.write([
      report('FAIL','20261229110502',1,key),report('DELIVRD','20261229110503',1,key),report('X','20261229110501',1,key)]);
    const item = (channelId: string) => db.receipts.list({...page,channelId}).items[0];
    assert.deepEqual(['a','b','c'].map(k=>item(k).status),['FAIL','DELIVRD','X']);
    db.receipts.write([report('FAIL','20261229110504',1,'b')]);
    assert.equal(item('b').status,'DELIVRD');
    assert.equal(item('b').corrections,1);
    policy(db,'latest');
    db.receipts.write([report('DELIVRD','20260230110500')]);
    assert.equal(item('a').status,'DELIVRD');
    assert.equal(item('a').corrections,1);
    assert.equal(db.receipts.list({...page,state:'duplicate'}).total,0);
  } finally { db.close(); }
});

test('manual review survives restart, handles stale decisions, rejection, duplicate candidates and prior unmatched reports', () => {
  const dir = mkdtempSync(join(tmpdir(),'receipt-review-'));
  const file = join(dir,'test.db');
  let db = new SmsLabDatabase(file);
  try {
    policy(db,'manual');
    db.insertTestRun(run('r'));
    db.receipts.write([report('FAIL','20261229101010',4),report('B','20261229101011')]);
    const item = () => db.receipts.list(page).items[0];
    const first = item();
    assert.equal(first.pendingStatus,'B');
    db.receipts.write([report('DELIVRD','20261229101012'),report('DELIVRD','20261229101012'),
      report('STALE','20261229101011')]);
    assert.throws(()=>db.receipts.resolve(first.receiptId,first.pendingId!,true),/刷新/);
    assert.equal(db.receipts.list({...page,state:'pending'}).pending,1);
    db.close();
    db = new SmsLabDatabase(file);
    assert.equal(db.getChannel('a')!.receiptPolicy,'manual');
    const row = item();
    db.receipts.importTargets('r','a',[{ id,phone }]);
    assert.equal(db.getTestRunDetail('r')!.run.summary!.totalReportsFailed,1);
    db.receipts.resolve(row.receiptId,row.pendingId!,true);
    assert.throws(()=>db.receipts.resolve(row.receiptId,row.pendingId!,true));
    assert.equal(item().pendingId,null);
    const s = db.getTestRunDetail('r')!.run.summary!;
    assert.deepEqual([s.totalReportsReceived,s.totalReportsUnique,s.totalReportConflicts,s.totalReportsDuplicate,
      s.totalReportCorrections,s.totalBilledCost,s.totalReportsDelivered,s.totalReportsFailed],[5,1,3,1,1,4,1,0]);
    db.receipts.write([report('REJECTME')]);
    db.receipts.resolve(row.receiptId,item().pendingId!,false);
    assert.equal(item().status,'DELIVRD');
    const history = db.receipts.history(row.receiptId,0,20)!;
    assert.equal(history.total,6);
    assert.deepEqual(history.items.map(e=>e.action),['rejected','older','duplicate','approved','superseded','initial']);
    assert.ok(history.items[0].decidedAt);
    assert.equal(db.receipts.history(row.receiptId,2,1)!.items[0].action,'duplicate');
    assert.ok(!JSON.stringify(history).includes(phone));
    db.deleteTestRun('r');
    assert.equal(db.receipts.history(row.receiptId,0,10),undefined);
    db.receipts.write([report('FIRST'),report('B')]);
    assert.equal(db.receipts.history(item().receiptId,0,10)!.total,2);
  } finally { db.close();rmSync(dir,{force:true,recursive:true}); }
});

test('running and final snapshots use reconciled ledger even for changes on another worker, then accept late revisions', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    const r = run('live');
    db.insertTestRun({ ...r, status:'running',summary:undefined,finishedAt:undefined });
    db.receipts.write([report('FAILED','',3),targets],r.id);
    db.receipts.write([report('DELIVRD'),callback(second),callback(second)]);
    const s = {...r.summary!,runId:r.id,errorCodes:{'http_techown:RPT_FAILED':1,other:3}};
    db.receipts.reconcile(s);
    db.receipts.reconcile(s);
    assert.deepEqual([s.totalReportsReceived,s.totalReportsUnique,s.totalReportsDuplicate,s.totalReportCorrections,
      s.totalReportsDelivered,s.pendingReports,s.totalBilledCost],[4,2,1,1,2,0,4]);
    assert.deepEqual(s.errorCodes,{other:3});
    assert.equal(s.categoryMetrics![0].reportsDelivered,2);
    policy(db,'manual');
    db.receipts.write([report('FAILED')]);
    const pending = db.receipts.list({...page,state:'pending'}).items[0];
    db.receipts.resolve(pending.receiptId,pending.pendingId!,true);
    db.receipts.reconcile(s);
    assert.deepEqual([s.totalReportsReceived,s.totalReportCorrections,s.totalReportsFailed,s.totalBilledCost],[5,2,1,4]);
    policy(db,'latest');
    db.updateTestRun(r.id,'completed',s,r.finishedAt);
    db.receipts.write([report('CHANGED')]);
    const summary = db.getTestRunDetail(r.id)!.run.summary!;
    assert.deepEqual([summary.totalReportsReceived,summary.totalReportsDelivered,summary.totalReportsFailed,
      summary.totalBilledCost,summary.totalReportCorrections],[6,1,1,4,3]);
    assert.deepEqual(summary.errorCodes,{other:3,'http_techown:RPT_CHANGED':1});
  } finally { db.close(); }
});

test('millisecond ordering, equal-time fallback and newer manual candidate retries preserve the latest decision', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    const item = () => db.receipts.list(page).items[0];
    db.receipts.write([report('DELIVRD','20261229112233789'),report('OLD','20261229112233701')]);
    assert.equal(item().status,'DELIVRD');
    assert.equal(item().corrections,0);
    db.receipts.write([report('FAIL','2026-12-29T03:22:33.789Z')]);
    assert.equal(item().status,'FAIL');
    policy(db,'manual');
    db.receipts.write([report('DELIVRD','20261229112233810')]);
    const previous = item();
    db.receipts.write([report('DELIVRD','20261229112233850'),report('UNDELIV','20261229112233820')]);
    assert.throws(()=>db.receipts.resolve(previous.receiptId,previous.pendingId!,true));
    assert.equal(item().pendingStatus,'DELIVRD');
    db.receipts.resolve(item().receiptId,item().pendingId!,true);
    assert.equal(item().doneTime,'20261229112233850');
    assert.equal(db.receipts.list(page).duplicates,1);
  } finally {db.close();}
});

test('v1.6.0 migrations preserve first state and cost, separate prior conflicts, and do not invent historical events', () => {
  const dir = mkdtempSync(join(tmpdir(),'receipt-upgrade-'));
  const file = join(dir,'test.db');
  let db = new SmsLabDatabase(file);
  try {
    db.insertTestRun(run('old'));
    db.receipts.write([targets],'old');
    db.receipts.write([report('DELIVRD'),report('DELIVRD')]);
    db.close();
    const legacy = new DatabaseSync(file);
    legacy.exec(`DROP TRIGGER dr_total_delete;
      DROP TABLE receipt_totals;
      DROP INDEX dr_pending;
      DROP TRIGGER dr_remove_changes;
      DROP TABLE receipt_changes;
      ALTER TABLE delivery_receipts DROP COLUMN corrections;
      ALTER TABLE delivery_receipts DROP COLUMN latestTime;
      ALTER TABLE delivery_receipts DROP COLUMN pendingId;
      UPDATE delivery_receipts SET conflicts=1 WHERE hits=2`);
    legacy.close();
    for (let i=0;i<2;i++) {
      db = new SmsLabDatabase(file);
      const s = db.getTestRunDetail('old')!.run.summary!;
      assert.deepEqual([s.totalReportsDuplicate,s.totalReportConflicts,s.totalReportsDelivered,s.totalBilledCost],[0,1,1,1]);
      if (i===0) db.close();
    }
    db.receipts.write([report('FAIL')]);
    const row = db.receipts.list(page).items[0];
    assert.equal(row.status,'FAIL');
    assert.equal(row.hits,3);
    assert.equal(db.receipts.history(row.receiptId,0,10)!.total,2);
    assert.equal(db.getTestRunDetail('old')!.run.summary!.totalBilledCost,1);
  } finally { db.close();rmSync(dir,{force:true,recursive:true}); }
});

test('batch review is atomic on stale candidates and preserves historical billing', async () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    policy(db, 'manual');
    db.insertTestRun(run('history'));
    db.receipts.write([targets], 'history');
    for (const destPhone of [phone, second]) {
      const failed = report('FAILED', '20261229110500', 3);
      failed.report.destPhone = destPhone;
      const ok = report('DELIVRD', '20261229110501', 90);
      ok.report.destPhone = destPhone;
      db.receipts.write([failed, ok, ok]);
    }
    const queue = () => db.receipts.list({ ...page, state: 'pending', categories: true, runId: 'history' });
    assert.equal(queue().categories?.pending, 2);
    const batch = queue().items.map((r) => ({ id: r.receiptId, eventId: r.pendingId! }));
    const before = db.getTestRunDetail('history')!.run.summary!;
    assert.equal(before.totalReportsFailed, 2);
    assert.throws(() => db.receipts.resolveBatch([batch[0], { ...batch[1], eventId: 9999 }], true), /整批/);
    assert.equal(queue().items.length, 2);
    await db.storage.adapter.call('resolveBatch', batch, true);
    const after = db.getTestRunDetail('history')!.run.summary!;
    assert.equal(after.totalReportsDelivered, 2);
    assert.equal(after.totalReportsFailed, 0);
    assert.equal(after.totalBilledCost, before.totalBilledCost);
    assert.equal(queue().categories?.corrected, 2);
    assert.throws(() => db.receipts.resolveBatch(batch, true), /整批/);
  } finally {
    db.close();
  }
});

test('history filters page past 50 and treat legacy configs as standard', () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    for (let i = 0; i < 55; i++) db.insertTestRun(run('old-' + String(i).padStart(2, '0')));
    const recent = run('verify');
    recent.config.executionMode = 'verification';
    db.insertTestRun(recent);
    assert.equal(db.listTestRuns().length, 50);
    const query = {
      search: 'OLD-',
      channel: 'a',
      mode: 'standard',
      protocol: 'http_techown',
      since: '2026-01-01T00:00:00.000Z',
    };
    const list = db.listTestRuns(50, { ...query, offset: 50 });
    assert.equal(list.length, 5);
    assert.equal(list.at(-1)?.id, 'old-00');
    assert.equal(db.listTestRuns(50, { ...query, until: query.since }).length, 0);
    assert.equal(db.listTestRuns(50, { mode: 'verification' })[0].id, 'verify');
    assert.equal(db.listTestRuns(50, { search: '%' }).length, 0);
    assert.equal(db.listTestRuns(50, { protocol: 'http_plain' }).length, 0);
  } finally {
    db.close();
  }
});
