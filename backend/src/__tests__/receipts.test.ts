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
