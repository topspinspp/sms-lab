import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type {
  MockGatewayConfig,
  MockInboxItem,
  SingleSendResult,
  StubAlertConfig,
  StubTelemetrySnapshot,
  TestRunRecord,
} from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-lab-v140-'));
const dbPath = path.join(tmpDir, 'v140.sqlite');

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

describe('Enterprise v1.4.0 Full-Feature Regression Suite', () => {
  let baseUrl = '';
  let shutdown: (() => Promise<void>) | null = null;
  const portOffset = 22400;

  before(async () => {
    const app = await createSmsLabApp({
      port: 0,
      dbPath,
      mockHost: '127.0.0.1',
      basePortOffset: portOffset,
      sgipCallbackPort: 31202,
      stubWorkers: false,
    });
    baseUrl = `http://127.0.0.1:${app.port}`;
    shutdown = app.shutdown;
    // Align built-in channels to the test's isolated basePortOffset
    const mocks = await apiJson<MockGatewayConfig[]>(baseUrl, '/api/mock');
    const channels = await apiJson<Array<Record<string, unknown>>>(baseUrl, '/api/channels');
    for (const ch of channels.data) {
      if (ch.isBuiltinMock) {
        const m = mocks.data.find((x) => x.protocol === ch.protocol);
        if (m) {
          await apiJson(baseUrl, `/api/channels/${ch.id}`, {
            method: 'PUT',
            body: JSON.stringify({ ...ch, host: '127.0.0.1', port: m.port }),
          });
        }
      }
    }
  });

  after(async () => {
    if (shutdown) await shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. SMPP 3.4 end-to-end: bind, long-SMS Emoji reassembly, DELIVRD receipt, targeted MO & packet inspect', async () => {
    const smppPort = 2775 + portOffset;
    const createStub = await apiJson<MockGatewayConfig>(baseUrl, '/api/stub/instances', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'smpp34',
        name: '国际 SMPP 3.4 测试挡板',
        host: '127.0.0.1',
        port: smppPort,
        authMode: 'permissive',
        submitDelayMs: 2,
        reportDelayMs: 20,
      }),
    });
    assert.equal(createStub.status, 201);
    assert.equal(createStub.data.protocol, 'smpp34');
    assert.equal(createStub.data.running, true);

    const createCh = await apiJson<{ id: string }>(baseUrl, '/api/channels', {
      method: 'POST',
      body: JSON.stringify({
        name: 'SMPP 3.4 测试通道',
        protocol: 'smpp34',
        host: '127.0.0.1',
        port: smppPort,
        account: 'smpp_sp01',
        password: 'mock-secret',
        spId: '10698888',
        smppSystemType: 'SMPP',
        connections: 1,
        windowSize: 32,
      }),
    });
    assert.equal(createCh.status, 201);
    const chId = createCh.data.id;

    const handshake = await apiJson<{ ok: boolean }>(baseUrl, `/api/channels/${chId}/test`, {
      method: 'POST',
    });
    assert.equal(handshake.status, 200);
    assert.equal(handshake.data.ok, true);

    const longEmoji =
      'SMPP 3.4 国际通道长短信测试：包含中文与 Emoji 🎉🚀👍，长度超过 70 字符用于验证 UDH 拆片与无损重组！测试编号 2026-SMPP-OK。';
    const sendRes = await apiJson<SingleSendResult>(baseUrl, '/api/send-single', {
      method: 'POST',
      body: JSON.stringify({
        channelId: chId,
        phone: '13900139001',
        content: longEmoji,
        encodingMode: 'auto',
        udhMode: '6byte',
        waitReportMs: 2000,
      }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.data.success, true);
    assert.ok(sendRes.data.segmentResults.length >= 2, 'Should split into >=2 segments');
    assert.equal(sendRes.data.exactMatch, true, 'Mock inbox should reassemble SMPP long SMS losslessly');
    assert.equal(sendRes.data.segmentResults[0].reportStatus, 'DELIVRD');

    // Targeted MO push over SMPP
    const moRes = await apiJson<{ ok: boolean; pushedSegments: number }>(
      baseUrl,
      '/api/mock/smpp34/push-mo',
      {
        method: 'POST',
        body: JSON.stringify({
          srcPhone: '13900139001',
          destId: '10698888',
          content: 'SMPP 上行 MO 回复 OK',
          instanceId: createStub.data.id,
        }),
      }
    );
    assert.equal(moRes.status, 200);
    assert.ok(moRes.data.pushedSegments >= 1);

    // Packet inspector decoded SMPP frames
    const pkts = await apiJson<Array<{ protocol: string; commandName: string }>>(
      baseUrl,
      '/api/packets?protocol=smpp34&limit=20'
    );
    assert.equal(pkts.status, 200);
    assert.ok(pkts.data.length > 0, 'Should capture SMPP 3.4 packets');

    // Clean up custom stub & channel
    await apiJson(baseUrl, `/api/channels/${chId}`, { method: 'DELETE' });
    await apiJson(baseUrl, `/api/stub/instances/${createStub.data.id}`, { method: 'DELETE' });
  });

  it('2. HTTP Gateway end-to-end: send SMS, async webhook delivery report & packet capture', async () => {
    const httpPort = 8088 + portOffset;
    const createStub = await apiJson<MockGatewayConfig>(baseUrl, '/api/stub/instances', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'http_gw',
        name: 'HTTP 网关测试挡板',
        host: '127.0.0.1',
        port: httpPort,
        authMode: 'permissive',
        submitDelayMs: 2,
        reportDelayMs: 25,
      }),
    });
    assert.equal(createStub.status, 201);
    assert.equal(createStub.data.running, true);

    const createCh = await apiJson<{ id: string }>(baseUrl, '/api/channels', {
      method: 'POST',
      body: JSON.stringify({
        name: 'HTTP 网关测试通道',
        protocol: 'http_gw',
        host: '127.0.0.1',
        port: httpPort,
        account: 'http_sp01',
        password: 'mock-secret',
        spId: '10697777',
        httpSendPath: '/api/sms/send',
        connections: 1,
        windowSize: 32,
      }),
    });
    assert.equal(createCh.status, 201);
    const chId = createCh.data.id;

    const sendRes = await apiJson<SingleSendResult>(baseUrl, '/api/send-single', {
      method: 'POST',
      body: JSON.stringify({
        channelId: chId,
        phone: '13900139002',
        content: 'HTTP 短信网关全链路测试消息 🚀',
        encodingMode: 'auto',
        udhMode: '6byte',
        waitReportMs: 2000,
      }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.data.success, true);
    assert.equal(sendRes.data.exactMatch, true);
    assert.equal(sendRes.data.segmentResults[0].reportStatus, 'DELIVRD');

    const pkts = await apiJson<Array<{ protocol: string }>>(
      baseUrl,
      '/api/packets?protocol=http_gw&limit=20'
    );
    assert.equal(pkts.status, 200);
    assert.ok(pkts.data.length > 0, 'Should capture HTTP GW packets');

    await apiJson(baseUrl, `/api/channels/${chId}`, { method: 'DELETE' });
    await apiJson(baseUrl, `/api/stub/instances/${createStub.data.id}`, { method: 'DELETE' });
  });

  it('3. Per-account dailyQuota enforcement, byAccount telemetry & Prometheus account metrics', async () => {
    // Create a 6-char CMPP2 SP account with dailyQuota = 2
    const accRes = await apiJson<{ id: string }>(baseUrl, '/api/stub/accounts', {
      method: 'POST',
      body: JSON.stringify({
        instanceId: 'mock-cmpp2',
        account: 'qsp001',
        password: 'mock-secret',
        maxConnections: 10,
        maxTps: 1000,
        dailyQuota: 2,
        enabled: true,
      }),
    });
    assert.equal(accRes.status, 201);

    const chRes = await apiJson<{ id: string }>(baseUrl, '/api/channels', {
      method: 'POST',
      body: JSON.stringify({
        name: '配额测试 CMPP2',
        protocol: 'cmpp2',
        host: '127.0.0.1',
        port: 7890 + portOffset,
        account: 'qsp001',
        password: 'mock-secret',
        spId: '10690001',
        connections: 1,
        windowSize: 16,
      }),
    });
    assert.equal(chRes.status, 201);
    const chId = chRes.data.id;

    const r1 = await apiJson<SingleSendResult>(baseUrl, '/api/send-single', {
      method: 'POST',
      body: JSON.stringify({ channelId: chId, phone: '13800130001', content: 'Quota 1', waitReportMs: 200 }),
    });
    const r2 = await apiJson<SingleSendResult>(baseUrl, '/api/send-single', {
      method: 'POST',
      body: JSON.stringify({ channelId: chId, phone: '13800130002', content: 'Quota 2', waitReportMs: 200 }),
    });
    const r3 = await apiJson<SingleSendResult>(baseUrl, '/api/send-single', {
      method: 'POST',
      body: JSON.stringify({ channelId: chId, phone: '13800130003', content: 'Quota 3', waitReportMs: 200 }),
    });
    assert.equal(r1.data.success, true);
    assert.equal(r2.data.success, true);
    assert.equal(r3.data.success, false, '3rd message should be rejected by dailyQuota=2');

    const tel = await apiJson<StubTelemetrySnapshot>(baseUrl, '/api/stub/telemetry');
    const quotaEntry = tel.data.byAccount?.find((a) => a.account === 'qsp001');
    assert.ok(quotaEntry, 'byAccount should include qsp001');
    assert.equal(quotaEntry.dailyQuota, 2);
    assert.ok(quotaEntry.throttled >= 1, 'Should record throttled count >= 1');

    const promRes = await fetch(`${baseUrl}/metrics`);
    const promText = await promRes.text();
    assert.ok(
      promText.includes('sms_lab_stub_account_received_total{account="qsp001"}'),
      'Prometheus metrics should export per-account counters'
    );

    await apiJson(baseUrl, `/api/channels/${chId}`, { method: 'DELETE' });
    await apiJson(baseUrl, `/api/stub/accounts/${accRes.data.id}`, { method: 'DELETE' });
  });

  it('4. Session chaos (kick graceful/rst, blackhole toggle), segment fault, batch MO & bulk import/export', async () => {
    // Connect persistent idle channel on ch-mock-cmpp2 so a live session exists
    const connRes = await apiJson<{ poolStatus: { connectedConnections: number } }>(
      baseUrl,
      '/api/channels/ch-mock-cmpp2/connect',
      { method: 'POST' }
    );
    assert.equal(connRes.status, 200);
    assert.ok(connRes.data.poolStatus.connectedConnections >= 1);

    await sleep(100);
    const mocksRes = await apiJson<MockGatewayConfig[]>(baseUrl, '/api/stub/instances');
    const cmpp2 = mocksRes.data.find((m) => m.id === 'mock-cmpp2');
    assert.ok(cmpp2 && (cmpp2.sessions?.length ?? 0) >= 1, 'Stub should list live sessions');
    const targetSid = cmpp2.sessions![0].sessionId;

    // Toggle blackhole on/off for session
    const bhOn = await apiJson<{ ok: boolean; enabled: boolean }>(
      baseUrl,
      `/api/stub/instances/mock-cmpp2/sessions/${encodeURIComponent(targetSid)}/blackhole`,
      { method: 'POST', body: JSON.stringify({ enabled: true }) }
    );
    assert.equal(bhOn.status, 200);
    assert.equal(bhOn.data.ok, true);

    const bhOff = await apiJson<{ ok: boolean; enabled: boolean }>(
      baseUrl,
      `/api/stub/instances/mock-cmpp2/sessions/${encodeURIComponent(targetSid)}/blackhole`,
      { method: 'POST', body: JSON.stringify({ enabled: false }) }
    );
    assert.equal(bhOff.status, 200);

    // Kick session via RST
    const kickRes = await apiJson<{ ok: boolean }>(
      baseUrl,
      `/api/stub/instances/mock-cmpp2/sessions/${encodeURIComponent(targetSid)}/kick`,
      { method: 'POST', body: JSON.stringify({ mode: 'rst' }) }
    );
    assert.equal(kickRes.status, 200);
    assert.equal(kickRes.data.ok, true);

    // Batch MO generator start -> wait -> verify sent > 0
    const batchRes = await apiJson<{ running: boolean; total: number }>(
      baseUrl,
      '/api/stub/mo-batch/start',
      {
        method: 'POST',
        body: JSON.stringify({
          idOrProtocol: 'mock-cmpp2',
          srcPhonePrefix: '1380099',
          destId: '10690001',
          content: '批量上行 #{seq}',
          count: 5,
          ratePerSec: 50,
        }),
      }
    );
    assert.equal(batchRes.status, 201);
    await sleep(300);
    const batchStop = await apiJson<{ sent: number; total: number }>(
      baseUrl,
      '/api/stub/mo-batch/stop',
      { method: 'POST' }
    );
    assert.equal(batchStop.status, 200);
    assert.ok(batchStop.data.sent >= 1, `Expected batch MO sent >= 1, got ${batchStop.data.sent}`);

    // Disconnect idle pool cleanly
    await apiJson(baseUrl, '/api/channels/ch-mock-cmpp2/disconnect', { method: 'POST' });

    // Segment-level fault injection: fail segment #2 of long SMS
    await apiJson(baseUrl, '/api/stub/instances/mock-cmpp2', {
      method: 'PUT',
      body: JSON.stringify({ failSegmentIndex: 2, failSegmentAction: 'reject' }),
    });
    const longRes = await apiJson<SingleSendResult>(baseUrl, '/api/send-single', {
      method: 'POST',
      body: JSON.stringify({
        channelId: 'ch-mock-cmpp2',
        phone: '13800138777',
        content: '这是一段超过七十个汉字的测试长短信，用于触发挡板第二分片精准故障注入验证，确保第1片受理成功而第2片被精准拒收！重复凑字数一二三四五六七八九十。',
        waitReportMs: 250,
      }),
    });
    assert.equal(longRes.status, 200);
    assert.ok(longRes.data.segmentResults.length >= 2);
    assert.equal(longRes.data.segmentResults[0].resultCode, 0, 'Segment 1 should succeed');
    assert.notEqual(longRes.data.segmentResults[1].resultCode, 0, 'Segment 2 should be rejected');
    // Reset segment fault
    await apiJson(baseUrl, '/api/stub/instances/mock-cmpp2', {
      method: 'PUT',
      body: JSON.stringify({ failSegmentIndex: 0, failSegmentAction: 'none' }),
    });

    // Bulk CSV import & export for accounts & rules (including CSV formula neutralization)
    const impAcc = await apiJson<{ imported: number }>(baseUrl, '/api/stub/accounts/import', {
      method: 'POST',
      body: JSON.stringify({
        format: 'csv',
        content:
          'instanceId,account,password,maxConnections,maxTps,dailyQuota,enabled,description\n*,bulk_sp1,pw1,5,200,5000,true,=SUM(A1:A2)',
      }),
    });
    assert.equal(impAcc.status, 200);
    assert.equal(impAcc.data.imported, 1);

    const expAccCsv = await fetch(`${baseUrl}/api/stub/accounts/export?format=csv`).then((r) =>
      r.text()
    );
    assert.ok(expAccCsv.includes("'=SUM(A1:A2)"), 'CSV export should neutralize formula injection');

    const impRule = await apiJson<{ imported: number }>(baseUrl, '/api/stub/rules/import', {
      method: 'POST',
      body: JSON.stringify({
        format: 'csv',
        content:
          'name,instanceId,priority,enabled,phonePattern,submitAction,reportAction\n批量测试规则,*,50,true,139999*,accept,deliver',
      }),
    });
    assert.equal(impRule.status, 200);
    assert.equal(impRule.data.imported, 1);

    const expRuleJson = await apiJson<Array<{ name: string }>>(
      baseUrl,
      '/api/stub/rules/export?format=json'
    );
    assert.ok(expRuleJson.data.some((r) => r.name === '批量测试规则'));
  });

  it('5. Load tester: multi-column CSV pool, stages curve, correctness probe, concurrent disjoint runs, zero-disconnect borrow & persisted telemetry/alerts', async () => {
    // 5a. Establish persistent idle pool on ch-mock-cmpp2 with windowSize=64 & connections=2
    await apiJson(baseUrl, '/api/channels/ch-mock-cmpp2', {
      method: 'PUT',
      body: JSON.stringify({
        name: '内置移动 CMPP 2.0 通道',
        protocol: 'cmpp2',
        host: '127.0.0.1',
        port: 7890 + portOffset,
        account: '100001',
        password: 'mock-secret',
        spId: '10690001',
        serviceId: 'SMSLAB',
        connections: 2,
        windowSize: 64,
        keepConnected: true,
      }),
    });
    await apiJson(baseUrl, '/api/channels/ch-mock-cmpp2/connect', { method: 'POST' });
    await sleep(150);

    // Clear inbox so we can assert CSV expansion cleanly
    await apiJson(baseUrl, '/api/mock/inbox', { method: 'DELETE' });

    // Start Run A on ch-mock-cmpp2 with stages + CSV pool + correctness probe + matching windowSize=64
    const startA = await apiJson<TestRunRecord>(baseUrl, '/api/load-tests/start', {
      method: 'POST',
      body: JSON.stringify({
        name: 'RunA-CSV-Stages-Probe',
        channelIds: ['ch-mock-cmpp2'],
        loadMode: 'stages',
        stages: [
          { label: '预热', durationSec: 2, startQps: 10, endQps: 20 },
          { label: '稳态', durationSec: 1, startQps: 20, endQps: 20 },
        ],
        durationSec: 3,
        connectionsPerChannel: 2,
        windowSize: 64,
        phoneMode: 'csv',
        csvDataPool: [
          { phone: '13811112222', user: '王小明', code: '668899' },
          { phone: '13811113333', user: '赵小红', code: '112233' },
        ],
        scenarios: [
          {
            templateId: 'tpl-normal-otp',
            weight: 1,
            customContent: '【SMS-Lab】您好{user}，您的验证码为{code}。',
          },
        ],
        probeConfig: { enabled: true, intervalSec: 2 },
        enableReportTracking: true,
        drainTimeoutSec: 1,
        loadWorkers: 1,
      }),
    });
    assert.equal(startA.status, 201);

    // Verify zero-disconnect borrow: stub must keep activeSessions >= 2 (never drops to 0)
    const duringMocks = await apiJson<MockGatewayConfig[]>(baseUrl, '/api/stub/instances');
    const cmpp2During = duringMocks.data.find((m) => m.id === 'mock-cmpp2');
    assert.ok(
      cmpp2During && cmpp2During.activeSessions >= 2,
      `Zero-disconnect borrow should keep >=2 sessions, got ${cmpp2During?.activeSessions}`
    );

    // 5b. Concurrent Run B on disjoint channel ch-mock-smgp3 MUST succeed (201)
    const startB = await apiJson<TestRunRecord>(baseUrl, '/api/load-tests/start', {
      method: 'POST',
      body: JSON.stringify({
        name: 'RunB-Disjoint-SMGP3',
        channelIds: ['ch-mock-smgp3'],
        loadMode: 'constant',
        targetQps: 15,
        durationSec: 2,
        connectionsPerChannel: 1,
        windowSize: 32,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
        enableReportTracking: true,
        drainTimeoutSec: 1,
        loadWorkers: 1,
      }),
    });
    assert.equal(startB.status, 201, 'Disjoint channel concurrent run should succeed');

    // Overlapping channel ch-mock-cmpp2 MUST be rejected (400)
    const overlap = await apiJson<{ error: string }>(baseUrl, '/api/load-tests/start', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Overlap-Should-Fail',
        channelIds: ['ch-mock-cmpp2'],
        loadMode: 'constant',
        targetQps: 10,
        durationSec: 2,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      }),
    });
    assert.equal(overlap.status, 400, 'Overlapping channel must be rejected with 400');

    // GET /api/load-tests/active reports both runs
    const activeRes = await apiJson<{
      running: boolean;
      runs: Array<{ run: TestRunRecord }>;
    }>(baseUrl, '/api/load-tests/active');
    assert.equal(activeRes.data.running, true);
    assert.equal(activeRes.data.runs.length, 2, 'Active state should list 2 concurrent runs');

    // Wait for both runs to finish
    for (let i = 0; i < 60; i++) {
      const st = await apiJson<{ running: boolean }>(baseUrl, '/api/load-tests/active');
      if (!st.data.running) break;
      await sleep(150);
    }

    // Verify CSV template substitution actually reached Mock Inbox
    const inboxRes = await apiJson<MockInboxItem[]>(baseUrl, '/api/mock/inbox?protocol=cmpp2');
    const matchedCsv = inboxRes.data.find(
      (m) => m.text.includes('王小明') && m.text.includes('668899')
    );
    assert.ok(matchedCsv, 'CSV multi-column placeholders {user} and {code} should be substituted');

    // Verify probeStats recorded on completed Run A
    const runADetail = await apiJson<{ run: TestRunRecord }>(
      baseUrl,
      `/api/load-tests/${startA.data.id}`
    );
    assert.ok(
      runADetail.data.run.summary?.probeStats &&
        runADetail.data.run.summary.probeStats.passed >= 1,
      `Expected probeStats.passed >= 1, got ${JSON.stringify(runADetail.data.run.summary?.probeStats)}`
    );

    // Verify borrowed persistent pool returned seamlessly to connected state
    await sleep(150);
    const poolStatusRes = await apiJson<Array<{ channelId: string; state: string; connectedConnections: number }>>(
      baseUrl,
      '/api/channels/pool-status'
    );
    const cmpp2Pool = poolStatusRes.data.find((p) => p.channelId === 'ch-mock-cmpp2');
    assert.equal(cmpp2Pool?.state, 'connected');
    assert.equal(cmpp2Pool?.connectedConnections, 2);

    // 5c. SQLite persisted 1-minute telemetry rollups & Alert config CRUD
    const histRes = await apiJson<Array<{ tsMinute: number }>>(
      baseUrl,
      '/api/stub/telemetry/history?range=6h'
    );
    assert.equal(histRes.status, 200);
    assert.ok(histRes.data.length >= 1, 'SQLite should persist at least 1 telemetry rollup point');

    const putAlert = await apiJson<StubAlertConfig>(baseUrl, '/api/stub/alert-config', {
      method: 'PUT',
      body: JSON.stringify({
        enabled: true,
        webhookUrl: 'https://example.com/hook',
        cooldownSec: 120,
        maxErrorRatePct: 15,
        maxBackpressureDrops: 50,
        maxThrottlePerMin: 200,
        alertOnSessionDrop: true,
      }),
    });
    assert.equal(putAlert.status, 200);
    const getAlert = await apiJson<StubAlertConfig>(baseUrl, '/api/stub/alert-config');
    assert.equal(getAlert.data.enabled, true);
    assert.equal(getAlert.data.cooldownSec, 120);

    // Disconnect idle pool cleanly
    await apiJson(baseUrl, '/api/channels/ch-mock-cmpp2/disconnect', { method: 'POST' });
  });
});
