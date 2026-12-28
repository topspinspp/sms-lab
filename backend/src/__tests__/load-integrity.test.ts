import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { exportRunAsJson } from '../api/report-exporter.js';
import { MetricsCollector } from '../engine/metrics.js';
import { PendingReports } from '../engine/pending-reports.js';
import { HttpGwClient } from '../protocols/http-gw/client.js';
import { HttpV3Client } from '../protocols/http-v3/client.js';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';
import { dispatchTarget, isLocalMock, parseCsvDataPool, serializeCsvDataPool } from '@sms-lab/shared';
import type { ChannelConfig, LoadTestConfig, TestRunRecord } from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import { getRunLimits } from '../engine/rate-limiter.js';
import { allocateMessages } from '../engine/worker-budget.js';

describe('Load integrity with loopback gateways', () => {
  let app: Awaited<ReturnType<typeof createSmsLabApp>>;
  const authToken = randomUUID();
  const host = '127.0.0.1';
  const v3 = 'integrity-v3';
  const a = 'integrity-smpp-a';
  const b = 'integrity-smpp-b';
  const template = { templateId: '', weight: 1, customContent: 'test' };
  const defaults = {
    name: 'integrity', channelIds: [v3], loadMode: 'fixed_count', totalMessages: 2,
    connectionsPerChannel: 4, windowSize: 32, loadWorkers: 1, targetQps: 40,
    packetCaptureMode: 'off', scenarios: [template], enableReportTracking: false,
  };

  function api(path: string, body?: unknown, method = 'POST') {
    return fetch(`http://${host}:${app.port}/api/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(body),
    });
  }

  async function ok<T>(path: string, body: unknown, method?: string): Promise<T> {
    const response = await api(path, body, method);
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data as T;
  }

  async function start(overrides: Partial<LoadTestConfig>) {
    return ok<TestRunRecord>('load-tests/start', { ...defaults, ...overrides });
  }

  async function finish(run: TestRunRecord) {
    const deadline = Date.now() + 12_000;
    while (app.loadRunner.isRunning() && Date.now() < deadline) await delay(20);
    assert.equal(app.loadRunner.isRunning(), false, 'run timed out');
    const saved = app.db.getTestRunDetail(run.id)!.run;
    assert.ok(saved.summary);
    return saved.summary;
  }

  const status = (id: string) => app.mockManager.getStatuses().find((s) => s.id === id)!;

  before(async () => {
    app = await createSmsLabApp({
      port: 0, mockHost: host, dbPath: ':memory:', basePortOffset: 26260,
      sgipCallbackPort: 35062, stubWorkers: false, authToken,
    });
    for (const [id, protocol, port] of [
      [v3, 'http_v3', 35121], [a, 'smpp34', 35122], [b, 'smpp34', 35123],
    ] as const) {
      await ok('stub/instances', {
        id, name: id, protocol, host, port, submitDelayMs: 2, reportDelayMs: 30,
      });
      await ok('channels', {
        id, name: id, protocol, host, port, account: '100001', password: 'mock-secret',
        windowSize: 32, connections: 2,
      });
    }
  });
  afterEach(async () => {
    await app.loadRunner.stopRun();
    app.mockManager.clearInbox();
  });
  after(async () => app.shutdown());

  for (const loadWorkers of [1, 2]) {
    it(`binds all CSV phones to their own fields across wrapping batches (workers=${loadWorkers})`, async () => {
      const csvDataPool = ['11', '22', '33', '44'].map((code) => ({ code, mobile: '139000000' + code }));
      const summary = await finish(await start({
        loadWorkers, phoneMode: 'csv', csvDataPool, batchPhonesPerSubmit: 3,
        scenarios: [{ ...template, customContent: 'code {code} {phone}' }],
      }));
      assert.equal(summary.totalPduSuccess, 2, 'preserve V3 batching');
      const expected = [...csvDataPool, ...csvDataPool.slice(0, 2)];
      assert.deepEqual(
        app.mockManager.getInbox('http_v3').map((x) => x.phone + ':' + x.text).sort(),
        expected.map((r) => r.mobile + ':code ' + r.code + ' ' + r.mobile).sort()
      );
    });
  }

  it('preserves CSV recipient columns on import and reload, rejecting ambiguous rows', () => {
    const data = 'name,phone,code\r\n"Wang, ""Li""",13900000011,"line 1\nline 2"';
    const parsed = parseCsvDataPool(data);
    assert.deepEqual(parsed.rows, [{ name: 'Wang, "Li"', phone: '13900000011', code: 'line 1\nline 2' }]);
    assert.deepEqual(parseCsvDataPool(serializeCsvDataPool(parsed.rows)), parsed);
    for (const text of [
      'phone,phone\n13900000011,13900000022', 'phone,mobile\n13900000011,13900000022',
      'phone,,code\n13900000011,,1234', 'phone,code\n13900000011,12,34',
      'phone,code\n13900000011,"1234',
    ]) {
      assert.ok(parseCsvDataPool(text).error, text);
    }
  });

  it('rejects deleted templates, even in mixed plans, without sending a fallback SMS', async () => {
    const before = status(v3).totalReceived;
    const removed = { templateId: 'removed-template', weight: 1 };
    for (const scenarios of [[removed], [template, removed], [{ ...template, customContent: '  ' }]]) {
      const res = await api('load-tests/start', { ...defaults, scenarios });
      assert.equal(res.status, 400);
      assert.match(await res.text(), /模板/);
    }
    assert.equal(status(v3).totalReceived, before);
  });

  it('matches only enabled built-ins with a running loopback listener on the reviewed protocol and port', async () => {
    const channel = (await ok<ChannelConfig[]>('channels', undefined, 'GET')).find(c => c.id === v3)!;
    const local = { ...channel, isBuiltinMock: true };
    const mocks = app.mockManager.getStatuses().filter(m => m.port === local.port);
    assert.equal(isLocalMock(local, mocks), true);
    assert.equal(isLocalMock(channel, mocks), false);
    for (const changed of [
      { ...local, host: 'redirected.invalid' }, { ...local, port: local.port + 1 },
      { ...local, enabled: false }, { ...local, protocol: 'cmpp2' as const },
    ]) assert.equal(isLocalMock(changed, mocks), false);
    assert.equal(isLocalMock(local, mocks.map(m => ({ ...m, running: false }))), false);
    assert.equal(isLocalMock(local, mocks.map(m => ({ ...m, host: '192.0.2.5' }))), false);
    const reviewed = dispatchTarget(channel, mocks);
    assert.equal('password' in reviewed, false);
    for (const conflict of [{ local: true }, { updatedAt: 'previous-revision' }]) {
      const res = await api('load-tests/start', { ...defaults, expectedTargets: [{ ...reviewed, ...conflict }] });
      assert.equal(res.status, 400);
      assert.match(await res.text(), /目标通道/);
    }
  });

  it('rejects a stale endpoint before dispatching a reviewed target', async () => {
    const before = status(v3).totalReceived;
    const expectedTargets = [{ id: v3, host: 'redirected.invalid', port: 1, protocol: 'http_v3', local: true }];
    for (const path of ['send-single', 'conformance/run', 'load-tests/start']) {
      const body = path === 'load-tests/start' ? defaults : { channelId: v3, phone: '13900000001', content: 'review' };
      const res = await api(path, { ...body, expectedTargets });
      assert.equal(res.status, 400);
      assert.match(await res.text(), /目标通道/);
    }
    assert.equal(status(v3).totalReceived, before);
  });

  it('rejects invalid recipients, prefixes and malformed alert settings before delivery', async () => {
    const before = status(v3).totalReceived;
    for (const params of [{ phoneMode: 'pool', phonePool: ['13900000000', 'broken'] }, { phonePrefix: '13x' }]) {
      assert.equal((await api('load-tests/start', { ...defaults, ...params })).status, 400);
    }
    const body = { phone: 'bad-number', channelId: v3, content: 'test' };
    assert.equal((await api('send-single', body)).status, 400);
    assert.equal((await api('conformance/run', body)).status, 400);
    assert.equal((await api('stub/mo-batch/start', { idOrProtocol: v3, srcPhonePrefix: '12x', content: 'x' })).status, 400);
    for (const webhookUrl of ['', 'http://u:secret@localhost/', 'https://a b']) {
      assert.equal((await api('stub/alert-config', { enabled: true, webhookUrl }, 'PUT')).status, 400);
    }
    assert.equal(status(v3).totalReceived, before);
  });

  it('does not turn invalid import data into unlimited accounts or catch-all rules', async () => {
    for (const [entity, content] of [
      ['accounts', 'account,maxTps\ninvalid,typo'],
      ['accounts', 'account,enabled\ninvalid,maybe'],
      ['rules', 'name,priority\nwrong,0'],
      ['rules', 'unrelated,columns\nx,y'],
    ]) {
      const result = await ok<{ imported: number; failed: number }>('stub/' + entity + '/import', { format: 'csv', content });
      assert.equal(result.imported, 0);
      assert.equal(result.failed, 1);
    }
    for (const entity of ['accounts', 'rules']) {
      const path = 'stub/' + entity + '/import';
      assert.equal((await api(path, { format: 'json', content: '{}' })).status, 400);
      assert.equal((await api(path, { format: 'csv', content: 'name,account\nwrong,one,extra' })).status, 400);
    }
  });

  it('omits Webhook credentials from a JSON report without altering the rerun configuration', () => {
    const webhookUrl = 'https://example.invalid/api/private-key';
    const run = { id: 'report', config: { ...defaults, webhookUrl } } as TestRunRecord;
    const json = exportRunAsJson({ run, snapshots: [] });
    assert.ok(!json.includes('private-key'));
    assert.deepEqual(JSON.parse(json).run.config, defaults);
    assert.equal(run.config.webhookUrl, webhookUrl);
  });

  it('rejects missing or blank CSV numbers before opening a channel', async () => {
    const before = status(v3).totalReceived;
    for (const csvDataPool of [[], [{ code: '123456' }], [{ phone: '13900000011' }, { phone: '' }]]) {
      const r = await api('load-tests/start', { ...defaults, phoneMode: 'csv', csvDataPool });
      assert.equal(r.status, 400);
      assert.match(await r.text(), /CSV/);
    }
    assert.equal(status(v3).totalReceived, before);
  });

  for (const connectionsPerChannel of [1, 2]) {
    it(`replaces suspended sockets after changing the endpoint (borrowed=${connectionsPerChannel}/2)`, async () => {
      const original = app.db.getChannel(a)!;
      const config = { channelIds: [a], connectionsPerChannel, targetQps: 6 };
      await ok('channels/' + a + '/connect', {});
      try {
        const first = await start({ ...config, totalMessages: 5 });
        assert.equal(app.channelPool.getChannelStatus(a).state, 'suspended_for_load');
        const changed = await ok<ChannelConfig>('channels/' + a, {
          ...original, keepConnected: true, port: status(b).port,
        }, 'PUT');
        assert.equal(changed.port, status(b).port);
        await finish(first);
        const oldCount = status(a).totalReceived;
        const newCount = status(b).totalReceived;
        await finish(await start(config));
        assert.equal(status(a).totalReceived, oldCount);
        assert.equal(status(b).totalReceived, newCount + 2);
      } finally {
        await ok('channels/' + a, original, 'PUT');
      }
    });
  }

  it('never probes a disabled channel while its sibling remains active', async () => {
    const run = await start({
      channelIds: [a, b], connectionsPerChannel: 1, targetQps: 8,
      loadMode: 'constant', durationSec: 5,
      probeConfig: { enabled: true, content: 'probe-marker', intervalSec: 2 },
    });
    try {
      await ok('channels/' + a + '/enabled', { enabled: false });
      await delay(100);
      const count = status(a).totalReceived;
      await assert.rejects(app.loadRunner.sendSingle({
        channelId: a, phone: '13900000001', content: 'disabled', encodingMode: 'auto', udhMode: '6byte',
      }), /停用/);
      const summary = await finish(run);
      assert.ok((summary.probeStats?.total ?? 0) >= 2);
      assert.equal(status(a).totalReceived, count);
      assert.equal(status(a).activeSessions, 0);
      assert.ok(app.mockManager.getInbox('smpp34').some((x) => x.text === 'probe-marker'));
    } finally {
      await ok('channels/' + a + '/enabled', { enabled: true });
    }
  });

  it('conserves uneven and sub-worker quotas, with no repeated sequential numbers', async () => {
    assert.deepEqual(allocateMessages(7, [0.1, 0.2, 0.7]), [1, 1, 5]);
    for (const totalMessages of [1, 6, 40]) {
      app.mockManager.clearInbox();
      const summary = await finish(await start({ totalMessages, loadWorkers: 4 }));
      assert.equal(summary.totalLogicalSent, totalMessages);
      assert.equal(summary.totalPduSuccess, totalMessages);
      const inbox = app.mockManager.getInbox('http_v3');
      assert.equal(inbox.length, totalMessages);
      assert.equal(new Set(inbox.map((x) => x.phone)).size, totalMessages);
    }
  });

  it('walks a custom pool in contiguous ranges across workers and mixed batch sizes', async () => {
    const phonePool = Array.from({ length: 80 }, (_, i) => String(13900000000 + i));
    const summary = await finish(await start({
      loadWorkers: 4, totalMessages: 20, phoneMode: 'pool', phonePool,
      scenarios: [{ ...template, batchSize: 1 }, { ...template, batchSize: 4 }],
    }));
    const phones = app.mockManager.getInbox('http_v3').map((x) => x.phone).sort();
    assert.equal(summary.totalLogicalSent, 20);
    assert.ok(phones.length >= 20 && phones.length <= 80);
    assert.deepEqual(phones, phonePool.slice(0, phones.length));
  });

  it('shares one low-QPS budget even after live rate adjustment', async () => {
    const run = await start({ loadWorkers: 4, loadMode: 'constant', targetQps: 5, durationSec: 3 });
    await ok('load-tests/qps', { targetQps: 1, runId: run.id });
    const summary = await finish(run);
    assert.ok(summary.totalLogicalSent >= 2 && summary.totalLogicalSent <= 4, String(summary.totalLogicalSent));
    assert.equal(summary.totalLogicalSent, app.mockManager.getInbox('http_v3').length);
  });

  it('charges an entire batch against the shared SMS rate before starting another', async () => {
    const summary = await finish(await start({
      loadWorkers: 4, loadMode: 'constant', durationSec: 2, targetQps: 40,
      rateLimitUnit: 'sms', batchPhonesPerSubmit: 100,
    }));
    assert.equal(summary.totalLogicalSent, 1);
    assert.equal(summary.totalSubmittedPhones, 100);
    assert.equal(app.mockManager.getInbox('http_v3').length, 100);
  });

  it('never reports completion when disabling one worker channel leaves a shortfall', async () => {
    const run = await start({
      channelIds: [a, b], connectionsPerChannel: 1, loadWorkers: 2, targetQps: 10, totalMessages: 20,
    });
    try {
      await ok('channels/' + a + '/enabled', { enabled: false });
      const summary = await finish(run);
      assert.ok(summary.totalLogicalSent < 20);
      assert.equal(summary.status, 'failed');
      assert.match(summary.failureReason ?? '', /固定总量未达标/);
    } finally {
      await ok('channels/' + a + '/enabled', { enabled: true });
    }
  });

  it('does not end fixed-count runs at the hidden duration limit', async () => {
    const config = { loadMode: 'fixed_count', targetQps: 1, totalMessages: 100, durationSec: 20 } as LoadTestConfig;
    const limits = getRunLimits(config);
    assert.equal(limits.maxDurationMs, Infinity);
    assert.equal(limits.targetTotalMsgs, 100);
    assert.equal(getRunLimits({ ...config, loadMode: 'constant' }).maxDurationMs, 20_000);
  });

  it('aborts startup when a worker exits before readiness and allows the channel to be reused', async () => {
    const abort = (worker: Worker) => { void worker.terminate(); };
    process.once('worker', abort);
    try {
      const response = await api('load-tests/start', { ...defaults, loadWorkers: 2 });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /worker #0.*exited/i);
    } finally {
      process.off('worker', abort);
    }
    assert.equal((await finish(await start({ totalMessages: 1 }))).status, 'completed');
  });

  it('distinguishes a manual stop from a worker failure or fixed-count shortfall', async () => {
    const run = await start({ loadWorkers: 2, totalMessages: 200, targetQps: 10 });
    await ok('load-tests/stop', { runId: run.id });
    const summary = await finish(run);
    assert.equal(summary.status, 'stopped');
    assert.equal(summary.failureReason, undefined);
    assert.ok(summary.totalLogicalSent < 200);
  });

  it('persists a runtime worker exit as a failure, and releases the lock', async () => {
    const spawned: Worker[] = [];
    const capture = (worker: Worker) => spawned.push(worker);
    process.on('worker', capture);
    let run: TestRunRecord;
    try {
      run = await start({ loadWorkers: 2, totalMessages: 40, targetQps: 8 });
    } finally {
      process.off('worker', capture);
    }
    assert.equal(spawned.length, 2);
    await spawned[0].terminate();
    const summary = await finish(run);
    assert.equal(summary.status, 'failed');
    assert.match(summary.failureReason ?? '', /worker #0.*exited/i);
    assert.equal(app.db.getTestRunDetail(run.id)?.run.status, 'failed');
    assert.equal((await finish(await start({ totalMessages: 1 }))).status, 'completed');
  });

  it('counts outstanding recipients for SLA and ignores duplicate reports', () => {
    const m = new MetricsCollector('reports', [app.db.getChannel(v3)!], {
      enabled: true, minSuccessRatePct: 95, maxP99LatencyMs: 0,
      maxConsecutiveFailures: 0, autoStopOnBreach: true, maxPendingReports: 10,
    });
    m.recordSubmitSuccess(v3, 'http_v3', 'batch', 3, true, 20, 20);
    assert.equal(m.getPendingReportCount(), 20);
    for (let i = 0; i < 9; i++) m.recordReport('http_v3', v3, 'batch', true, 'DELIVRD');
    m.recordReport('http_v3', v3, 'batch', true, 'DELIVRD', '', { isDuplicate: true });
    assert.equal(m.getPendingReportCount(), 11);
    assert.equal(m.evaluateSla()?.breached, true);
    m.recordReport('http_v3', v3, 'batch', true, 'DELIVRD');
    assert.equal(m.getPendingReportCount(), 10);
    assert.equal(m.evaluateSla()?.breached, false);
    for (let i = 0; i < 10; i++) m.recordReport('http_v3', v3, 'batch', true, 'DELIVRD');
    assert.equal(m.getPendingReportCount(), 0);
  });

  it('aggregates actual outstanding recipients across workers', async () => {
    await ok('stub/instances/' + v3, { reportDelayMs: 5000 }, 'PUT');
    try {
      const summary = await finish(await start({
        loadWorkers: 2, batchPhonesPerSubmit: 10, enableReportTracking: true,
        drainTimeoutSec: 0, sla: {
          enabled: true, minSuccessRatePct: 0, maxP99LatencyMs: 0, maxConsecutiveFailures: 0,
          maxPendingReports: 10, autoStopOnBreach: true,
        },
      }));
      assert.equal(summary.totalReturnedSmsIds, 20);
      assert.equal(summary.totalReportsReceived, 0);
      assert.equal(summary.pendingReports, 20);
      assert.equal(summary.sla?.breached, true);
    } finally {
      await ok('stub/instances/' + v3, { reportDelayMs: 30 }, 'PUT');
    }
  });

  it('keeps matching message IDs independent on two SMPP channels', () => {
    const m = new MetricsCollector('reports', [app.db.getChannel(a)!, app.db.getChannel(b)!]);
    for (const id of [a, b]) m.recordSubmitSuccess(id, 'smpp34', 'same', 1, true);
    assert.equal(m.getPendingReportCount(), 2);
    m.recordReport('smpp34', a, 'same', true, 'DELIVRD');
    assert.equal(m.getPendingReportCount(), 1);
    assert.deepEqual(m.snapshot(1).channelMetrics.map((c) => c.reportsReceived), [1, 0]);
    m.recordReport('smpp34', b, 'same', false, 'UNDELIV');
    assert.equal(m.getPendingReportCount(), 0);
    assert.deepEqual(m.snapshot(1).channelMetrics.map((c) => c.reportsFailed), [0, 1]);
  });

  it('keeps HTTP gateway callbacks separate when channels connect concurrently and reuse an ID', async () => {
    const callbacks: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8').on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url === '/sms/send') callbacks.push(JSON.parse(body).callbackUrl);
        res.end(JSON.stringify({ code: 0, msgId: 'shared' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const clients = [a, b].map((id) => new HttpGwClient({
      ...app.db.getChannel(id)!, port: address.port, protocol: 'http_gw',
    }));
    const events: string[] = [];
    try {
      await Promise.all(clients.map((client) => client.connect()));
      for (const client of clients) {
        client.onReport = (r) => events.push(r.channelId);
        await client.submit({
          destPhone: '13900000011', srcId: '10690000', serviceId: 'SMSLAB',
          msgFmt: 0, tpUdhi: 0, pkTotal: 1, pkNumber: 1, payloadBytes: Buffer.from('test'),
        });
      }
      assert.equal(callbacks.length, 2);
      assert.equal(new URL(callbacks[0]).port, new URL(callbacks[1]).port);
      for (const url of callbacks.reverse()) {
        const response = await fetch(url, { method: 'POST', body: '{"msgId":"shared"}' });
        assert.equal(response.status, 200);
        await response.text();
      }
      assert.deepEqual(events, [b, a]);
    } finally {
      await Promise.allSettled(clients.map((c) => c.disconnect()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('routes identical HTTP V3 smsIds by channel before deduplication', async () => {
    const callbacks: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const callback = req.headers['x-callback-report-url'];
        if (typeof callback === 'string') callbacks.push(callback);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, result: { customerResults: [{ smsId: 'shared-id' }] } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const cfg = { ...app.db.getChannel(v3)!, port: address.port };
    const clients = [a, b].map((id) => new HttpV3Client({ ...cfg, id }));
    const events: string[] = [];
    try {
      for (const client of clients) {
        client.onReport = (r) => events.push(r.channelId + ':' + String(r.isDuplicate));
        await client.connect();
        await client.submit({
          destPhone: '13900000011', srcId: cfg.spId, serviceId: cfg.serviceId,
          msgFmt: 0, tpUdhi: 0, pkTotal: 1, pkNumber: 1, payloadBytes: Buffer.from('test'),
        });
      }
      const urls = Array.from(new Set(callbacks));
      assert.equal(urls.length, 2);
      for (const url of [urls[1], urls[0], urls[0]]) {
        const response = await fetch(url, {
          method: 'POST', body: JSON.stringify([{ smsId: 'shared-id', code: 'DELIVRD' }]),
        });
        assert.equal(response.status, 200);
        await response.text();
      }
      assert.deepEqual(events, [b + ':false', a + ':false', a + ':true']);
    } finally {
      await Promise.allSettled(clients.map((c) => c.disconnect()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bounds cleanup work under a backlog and expires only remaining recipients', (t) => {
    const pending = new PendingReports(100);
    const prune = t.mock.method(pending, 'prune');
    for (let i = 0; i < 5000; i++) pending.track(a, 'smpp34', String(i), 3);
    assert.equal(prune.mock.callCount(), 1, 'no repeated sweep for fresh entries');
    pending.receive(a, 'smpp34', '0', false);
    assert.equal(pending.count, 14999);
    assert.equal(pending.prune(-1, 100), 100);
    assert.equal(pending.count, 14700);
    pending.track(a, 'smpp34', '100', 2);
    assert.equal(pending.count, 14699);
    pending.prune(-1);
    assert.equal(pending.count, 0);
  });

  it('refuses deletion during a run and removes all snapshots on terminal deletion', async () => {
    const run = await start({ targetQps: 5, totalMessages: 7 });
    const path = 'load-tests/' + run.id;
    assert.equal((await api(path, undefined, 'DELETE')).status, 409);
    assert.equal((await finish(run)).status, 'completed');
    assert.ok(app.db.getTestRunDetail(run.id)!.snapshots.length > 0);
    assert.deepEqual(await ok(path, undefined, 'DELETE'), { ok: true });
    assert.equal(app.db.getTestRunDetail(run.id), undefined);
    // Reuse the ID to detect orphaned rows using the public database API.
    app.db.insertTestRun({ ...run, status: 'draining' });
    assert.deepEqual(app.db.getTestRunDetail(run.id)?.snapshots, []);
    assert.equal((await api(path, undefined, 'DELETE')).status, 409);
    app.db.updateTestRun(run.id, 'stopped');
    assert.equal(app.db.deleteTestRun(run.id), true);
  });

  it('rejects both global and scenario SMPP multi-destination settings before dispatch', async () => {
    const count = status(a).totalReceived;
    for (const override of [{ batchPhonesPerSubmit: 3 }, { scenarios: [{ ...template, batchSize: 3 }] }]) {
      const response = await api('load-tests/start', { ...defaults, channelIds: [a], ...override });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /SMPP/);
    }
    assert.equal(status(a).totalReceived, count);
    const summary = await finish(await start({
      channelIds: [a], totalMessages: 1, batchPhonesPerSubmit: 1, enableReportTracking: true,
    }));
    assert.equal(status(a).totalReceived, count + 1);
    assert.equal(summary.totalSubmittedPhones, 1);
    assert.equal(summary.totalReturnedSmsIds, 1);
    assert.equal(summary.totalReportsReceived, 1);
    assert.equal(summary.pendingReports, 0);
  });
});
