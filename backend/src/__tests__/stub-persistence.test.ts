import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type {
  MockGatewayConfig,
  MockInboxItem,
  PaginatedResult,
  SingleSendResult,
  StubArchiveDetail,
  StubArchiveRecord,
  StubEventRecord,
  StubMoRecord,
  StubRetentionConfig,
  StubStorageStats,
  StubTelemetryRollupPoint,
  StubTelemetrySnapshot,
} from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import { ReportRespLatencyTracker } from '../mock/report-resp-tracker.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-lab-stub-persist-'));
const dbPath = path.join(tmpDir, 'persist.sqlite');

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiJson<T>(
  baseUrl: string,
  urlPath: string,
  init?: RequestInit
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // non-json response
  }
  return { status: res.status, data: data as T };
}

async function alignBuiltinChannels(baseUrl: string): Promise<void> {
  const mocks = await apiJson<MockGatewayConfig[]>(baseUrl, '/api/mock');
  const channels = await apiJson<Array<Record<string, unknown>>>(baseUrl, '/api/channels');
  for (const ch of channels.data) {
    if (ch.isBuiltinMock) {
      const m = mocks.data.find((x) => x.protocol === ch.protocol && x.isBuiltin);
      if (m) {
        await apiJson(baseUrl, `/api/channels/${ch.id}`, {
          method: 'PUT',
          body: JSON.stringify({ ...ch, host: '127.0.0.1', port: m.port }),
        });
      }
    }
  }
}

