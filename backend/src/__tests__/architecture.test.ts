import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'node:http';
import type { TestRunRecord, MetricsSnapshot, MockGatewayConfig } from '@sms-lab/shared';
import { SmsLabDatabase } from '../db/database.js';
import { StoragePipeline, SqliteAdapter } from '../db/storage.js';
import { rawAggregate } from '../db/receipt-index.js';
import type { ReceiptEvent } from '../engine/receipt-events.js';
import { PushJournal } from '../protocols/http-sms/journal.js';
import { SmsOutbox } from '../protocols/http-sms/outbox.js';
import { createSmsLabApp } from '../index.js';

const host = '127.0.0.1',
  phone = '13800000001',
  protocol = 'http_plain',
  channelId = 'lab';
const page = { limit: 30, offset: 0 };
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'sms-arch-'));
  return {
    file: join(dir, 'bench.db'),
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }),
  };
}
const start = '2026-01-01T00:00:00.000Z',
  end = '2026-01-01T01:01:00.000Z';
const mockRun = () =>
  ({
    id: 'r',
    name: 'test',
    config: { enableReportTracking: true },
    startedAt: start,
    status: 'running',
  }) as TestRunRecord;
function event(msgId: string, stat = 'DELIVRD'): ReceiptEvent {
  return {
    type: 'receipt',
    at: end,
    report: {
      channelId,
      protocol,
      msgId,
      destPhone: phone,
      srcId: '',
      stat,
      isDelivered: stat === 'DELIVRD',
      errCode: 0,
    },
  };
}
function target(id: string): ReceiptEvent {
  return { type: 'targets', channelId, protocol, targets: [{ id, phone }] };
}
async function until(cond: () => boolean | Promise<boolean>, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!(await cond())) {
    assert.ok(Date.now() < end, 'wait timed out');
    await wait(25);
  }
}
test('file workers batch concurrent events, maintain exact totals and cursor, reject overload and drain', async () => {
  const { file, remove } = tmp();
  const db = new SmsLabDatabase(file);
  const store = new StoragePipeline(new SqliteAdapter(db), 128, 64, 10);
  try {
    db.insertTestRun(mockRun());
    await assert.rejects(store.enqueue([{
      type:'targets',channelId,protocol,
      targets:Array.from({length:129},(_,i)=>({id:'bulk-'+i,phone})),
    }],'r'),/已满/);
    assert.equal(store.stats.queued,0);
    const pending = Array.from({ length: 64 }, (_, i) =>
      store.enqueue([target(String(i)), event(String(i))], 'r')
    );
    await assert.rejects(store.enqueue([event('overflow')]), /已满/);
    await Promise.all(pending);
    assert.equal(store.stats.batches, 2);
    assert.equal(store.stats.rejected, 130);
    await store.enqueue([event('1'), event('2', 'FAIL'), event('late'), target('late')], 'r');
    const data = await store.adapter.call('list', page);
    assert.deepEqual(
      [data.total, data.unmatched, data.duplicates, data.conflicts, data.corrections],
      [65, 0, 1, 1, 1]
    );
    // Exercise partial indexes with other filters, including empty queues.
    for (const state of ['pending', 'unmatched', 'conflict', 'duplicate'] as const) {
      const filtered = await store.adapter.call('list', { ...page, channelId, protocol, state });
      const expected = state === 'conflict' ? '2' : state === 'duplicate' ? '1' : undefined;
      assert.equal(filtered.total, expected ? 1 : 0, state);
      assert.equal(filtered.items[0]?.messageId, expected, state);
    }
    const last = data.items.at(-1)!;
    const next = await store.adapter.call('list', {
      ...page,
      beforeAt: last.lastAt,
      beforeId: last.receiptId,
    });
    assert.equal(next.items.length, 30);
    assert.equal(new Set([...data.items, ...next.items].map((x) => x.receiptId)).size, 60);
    const raw = new DatabaseSync(file);
    const totals = raw.prepare('SELECT ' + rawAggregate + ' FROM delivery_receipts WHERE hits>0').get()!;
    for (const [k, v] of Object.entries(totals)) assert.equal(data[k as keyof typeof data], v, k);
    raw.close();
    const committed = store.enqueue([event('persist')]);
    await store.close();
    await committed;
    assert.equal(db.receipts.list(page).total, 66);
  } finally {
    await store.close();
    db.close();
    remove();
  }
});

