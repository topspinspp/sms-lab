import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { ChannelConfig, LoadTestConfig, TestRunRecord } from '@sms-lab/shared';
import { exportRunAsCsv, exportRunAsHtml } from '../api/report-exporter.js';
import { MetricsCollector } from '../engine/metrics.js';
import { DynamicRateLimiter } from '../engine/rate-limiter.js';
import { isValidWebhookUrl } from '../engine/webhook.js';
import { createSmsLabApp } from '../index.js';

function makeDummyChannel(): ChannelConfig {
  return {
    id: 'ch-test',
    name: 'Test CMPP2',
    protocol: 'cmpp2',
    host: '127.0.0.1',
    port: 7890,
    account: '100001',
    password: 'secret',
    spId: '10690001',
    serviceId: 'SMSLAB',
    nodeId: 3000000001,
    sgipCallbackHost: '127.0.0.1',
    sgipCallbackPort: 8802,
    windowSize: 64,
    heartbeatIntervalMs: 15000,
    reconnectEnabled: true,
    isBuiltinMock: false,
  };
}

function sendRawTcpFrame(port: number, payload: Buffer): Promise<void> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(payload);
    });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve();
    }, 300);
    sock.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    sock.on('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe('Security, Concurrency & Robustness Verification', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 13000;
  const SGIP_CB_PORT = 21802;

  before(async () => {
    appCtx = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: PORT_OFFSET,
      sgipCallbackPort: SGIP_CB_PORT,
    });
    baseUrl = `http://127.0.0.1:${appCtx.port}`;

    for (const ch of appCtx.db.listChannels()) {
      appCtx.db.upsertChannel({
        ...ch,
        port: ch.port + PORT_OFFSET,
        sgipCallbackPort: SGIP_CB_PORT,
      });
    }
  });

  after(async () => {
    await appCtx.shutdown();
  });

  it('prevents SLA false-positive circuit breaking while PDUs are in-flight and tracks multi-recipient pending reports', () => {
    const ch = makeDummyChannel();
    const metrics = new MetricsCollector('run-sla-inflight', [ch], {
      enabled: true,
      minSuccessRatePct: 95,
      maxP99LatencyMs: 500,
      maxConsecutiveFailures: 5,
      autoStopOnBreach: true,
    });

    for (let i = 0; i < 50; i++) {
      metrics.recordPduDispatched(ch.id);
    }
    for (let i = 0; i < 40; i++) {
      metrics.recordSubmitSuccess(ch.id, 'cmpp2', `msg-${i}`, 12, false);
    }

    const snap = metrics.snapshot(50, false);
    assert.equal(snap.submitSuccessRate, 100);
    assert.equal(snap.sla?.breached, false);
    assert.equal(snap.sla?.passed, true);

    metrics.recordSubmitSuccess(ch.id, 'cmpp2', 'batch-msg-1', 10, true, 3);
    assert.equal(metrics.getPendingReportCount(), 1);
    metrics.recordReport('cmpp2', ch.id, 'batch-msg-1', true, 'DELIVRD', '13800130001');
    assert.equal(metrics.getPendingReportCount(), 1);
    metrics.recordReport('cmpp2', ch.id, 'batch-msg-1', true, 'DELIVRD', '13800130002');
    assert.equal(metrics.getPendingReportCount(), 1);
    metrics.recordReport('cmpp2', ch.id, 'batch-msg-1', true, 'DELIVRD', '13800130003');
    assert.equal(metrics.getPendingReportCount(), 0);
  });

  it('clamps DynamicRateLimiter consumeExtra debt to avoid starvation stalls', () => {
    const cfg = {
      name: 'rate-test',
      channelIds: ['ch-test'],
      loadMode: 'constant',
      targetQps: 100,
      stepStartQps: 10,
      stepIncrementQps: 10,
      stepIntervalSec: 5,
      stepMaxQps: 100,
      burstBaseQps: 10,
      burstPeakQps: 100,
      burstCycleSec: 10,
      burstPeakSec: 2,
      totalMessages: 100,
      durationSec: 10,
      connectionsPerChannel: 1,
      windowSize: 32,
      encodingMode: 'auto',
      udhMode: '6byte',
      phoneMode: 'sequence',
      phonePrefix: '1380013',
      phonePool: [],
      scenarios: [],
      enableReportTracking: false,
      drainTimeoutSec: 0,
      normalizeCrlf: false,
    } satisfies LoadTestConfig;

    const rl = new DynamicRateLimiter(cfg);
    const hasMore = rl.consumeExtra(10_000, 0);
    assert.equal(hasMore, false);
    assert.equal(rl.tryAcquire(0, 10), 0);
  });

  it('neutralizes CSV formula injection and escapes HTML XSS including single quotes, SLA and failed samples', () => {
    const run: TestRunRecord = {
      id: 'run-sec-1',
      name: '=HYPERLINK("http://evil.example","<script>alert(\'xss\')</script>")',
      status: 'stopped',
      startedAt: '2026-12-01T00:00:00.000Z',
      finishedAt: '2026-12-01T00:00:05.000Z',
      config: {
        name: '=cmd|test',
        channelIds: ['ch-test'],
        loadMode: 'constant',
        targetQps: 10,
        stepStartQps: 10,
        stepIncrementQps: 10,
        stepIntervalSec: 5,
        stepMaxQps: 10,
        burstBaseQps: 10,
        burstPeakQps: 10,
        burstCycleSec: 10,
        burstPeakSec: 2,
        totalMessages: 10,
        durationSec: 5,
        connectionsPerChannel: 1,
        windowSize: 16,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1380013',
        phonePool: [],
        scenarios: [],
        enableReportTracking: false,
        drainTimeoutSec: 0,
        normalizeCrlf: false,
      },
      summary: {
        runId: 'run-sec-1',
        status: 'stopped',
        elapsedMs: 1000,
        timestamp: '2026-12-01T00:00:05.000Z',
        targetQps: 10,
        pduTps: 10,
        logicalTps: 10,
        respTps: 10,
        reportTps: 0,
        totalLogicalSent: 10,
        totalPduSent: 10,
        totalPduSuccess: 8,
        totalPduFailed: 2,
        totalSubmitTimeout: 0,
        totalReportsReceived: 0,
        totalReportsDelivered: 0,
        totalReportsFailed: 0,
        pendingReports: 0,
        submitSuccessRate: 80,
        reportDeliveryRate: 100,
        submitLatency: { min: 1, avg: 2, p50: 2, p90: 3, p95: 4, p99: 5, max: 6 },
        reportLatency: { min: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 },
        errorCodes: { 'cmpp2:<img onerror=1>': 2 },
        channelMetrics: [],
        sla: {
          enabled: true,
          passed: false,
          breached: true,
          circuitBroken: true,
          reasons: ['<script>bad()</script>'],
        },
      },
      failedSamples: [
        {
          id: 'f-1',
          timestamp: '2026-12-01T00:00:02.000Z',
          channelId: 'ch-test',
          channelName: 'Test',
          protocol: 'cmpp2',
          kind: 'submit_error',
          phone: '13800138000',
          code: '8',
          message: `<script>alert('fail')</script>`,
        },
      ],
    };

    const csv = exportRunAsCsv({ run, snapshots: [] });
    assert.ok(csv.includes(`"'=HYPERLINK`), 'CSV formula prefix must be neutralized');

    const html = exportRunAsHtml({ run, snapshots: [] });
    assert.ok(!html.includes('<script>'), 'HTML export must escape <script> tags');
    assert.ok(html.includes('&#39;xss&#39;'), 'HTML export must escape single quotes');
    assert.ok(html.includes('失败与异常回执样本明细'), 'HTML export should render failed samples');
    assert.ok(html.includes('SLA 结论'), 'HTML export should render SLA status');

    assert.equal(isValidWebhookUrl('https://oapi.dingtalk.com/robot/send?access_token=abc'), true);
    assert.equal(isValidWebhookUrl('http://127.0.0.1:8080/hook'), true);
    assert.equal(isValidWebhookUrl('file:///etc/passwd'), false);
    assert.equal(isValidWebhookUrl('javascript:alert(1)'), false);
    assert.equal(isValidWebhookUrl('not-a-url'), false);
  });

  it('enforces API validation, built-in deletion protection, JSON error handling, and safe query bounds', async () => {
    const badJsonRes = await fetch(`${baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken": ',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.text();
    assert.ok(!badJsonBody.includes('<pre>'));
    assert.ok(JSON.parse(badJsonBody).error);

    const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    assert.ok((await notFoundRes.json()).error);

    const delChRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2`, {
      method: 'DELETE',
    });
    assert.equal(delChRes.status, 400);

    const delTplRes = await fetch(`${baseUrl}/api/templates/tpl-normal-otp`, {
      method: 'DELETE',
    });
    assert.equal(delTplRes.status, 400);

    const badHookRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Webhook Test',
        channelIds: ['ch-mock-cmpp2'],
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
        webhookUrl: 'file:///etc/passwd',
      }),
    });
    assert.equal(badHookRes.status, 400);

    const emptySendRes = await fetch(`${baseUrl}/api/send-single`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId: 'ch-mock-cmpp2',
        phone: '13800138000',
        content: '',
      }),
    });
    assert.equal(emptySendRes.status, 400);

    const hugePreviewRes = await fetch(`${baseUrl}/api/codec/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: '中'.repeat(20_000),
        encodingMode: 'ucs2',
      }),
    });
    assert.equal(hugePreviewRes.status, 400);

    const badProtoRes = await fetch(`${baseUrl}/api/packets?protocol=invalid_proto`);
    assert.equal(badProtoRes.status, 400);

    const weirdLimitRes = await fetch(`${baseUrl}/api/packets?limit=notanumber`);
    assert.equal(weirdLimitRes.status, 200);
    assert.ok(Array.isArray(await weirdLimitRes.json()));

    const negLimitRes = await fetch(`${baseUrl}/api/packets?limit=-10`);
    assert.equal(negLimitRes.status, 200);
    assert.ok(Array.isArray(await negLimitRes.json()));
  });

  it('guards concurrent load-test start race and handles parallel SGIP handshakes without EADDRINUSE', async () => {
    const sgipChecks = await Promise.all(
      Array.from({ length: 4 }, () =>
        fetch(`${baseUrl}/api/channels/ch-mock-sgip12/test`, { method: 'POST' }).then((r) =>
          r.json()
        )
      )
    );
    for (const res of sgipChecks as Array<{ ok: boolean; message: string }>) {
      assert.equal(res.ok, true, `Concurrent SGIP handshake failed: ${res.message}`);
    }

    const payload = JSON.stringify({
      name: '并发启动互斥测试',
      channelIds: ['ch-mock-cmpp2'],
      loadMode: 'fixed_count',
      totalMessages: 5,
      targetQps: 20,
      durationSec: 3,
      connectionsPerChannel: 1,
      windowSize: 16,
      scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      enableReportTracking: false,
      drainTimeoutSec: 0,
    });
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      }),
      fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 400], `Expected [201, 400], got ${JSON.stringify(statuses)}`);

    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
        running: boolean;
      };
      if (!act.running) break;
    }
  });

  it('survives malformed/DoS TCP length-prefix frames on CMPP, SGIP, and SMGP Mock gateways', async () => {
    const zeroLenFrame = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const hugeLenFrame = Buffer.from([0x7f, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01]);

    const targets = [
      { chId: 'ch-mock-cmpp2', port: 7890 + PORT_OFFSET },
      { chId: 'ch-mock-sgip12', port: 8801 + PORT_OFFSET },
      { chId: 'ch-mock-smgp3', port: 8890 + PORT_OFFSET },
    ];

    for (const t of targets) {
      await sendRawTcpFrame(t.port, zeroLenFrame);
      await sendRawTcpFrame(t.port, hugeLenFrame);

      const chk = (await (
        await fetch(`${baseUrl}/api/channels/${t.chId}/test`, { method: 'POST' })
      ).json()) as { ok: boolean; message: string };
      assert.equal(chk.ok, true, `${t.chId} unhealthy after malformed TCP frames: ${chk.message}`);
    }
  });
});