describe('Carrier Stub Data Retention & Traceability Suite', () => {
  const portOffset = 25600;

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists MT inbox, MO records, session/auth events, manual/auto archives across full app restart, and supports CSV/JSON export & retention pruning', async () => {
    // --- Boot #1 ---
    const app1 = await createSmsLabApp({
      port: 0,
      dbPath,
      mockHost: '127.0.0.1',
      basePortOffset: portOffset,
      sgipCallbackPort: 34502,
      stubWorkers: false,
    });
    const base1 = `http://127.0.0.1:${app1.port}`;
    await alignBuiltinChannels(base1);

    try {
      // 1. Send MT SMS via CMPP 2.0 (creates persistent inbox item + telemetry + session)
      const sendRes = await apiJson<SingleSendResult>(base1, '/api/send-single', {
        method: 'POST',
        body: JSON.stringify({
          channelId: 'ch-mock-cmpp2',
          phone: '13911112222',
          content: '挡板留存追溯验证消息 #TRACE-001',
          encodingMode: 'auto',
          udhMode: '6byte',
          waitReportMs: 1500,
        }),
      });
      assert.equal(sendRes.status, 200);
      assert.equal(sendRes.data.success, true);

      // 2. Keep persistent channel connected to test MO push + session connect/disconnect audit
      const connRes = await apiJson(base1, '/api/channels/ch-mock-cmpp2/connect', {
        method: 'POST',
      });
      assert.equal(connRes.status, 200);
      await sleep(1200); // wait for 1s telemetry tick to record session_connect & flush rollup

      // 3. Push MO from stub to connected channel (persists stub_push & client_recv MO + mo_push event)
      const moRes = await apiJson(base1, '/api/mock/cmpp2/push-mo', {
        method: 'POST',
        body: JSON.stringify({
          srcPhone: '13899990000',
          destId: '10690088',
          content: 'TD 追溯退订验证',
        }),
      });
      assert.equal(moRes.status, 200);
      await sleep(300);

      // 4. Trigger auth_failed event on CMPP3 strict mode with invalid credentials
      await apiJson(base1, '/api/mock/cmpp3', {
        method: 'PUT',
        body: JSON.stringify({ authMode: 'strict' }),
      });
      const chList = await apiJson<Array<Record<string, unknown>>>(base1, '/api/channels');
      const cmpp3Ch = chList.data.find((c) => c.id === 'ch-mock-cmpp3')!;
      await apiJson(base1, '/api/channels/ch-mock-cmpp3', {
        method: 'PUT',
        body: JSON.stringify({ ...cmpp3Ch, password: 'wrong-password-123' }),
      });
      const failConn = await apiJson<{ ok: boolean }>(base1, '/api/channels/ch-mock-cmpp3/test', {
        method: 'POST',
      });
      assert.equal(failConn.status, 200);
      assert.equal(failConn.data.ok, false);

      // 5. Disconnect persistent channel so session_disconnect is recorded on next tick
      await apiJson(base1, '/api/channels/ch-mock-cmpp2/disconnect', { method: 'POST' });
      await sleep(1200);

      // 6. Query persisted MT inbox, MO records, and events BEFORE restart
      const mtQuery = await apiJson<PaginatedResult<MockInboxItem>>(
        base1,
        '/api/stub/records/inbox?phone=13911112222'
      );
      assert.equal(mtQuery.status, 200);
      assert.ok(mtQuery.data.total >= 1);
      assert.ok(mtQuery.data.items.some((i) => i.text.includes('#TRACE-001')));

      // Clearing live RAM inbox must NOT wipe persisted SQLite audit records
      await apiJson(base1, '/api/mock/inbox', { method: 'DELETE' });
      const liveInboxAfterClear = await apiJson<MockInboxItem[]>(base1, '/api/mock/inbox');
      assert.equal(liveInboxAfterClear.data.length, 0);
      const mtQueryAfterClear = await apiJson<PaginatedResult<MockInboxItem>>(
        base1,
        '/api/stub/records/inbox?phone=13911112222'
      );
      assert.ok(mtQueryAfterClear.data.total >= 1, 'persisted MT records survive live inbox clear');

      const moQuery = await apiJson<PaginatedResult<StubMoRecord>>(
        base1,
        '/api/stub/records/mo?phone=13899990000'
      );
      assert.equal(moQuery.status, 200);
      assert.ok(moQuery.data.items.some((m) => m.direction === 'stub_push'));

      const evQuery = await apiJson<PaginatedResult<StubEventRecord>>(
        base1,
        '/api/stub/events?limit=50'
      );
      assert.equal(evQuery.status, 200);
      const evTypes = new Set(evQuery.data.items.map((e) => e.eventType));
      assert.ok(evTypes.has('session_connect'), 'should record session_connect');
      assert.ok(evTypes.has('session_disconnect'), 'should record session_disconnect');
      assert.ok(evTypes.has('auth_failed'), 'should record auth_failed');
      assert.ok(evTypes.has('mo_push'), 'should record mo_push');

      // 7. Verify report push RESP latency telemetry & Prometheus export
      const telRes = await apiJson<StubTelemetrySnapshot>(base1, '/api/stub/telemetry');
      assert.equal(telRes.status, 200);
      assert.ok(
        (telRes.data.reportRespCount ?? 0) >= 1,
        `expected stub to record >=1 report RESP latency sample, got ${telRes.data.reportRespCount}`
      );
      assert.equal(typeof telRes.data.reportRespAvgMs, 'number');
      assert.equal(typeof telRes.data.reportRespP95Ms, 'number');
      assert.ok(
        telRes.data.history.some((pt) => typeof pt.reportRespAvgMs === 'number'),
        'telemetry history points should carry reportRespAvgMs for curve rendering'
      );
      const metricsRes = await fetch(`${base1}/metrics`);
      assert.equal(metricsRes.status, 200);
      const metricsText = await metricsRes.text();
      assert.ok(metricsText.includes('sms_lab_stub_report_resp_latency_avg_ms'));
      assert.ok(metricsText.includes('sms_lab_stub_report_resp_latency_p95_ms'));

      // 8. Create manual archive snapshot
      const archCreate = await apiJson<StubArchiveRecord>(base1, '/api/stub/archives', {
        method: 'POST',
        body: JSON.stringify({ name: '客户A验收归档', note: 'CMPP2全链路验证通过' }),
      });
      assert.equal(archCreate.status, 201);
      assert.equal(archCreate.data.trigger, 'manual');
      assert.ok(archCreate.data.totalReceived >= 1);

      // 8. Reset stats -> should auto-archive (auto_reset) because totalReceived > 0
      const resetRes = await apiJson(base1, '/api/stub/reset-stats', { method: 'POST' });
      assert.equal(resetRes.status, 200);

      // Send one more message before shutdown so auto_shutdown archive triggers on app1.shutdown()
      await apiJson<SingleSendResult>(base1, '/api/send-single', {
        method: 'POST',
        body: JSON.stringify({
          channelId: 'ch-mock-cmpp2',
          phone: '13922223333',
          content: '停机前留存验证 #TRACE-002',
          encodingMode: 'auto',
          udhMode: '6byte',
          waitReportMs: 1500,
        }),
      });
    } finally {
      // Graceful shutdown flushes buffers & saves auto_shutdown archive
      await app1.shutdown();
    }

    // --- Boot #2 (Restart Recovery Verification against the SAME SQLite file) ---
    const app2 = await createSmsLabApp({
      port: 0,
      dbPath,
      mockHost: '127.0.0.1',
      basePortOffset: portOffset,
      sgipCallbackPort: 34502,
      stubWorkers: false,
    });
    const base2 = `http://127.0.0.1:${app2.port}`;

    try {
      // 1. Live inbox should be hydrated from SQLite on restart
      const hydratedInbox = await apiJson<MockInboxItem[]>(base2, '/api/mock/inbox');
      assert.equal(hydratedInbox.status, 200);
      assert.ok(hydratedInbox.data.some((i) => i.text.includes('#TRACE-001')));
      assert.ok(hydratedInbox.data.some((i) => i.text.includes('#TRACE-002')));

      // 2. Persisted archives include manual, auto_reset, AND auto_shutdown!
      const archivesRes = await apiJson<StubArchiveRecord[]>(base2, '/api/stub/archives');
      assert.equal(archivesRes.status, 200);
      const triggers = new Set(archivesRes.data.map((a) => a.trigger));
      assert.ok(triggers.has('manual'), 'manual archive persisted across restart');
      assert.ok(triggers.has('auto_reset'), 'auto_reset archive persisted across restart');
      assert.ok(triggers.has('auto_shutdown'), 'auto_shutdown archive persisted across restart');

      const manualArch = archivesRes.data.find((a) => a.trigger === 'manual')!;
      const detailRes = await apiJson<StubArchiveDetail>(
        base2,
        `/api/stub/archives/${encodeURIComponent(manualArch.id)}`
      );
      assert.equal(detailRes.status, 200);
      assert.ok(Array.isArray(detailRes.data.snapshot.carriers));

      // 3. Export endpoints return valid CSV & JSON
      const csvInbox = await fetch(`${base2}/api/stub/records/inbox/export?format=csv`);
      assert.equal(csvInbox.status, 200);
      const csvInboxText = await csvInbox.text();
      assert.ok(csvInboxText.includes('#TRACE-001'));

      const csvEvents = await fetch(`${base2}/api/stub/events/export?format=csv`);
      assert.equal(csvEvents.status, 200);
      const csvEventsText = await csvEvents.text();
      assert.ok(csvEventsText.includes('auth_failed'));

      const csvArch = await fetch(
        `${base2}/api/stub/archives/${encodeURIComponent(manualArch.id)}/export?format=csv`
      );
      assert.equal(csvArch.status, 200);
      assert.ok((await csvArch.text()).includes('客户A验收归档'));

      const hist30d = await apiJson<StubTelemetryRollupPoint[]>(
        base2,
        '/api/stub/telemetry/history?range=30d'
      );
      assert.equal(hist30d.status, 200);
      assert.ok(hist30d.data.length >= 1);

      const csvHist = await fetch(`${base2}/api/stub/telemetry/history/export?range=30d&format=csv`);
      assert.equal(csvHist.status, 200);
      const csvHistText = await csvHist.text();
      assert.ok(csvHistText.includes('deltaReceived'));
      assert.ok(csvHistText.includes('avgReportRespMs'));
      assert.ok(csvHistText.includes('p95ReportRespMs'));

      // 4. Retention policy & storage stats + manual prune
      const retGet = await apiJson<{ config: StubRetentionConfig; stats: StubStorageStats }>(
        base2,
        '/api/stub/retention'
      );
      assert.equal(retGet.status, 200);
      assert.ok(retGet.data.stats.inboxCount >= 2);
      assert.ok(retGet.data.stats.eventCount >= 4);
      assert.ok(retGet.data.stats.archiveCount >= 3);
      assert.ok(retGet.data.stats.dbSizeBytes > 0);

      const retPut = await apiJson<{ config: StubRetentionConfig; stats: StubStorageStats }>(
        base2,
        '/api/stub/retention',
        {
          method: 'PUT',
          body: JSON.stringify({
            ...retGet.data.config,
            rollupRetentionDays: 60,
            inboxRetentionDays: 30,
          }),
        }
      );
      assert.equal(retPut.status, 200);
      assert.equal(retPut.data.config.rollupRetentionDays, 60);

      const pruneRes = await apiJson<{
        deleted: Record<string, number>;
        stats: StubStorageStats;
      }>(base2, '/api/stub/retention/prune', { method: 'POST' });
      assert.equal(pruneRes.status, 200);
    } finally {
      await app2.shutdown();
    }
  });

  it('tracks ReportRespLatencyTracker percentiles, socket cleanup, rotation, and reset accurately', () => {
    const tracker = new ReportRespLatencyTracker();
    const sockA = {};
    const sockB = {};
    tracker.markSent(sockA, 1);
    tracker.markSent(sockA, 2);
    tracker.markSent(sockB, 10);
    assert.equal(tracker.getPendingCount(), 3);

    const ack1 = tracker.markAcked(sockA, 1);
    assert.ok(ack1 !== null && ack1 >= 0);
    assert.equal(tracker.getPendingCount(), 2);

    tracker.clearSocket(sockA);
    assert.equal(tracker.getPendingCount(), 1);
    assert.equal(tracker.markAcked(sockA, 2), null);

    // Feed deterministic samples for percentile verification
    for (const ms of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
      tracker.recordDirect(ms);
    }
    const sec = tracker.rotateSecond();
    assert.equal(sec.count, 11);
    assert.ok(sec.p95Ms >= 90 && sec.p95Ms <= 100);
    assert.equal(sec.maxMs, 100);

    // Next empty second rotates to 0 while overall stays populated
    const emptySec = tracker.rotateSecond();
    assert.equal(emptySec.count, 0);
    assert.equal(emptySec.avgMs, 0);
    const overall = tracker.getOverall();
    assert.equal(overall.count, 11);
    assert.equal(overall.maxMs, 100);

    tracker.reset();
    assert.equal(tracker.getPendingCount(), 0);
    assert.equal(tracker.getOverall().count, 0);
  });

  it('records status report RESP latency across all 6 protocols and auth_failed events in worker-isolated mode', async () => {
    const workerDbPath = path.join(tmpDir, 'worker-all6.sqlite');
    const workerPortOffset = 27200;
    const sgipCbPort = 36102;
    const smppPort = 36275;
    const httpPort = 36388;

    const app = await createSmsLabApp({
      port: 0,
      dbPath: workerDbPath,
      mockHost: '127.0.0.1',
      basePortOffset: workerPortOffset,
      sgipCallbackPort: sgipCbPort,
      stubWorkers: true,
    });
    const base = `http://127.0.0.1:${app.port}`;

    try {
      await alignBuiltinChannels(base);

      // Add SMPP 3.4 and HTTP GW stub instances (also worker-isolated) + matching channels
      const smppStub = await apiJson<MockGatewayConfig>(base, '/api/stub/instances', {
        method: 'POST',
        body: JSON.stringify({
          protocol: 'smpp34',
          name: 'Worker SMPP 3.4',
          host: '127.0.0.1',
          port: smppPort,
          reportDelayMs: 10,
        }),
      });
      assert.equal(smppStub.status, 201);

      const httpStub = await apiJson<MockGatewayConfig>(base, '/api/stub/instances', {
        method: 'POST',
        body: JSON.stringify({
          protocol: 'http_gw',
          name: 'Worker HTTP GW',
          host: '127.0.0.1',
          port: httpPort,
          reportDelayMs: 10,
        }),
      });
      assert.equal(httpStub.status, 201);

      const smppCh = await apiJson<{ id: string }>(base, '/api/channels', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Test SMPP Channel',
          protocol: 'smpp34',
          host: '127.0.0.1',
          port: smppPort,
          account: 'smpp01',
          password: 'mock-secret',
          spId: '10690005',
          serviceId: 'SMSLAB',
        }),
      });
      assert.equal(smppCh.status, 201);

      const httpCh = await apiJson<{ id: string }>(base, '/api/channels', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Test HTTP Channel',
          protocol: 'http_gw',
          host: '127.0.0.1',
          port: httpPort,
          account: 'http01',
          password: 'mock-secret',
          spId: '10690006',
          serviceId: 'SMSLAB',
        }),
      });
      assert.equal(httpCh.status, 201);

      // Update built-in SGIP channel callback port to match sgipCbPort
      const allChs = await apiJson<Array<Record<string, unknown>>>(base, '/api/channels');
      const sgipCh = allChs.data.find((c) => c.id === 'ch-mock-sgip12')!;
      await apiJson(base, '/api/channels/ch-mock-sgip12', {
        method: 'PUT',
        body: JSON.stringify({
          ...sgipCh,
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: sgipCbPort,
        }),
      });

      // Send 1 SMS on EVERY SINGLE ONE of the 6 protocols and wait for delivery report
      const channelIds = [
        'ch-mock-cmpp2',
        'ch-mock-cmpp3',
        'ch-mock-smgp3',
        'ch-mock-sgip12',
        smppCh.data.id,
        httpCh.data.id,
      ];
      for (const chId of channelIds) {
        const res = await apiJson<SingleSendResult>(base, '/api/send-single', {
          method: 'POST',
          body: JSON.stringify({
            channelId: chId,
            phone: '13988887777',
            content: `全协议回执延迟测试 ${chId}`,
            encodingMode: 'auto',
            udhMode: '6byte',
            waitReportMs: 2500,
          }),
        });
        assert.equal(res.status, 200, `send-single failed for ${chId}`);
        assert.equal(res.data.success, true, `send-single unsuccessful for ${chId}: ${res.data.error}`);
      }

      // Wait for worker 150ms stats push + 1s tpsTimer rotation
      await sleep(1300);

      const tel = await apiJson<StubTelemetrySnapshot>(base, '/api/stub/telemetry');
      assert.equal(tel.status, 200);
      assert.ok((tel.data.reportRespCount ?? 0) >= 6, `expected >=6 report RESP samples across 6 protocols, got ${tel.data.reportRespCount}`);
      for (const proto of ['cmpp2', 'cmpp3', 'smgp3', 'sgip12', 'smpp34', 'http_gw'] as const) {
        const inst = tel.data.instances.find((i) => i.protocol === proto);
        assert.ok(inst, `missing instance for ${proto}`);
        assert.equal(inst.workerIsolated, true, `${proto} should be worker-isolated`);
        assert.ok(
          (inst.reportRespLatencyOverall?.count ?? 0) >= 1,
          `${proto} should record >=1 report RESP latency sample in worker mode, got ${inst.reportRespLatencyOverall?.count}`
        );
      }

      // Verify auth_failed crosses Worker IPC into stub_events
      await apiJson(base, '/api/mock/cmpp2', {
        method: 'PUT',
        body: JSON.stringify({ authMode: 'strict' }),
      });
      const cmpp2Ch = allChs.data.find((c) => c.id === 'ch-mock-cmpp2')!;
      await apiJson(base, '/api/channels/ch-mock-cmpp2', {
        method: 'PUT',
        body: JSON.stringify({ ...cmpp2Ch, password: 'bad-worker-secret' }),
      });
      const failTest = await apiJson<{ ok: boolean }>(base, '/api/channels/ch-mock-cmpp2/test', {
        method: 'POST',
      });
      assert.equal(failTest.data.ok, false);
      await sleep(300);
      const evs = await apiJson<PaginatedResult<StubEventRecord>>(
        base,
        '/api/stub/events?eventType=auth_failed'
      );
      assert.ok(evs.data.total >= 1, 'auth_failed event should propagate from stub worker thread');
    } finally {
      await app.shutdown();
    }
  });
});