test('schema upgrade rebuilds counters; old JSON and compressed snapshots coexist; compaction preserves final points', () => {
  const { file, remove } = tmp();
  let db = new SmsLabDatabase(file);
  try {
    db.insertTestRun(mockRun());
    db.receipts.write([event('a'), event('a')]);
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER dr_total_delete; DROP TABLE receipt_totals');
    raw
      .prepare('INSERT INTO run_snapshots(run_id,elapsed_ms,snapshot_json) VALUES(?,?,?)')
      .run('r', 1000, '{"elapsedMs":1000}');
    raw.close();
    db = new SmsLabDatabase(file);
    for (const elapsedMs of [2000, 61000, 62000]) db.appendRunSnapshot('r', { elapsedMs } as MetricsSnapshot);
    assert.equal(db.receipts.list(page).duplicates, 1);
    assert.deepEqual(
      db.getTestRunDetail('r')?.snapshots.map((x) => x.elapsedMs),
      [1000, 2000, 61000, 62000]
    );
    assert.equal(db.compactHistory(1, 1).wave, 0);
    assert.equal(db.recoverInterruptedRuns(), 1);
    assert.equal(db.getTestRunDetail('r')?.run.summary?.elapsedMs, 62000);
    assert.equal(db.compactHistory(1, 1, Date.now() + 2 * 86400000).wave, 2);
    assert.deepEqual(
      db.getTestRunDetail('r')?.snapshots.map((x) => x.elapsedMs),
      [2000, 62000]
    );
    assert.equal(db.receipts.list(page).duplicates, 1);
  } finally {
    db.close();
    remove();
  }
});

test('interleaved owners and late corrections share one transaction without sharing counts or billing', async () => {
  const db = new SmsLabDatabase(':memory:');
  try {
    const store = db.storage;
    for (const id of ['A', 'B']) db.insertTestRun({ ...mockRun(), id });
    await Promise.all([
      store.enqueue([target('1')], 'A'),
      store.enqueue([event('2')]),
      store.enqueue([target('2')], 'B'),
      store.enqueue([event('1', 'FAIL')]),
      store.enqueue([event('2')]),
    ]);
    assert.equal(store.stats.batches, 1);
    const summary = () =>
      ({
        elapsedMs: 500,
        status: 'completed',
        totalReturnedSmsIds: 1,
        errorCodes: {},
        channelMetrics: [{ channelId, protocol }],
        totalReportsReceived: 0,
      }) as unknown as MetricsSnapshot;
    for (const id of ['A', 'B'])
      await store.finish({ ...mockRun(), id, status: 'completed', finishedAt: end, summary: summary() });
    await store.enqueue([event('1'), event('1'), event('2')]);
    const a = db.getTestRunDetail('A')!.run.summary!;
    const b = db.getTestRunDetail('B')!.run.summary!;
    assert.deepEqual(
      [a.totalReportsDelivered, a.totalReportsFailed, a.totalReportCorrections, a.totalBilledCost],
      [1, 0, 1, 1]
    );
    assert.deepEqual([b.totalReportsDuplicate, b.totalBilledCost], [2, 1]);
    assert.equal(db.receipts.list({ ...page, runId: 'A' }).corrections, 1);
    assert.equal(db.receipts.list({ ...page, runId: 'B' }).duplicates, 2);
    assert.equal(db.compactHistory(0, 1, Date.parse(end) + 3 * 86400000).trace, 3);
    await store.enqueue([event('2')]);
    assert.equal(db.getTestRunDetail('B')!.run.summary!.totalBilledCost, 1);
    await store.adapter.call('deleteTestRun', 'A');
    assert.deepEqual([db.receipts.list(page).total, db.receipts.list(page).corrections], [1, 0]);
  } finally {
    await db.drainStorage();
    db.close();
  }
});

test('durable outbox recovers on restart, pauses by type, retries and refuses changed targets', async () => {
  const { file, remove } = tmp();
  const db = new SmsLabDatabase(file);
  const outbox = new SmsOutbox(() => {});
  let hits = 0;
  const srv = createServer((_req, res) => {
    res.end(++hits === 1 ? '1' : '0');
  });
  await new Promise<void>((r) => srv.listen(0, host, r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = 'http://' + host + ':' + addr.port + '/plain/callback';
  const cfg = {
    id: 'test',
    protocol,
    httpReliablePush: true,
    httpMoCallbackUrl: url,
    httpReportCallbackUrl: url,
  } as MockGatewayConfig;
  const create = () =>
    new PushJournal(
      file,
      () => cfg,
      outbox,
      () => {}
    );
  let journal = create();
  const job = { account: 'a', row: { op: 'dr' as const, id: '001', phone, stat: 'DELIVRD' }, delay: 80 };
  try {
    db.controlPush('dr', true, 1);
    db.controlPush('dr', false, 17, 'test');
    journal.save([job]);
    journal.close();
    journal = create();
    await wait(150);
    assert.equal(hits, 0);
    db.controlPush('dr', true, 12, 'test');
    db.controlPush('dr', false, 5);
    await wait(160);
    assert.equal(hits, 0);
    const local = db.pushOverview('test');
    assert.equal(local.jobs?.length, 1);
    assert.equal(local.jobs?.[0].account, '***');
    assert.equal(local.overrides[0].tps, 12);
    assert.ok(!JSON.stringify(local).includes(phone));
    db.controlPush('dr', false, 0, 'test', true);
    assert.equal(db.pushOverview('test').overrides.length, 0);
    await until(() => db.pushOverview().counts.some((c) => c.sent === 1));
    assert.equal(hits, 2);
    assert.equal(db.pushOverview().groups.length, 0);
    const history = db.pushOverview('test').history!;
    assert.equal(history.length, 2);
    assert.match(String(history[0].result), /ok.*HTTP 200/);
    assert.equal(db.pushOverview('other').history?.length, 0);
    journal.save([{ ...job, row: { op: 'mo', id: 'm', phone, cont: 'test' } }]);
    cfg.httpMoCallbackUrl = url + '/new';
    await until(() => db.pushOverview().failed.length === 1);
    assert.equal(hits, 2);
    const list = db.pushOverview().failed;
    assert.ok(!JSON.stringify(list).includes(phone));
    cfg.httpMoCallbackUrl = url;
    assert.equal(db.retryPush([Number(list[0].id)]), 1);
    assert.equal(db.retryPush([Number(list[0].id)]), 0);
    await until(() => db.pushOverview().groups.length === 0);
    assert.equal(hits, 3);
  } finally {
    journal.close();
    outbox.clear();
    srv.close();
    db.close();
    remove();
  }
});

test('file-backed HTTP callback commits before ACK, failed commits do not ACK, one listener serves two send workers', async () => {
  const { file, remove } = tmp();
  const app = await createSmsLabApp({
    port: 0,
    dbPath: file,
    mockHost: host,
    basePortOffset: 32100,
    stubWorkers: true,
  });
  const root = 'http://' + host + ':' + app.port + '/api';
  const post = (path: string, body: unknown) =>
    fetch(root + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const callback = 'http://' + host + ':43171/plain/callback';
  try {
    const stub = await post('/stub/instances', {
      id: 'test-push',
      protocol,
      name: 'test',
      host,
      port: 43170,
      enabled: true,
      submitDelayMs: 0,
      reportDelayMs: 30,
      httpReliablePush: true,
      httpReportCallbackUrl: callback,
    });
    assert.equal(stub.status, 201, await stub.text());
    const created = await post('/channels', {
      id: channelId,
      name: 'file-worker',
      protocol,
      host,
      port: 43170,
      account: 'test',
      password: 'test',
      httpCallbackHost: host,
      httpCallbackPort: 43171,
      connections: 2,
    });
    assert.equal(created.status, 201);
    await app.channelPool.connectChannel(app.db.getChannel(channelId)!);
    const send = () => fetch(callback + '?MsgId=000081&Mobile=' + phone + '&Stat=DELIVRD');
    assert.equal(await (await send()).text(), '0');
    assert.equal(app.db.receipts.list(page).total, 1);
    const raw = new DatabaseSync(file);
    raw.exec(
      "CREATE TRIGGER block_ledger BEFORE UPDATE ON delivery_receipts BEGIN SELECT RAISE(ABORT,'blocked'); END"
    );
    const failed = await send();
    assert.equal(failed.status, 503);
    assert.equal(await failed.text(), '1');
    raw.exec('DROP TRIGGER block_ledger');
    raw.close();
    assert.equal(app.db.receipts.list(page).duplicates, 0);
    const mo=await fetch(callback+'?MsgId=000082&Mobile='+phone+'&MsgCont=MO');
    assert.equal(await mo.text(),'0');
    const committed=new DatabaseSync(file,{readOnly:true});
    try {
      assert.equal(committed.prepare('SELECT count(*) n FROM stub_mo_records WHERE msg_id=?').get('000082')!.n,1);
    } finally {committed.close();}
    const cfg = {
      channelIds: [channelId],
      loadMode: 'fixed_count',
      targetQps: 40,
      totalMessages: 16,
      connectionsPerChannel: 2,
      loadWorkers: 2,
      drainTimeoutSec: 3,
      enableReportTracking: true,
      scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
    };
    assert.equal((await post('/load-tests/start', { ...cfg, executionMode: 'performance' })).status, 400);
    const started = await post('/load-tests/start', {
      ...cfg,
      executionMode: 'verification',
      enableReportTracking: false,
    });
    assert.equal(started.status, 201);
    const run = await started.json();
    assert.equal(run.config.enableReportTracking, true);
    await until(() => !app.loadRunner.isRunning(), 15000);
    const summary = app.db.getTestRunDetail(run.id)!.run.summary!;
    assert.equal(summary.totalPduSuccess, 16);
    assert.equal(summary.totalReportsUnique, 16);
    assert.equal(summary.totalBilledCost, 16);
    assert.equal(app.db.receipts.list({ ...page, runId: run.id }).total, 16);
    const status = await (await fetch(root + '/system/performance')).json();
    assert.equal(status.lanes.length, 2);
    assert.ok(status.storage.written >= 33);
    assert.equal(status.storage.failed, 1);
    const fast = await post('/load-tests/start', {
      ...cfg,
      loadWorkers: 1,
      executionMode: 'performance',
      acceptReducedRetention: true,
    });
    assert.equal(fast.status, 201);
    const perf = await fast.json();
    assert.equal(perf.config.packetCaptureMode, 'off');
    await until(() => !app.loadRunner.isRunning());
    assert.equal(app.db.getTestRunDetail(perf.id)?.run.summary?.totalPduSuccess, 16);
    assert.equal(app.db.receipts.list({ ...page, runId: perf.id }).total, 0);
    assert.throws(
      () => app.db.receipts.importTargets(perf.id, channelId, [{ id: 'fake', phone }]),
      /性能模式/
    );
    assert.equal((await post('/system/push/retry', { ids: [] })).status, 400);
    assert.equal((await post('/system/push/control', { op: 'dr', paused: false, tps: -1 })).status, 400);
  } finally {
    await app.shutdown();
    remove();
  }
});
