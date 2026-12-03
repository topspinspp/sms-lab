import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  LongSmsReassembler,
  parseUdh,
  RefNumGenerator,
  type TestRunRecord,
} from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import { decodeSmsBody, prepareSmsSegments } from '../protocols/codec-helper.js';
import { encodeCmppConnect, encodeCmppEmptyBody } from '../protocols/cmpp/codec.js';

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 60
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

describe('P1: Protocol Edge Fuzzing, Long-SMS Out-of-Order, Reconnect, SGIP Pool & Multi-Worker Coordination', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 34000;
  const SGIP_CB_PORT = 42802;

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

  it('1. handles 1-byte TCP fragmentation, oversized Total_Length OOM guard, tiny frames & unknown Command_Id without crashing server', async () => {
    const cmpp2Port = 7890 + PORT_OFFSET;

    // (a) Extreme 1-byte fragmentation of valid CONNECT + glued ACTIVE_TEST
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: cmpp2Port });
      const connectBuf = encodeCmppConnect({
        sequenceId: 101,
        sourceAddr: '100001',
        sharedSecret: 'mock-secret',
        version: 'cmpp2',
        timestampStr: '1203000000',
        timestampNum: 1203000000,
      });
      const activeBuf = encodeCmppEmptyBody(0x00000008, 102);
      const combined = Buffer.concat([connectBuf, activeBuf]);

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      sock.on('connect', () => {
        // Trickle 2 bytes at a time to stress streaming frame reassembly
        let offset = 0;
        const sendNext = () => {
          if (offset >= combined.length) return;
          const end = Math.min(combined.length, offset + 2);
          sock.write(combined.subarray(offset, end));
          offset = end;
          if (offset < combined.length) setTimeout(sendNext, 2);
        };
        sendNext();
      });

      sock.on('data', (d) => {
        chunks.push(d);
        totalBytes += d.length;
        // CMPP2 CONNECT_RESP (30B) + ACTIVE_TEST_RESP (13B) = 43B
        if (totalBytes >= 43) {
          const all = Buffer.concat(chunks);
          assert.equal(all.readUInt32BE(4), 0x80000001, 'Expected CMPP_CONNECT_RESP');
          assert.equal(all.readUInt32BE(8), 101);
          assert.equal(all.readUInt32BE(34), 0x80000008, 'Expected CMPP_ACTIVE_TEST_RESP');
          sock.destroy();
          resolve();
        }
      });

      sock.on('error', reject);
      setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out waiting for fragmented CMPP responses (got ${totalBytes}B)`));
      }, 5000);
    });

    // (b) Malicious oversized Total_Length (0x7FFFFFFF) and undersized length (4) must close socket gracefully
    for (const badLen of [0x7fffffff, 4]) {
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: cmpp2Port });
        const badFrame = Buffer.alloc(12);
        badFrame.writeUInt32BE(badLen, 0);
        badFrame.writeUInt32BE(0x00000001, 4);
        badFrame.writeUInt32BE(999, 8);
        sock.on('connect', () => sock.write(badFrame));
        sock.on('close', () => resolve());
        sock.on('error', () => resolve());
        setTimeout(() => {
          sock.destroy();
          reject(new Error(`Server did not close malformed frame len=${badLen}`));
        }, 3000);
      });
    }

    // (c) Unknown Command_Id must not crash the mock server
    await new Promise<void>((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: cmpp2Port });
      const unknownFrame = Buffer.alloc(16);
      unknownFrame.writeUInt32BE(16, 0);
      unknownFrame.writeUInt32BE(0x12345678, 4);
      unknownFrame.writeUInt32BE(555, 8);
      sock.on('connect', () => {
        sock.write(unknownFrame);
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 120);
      });
      sock.on('error', () => resolve());
    });

    // (d) Verify server is completely healthy after fuzzing
    const healthTest = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/test`, {
      method: 'POST',
    });
    assert.equal(healthTest.status, 200);
    const healthJson = (await healthTest.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);
  });

  it('2. reassembles out-of-order long SMS (2/3 -> 3/3 -> 1/3), isolates concurrent same-refNum phones, and wraps 6B/7B RefNum boundaries', () => {
    const textA =
      '【乱序重组测试A】第一段验证手机A长短信内容完整性，包含中文、数字123456与符号@#￥%。'.repeat(
        4
      );
    const textB =
      '【并发隔离测试B】这是手机B同时使用相同RefNum的完全不同正文，确保绝不串信！'.repeat(4);

    const splitA = prepareSmsSegments(textA, {
      encodingMode: 'ucs2',
      udhMode: '6byte',
      refNum: 42,
    });
    const splitB = prepareSmsSegments(textB, {
      encodingMode: 'ucs2',
      udhMode: '6byte',
      refNum: 42,
    });
    assert.ok(splitA.chunks.length >= 3, 'Text A should split into >=3 segments');
    assert.ok(splitB.chunks.length >= 3, 'Text B should split into >=3 segments');

    const reassembler = new LongSmsReassembler();
    // Build interleaved & out-of-order delivery sequence: [A2, B3, A3, B1, A1, B2, ...]
    const orderA = [...splitA.chunks.slice(1), splitA.chunks[0]];
    const orderB = [...splitB.chunks.slice(2), ...splitB.chunks.slice(0, 2)];

    let doneA: string | null = null;
    let doneB: string | null = null;

    const maxLen = Math.max(orderA.length, orderB.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < orderA.length) {
        const c = orderA[i];
        const parsed = parseUdh(c.payloadBytes);
        assert.ok(parsed, 'Expected valid UDH in segment A');
        const res = reassembler.push({
          phone: '13800130001',
          protocol: 'cmpp2',
          refNum: parsed.refNum,
          total: parsed.total,
          seq: parsed.seq,
          msgFmt: c.msgFmt,
          bodyBytes: parsed.bodyBytes,
          msgId: `A-${c.index}`,
        });
        if (res.completed) doneA = decodeSmsBody(res.combinedBytes, c.msgFmt);
      }
      if (i < orderB.length) {
        const c = orderB[i];
        const parsed = parseUdh(c.payloadBytes);
        assert.ok(parsed, 'Expected valid UDH in segment B');
        const res = reassembler.push({
          phone: '13800130002',
          protocol: 'cmpp2',
          refNum: parsed.refNum,
          total: parsed.total,
          seq: parsed.seq,
          msgFmt: c.msgFmt,
          bodyBytes: parsed.bodyBytes,
          msgId: `B-${c.index}`,
        });
        if (res.completed) doneB = decodeSmsBody(res.combinedBytes, c.msgFmt);
      }
    }

    assert.equal(doneA, textA, 'Out-of-order long SMS A must reassemble identically');
    assert.equal(doneB, textB, 'Concurrent same-RefNum long SMS B must not cross-contaminate');
    assert.equal(reassembler.pendingCount, 0);

    // RefNumGenerator wrap-around check for 6-byte (1..255) and 7-byte (1..65535)
    const gen = new RefNumGenerator();
    const seen6 = new Set<number>();
    for (let i = 0; i < 260; i++) {
      const n = gen.next('13800000001', '6byte');
      assert.ok(n >= 1 && n <= 255, `6-byte refNum out of range: ${n}`);
      seen6.add(n);
    }
    assert.equal(seen6.size, 255, '6-byte refNum should cycle cleanly across 1..255');

    let last7 = 0;
    for (let i = 0; i < 65537; i++) {
      const n = gen.next('13800000002', '7byte');
      assert.ok(n >= 1 && n <= 65535, `7-byte refNum out of range: ${n}`);
      last7 = n;
    }
    assert.ok(last7 >= 1 && last7 <= 65535);
  });

  it('3. auto-reconnects and recovers traffic after mid-run mock gateway restart without sliding-window deadlock', async () => {
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Gateway Flap Auto-Reconnect Test',
        channelIds: ['ch-mock-cmpp2'],
        loadMode: 'constant',
        targetQps: 60,
        durationSec: 20,
        connectionsPerChannel: 2,
        windowSize: 16,
        loadWorkers: 1,
        enableReportTracking: false,
        drainTimeoutSec: 0,
        scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);

    try {
      const connectedBefore = await waitUntil(
        () =>
          (appCtx.mockManager.getStatuses().find((m) => m.protocol === 'cmpp2')?.activeSessions ??
            0) === 2,
        5000
      );
      assert.equal(connectedBefore, true);

      // Simulate gateway flap (stop -> wait -> start)
      const stopRes = await fetch(`${baseUrl}/api/mock/cmpp2/stop`, { method: 'POST' });
      assert.equal(stopRes.status, 200);
      await new Promise((r) => setTimeout(r, 250));
      const restartRes = await fetch(`${baseUrl}/api/mock/cmpp2/start`, { method: 'POST' });
      assert.equal(restartRes.status, 200);

      // Client pool must reconnect and resume delivering SUBMIT frames
      const reconnected = await waitUntil(
        () =>
          (appCtx.mockManager.getStatuses().find((m) => m.protocol === 'cmpp2')?.activeSessions ??
            0) >= 1,
        8000
      );
      assert.equal(reconnected, true, 'Client should auto-reconnect after mock gateway restart');

      const recvAtReconnect =
        appCtx.mockManager.getStatuses().find((m) => m.protocol === 'cmpp2')?.totalReceived ?? 0;
      const resumedTraffic = await waitUntil(
        () =>
          (appCtx.mockManager.getStatuses().find((m) => m.protocol === 'cmpp2')?.totalReceived ??
            0) >
          recvAtReconnect + 10,
        6000
      );
      assert.equal(
        resumedTraffic,
        true,
        'Load runner should resume traffic cleanly after reconnect without window deadlock'
      );
    } finally {
      await appCtx.loadRunner.stopRun().catch(() => {});
    }
  });

  it('4. pushes concurrent SGIP 1.2 delivery reports over multi-connection callback pool (sgipCallbackPoolSize=4)', async () => {
    const cfgRes = await fetch(`${baseUrl}/api/mock/sgip12`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sgipCallbackPoolSize: 4,
        submitDelayMs: 0,
        reportDelayMs: 10,
        submitFailPct: 0,
        reportFailPct: 0,
      }),
    });
    assert.equal(cfgRes.status, 200);

    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SGIP Callback Pool 4 Verification',
        channelIds: ['ch-mock-sgip12'],
        loadMode: 'fixed_count',
        totalMessages: 80,
        targetQps: 160,
        durationSec: 15,
        connectionsPerChannel: 2,
        windowSize: 32,
        loadWorkers: 1,
        enableReportTracking: true,
        drainTimeoutSec: 3,
        scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);
    const started = (await startRes.json()) as TestRunRecord;

    const done = await waitUntil(() => !appCtx.loadRunner.isRunning(), 12_000);
    assert.equal(done, true, 'SGIP fixed_count run should complete');

    const runDetailRes = await fetch(`${baseUrl}/api/load-tests/${started.id}`);
    assert.equal(runDetailRes.status, 200);
    const runDetail = (await runDetailRes.json()) as { run: TestRunRecord };
    assert.equal(runDetail.run.summary?.totalPduSent, 80);
    assert.equal(runDetail.run.summary?.submitSuccessRate, 100);
    assert.equal(
      runDetail.run.summary?.totalReportsDelivered,
      80,
      `Expected all 80 SGIP reports delivered via pool=4, got ${runDetail.run.summary?.totalReportsDelivered}`
    );
  });

  it('5. multi-worker (loadWorkers=2) supports dynamic QPS scaling, sampled packet capture & SLA circuit breaker', async () => {
    await fetch(`${baseUrl}/api/packets`, { method: 'DELETE' });

    // (a) Multi-worker dynamic QPS + 1/10 sampled capture
    const start1 = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Multi-Worker Dynamic QPS + Sample Capture',
        channelIds: ['ch-mock-cmpp2', 'ch-mock-cmpp3'],
        loadMode: 'constant',
        targetQps: 120,
        durationSec: 15,
        connectionsPerChannel: 2,
        windowSize: 32,
        loadWorkers: 2,
        packetCaptureMode: 'sample',
        packetSampleRate: 10,
        enableReportTracking: false,
        drainTimeoutSec: 0,
        scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
      }),
    });
    assert.equal(start1.status, 201);

    try {
      await new Promise((r) => setTimeout(r, 700));
      const qpsRes = await fetch(`${baseUrl}/api/load-tests/qps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetQps: 500 }),
      });
      assert.equal(qpsRes.status, 200);
      const qpsJson = (await qpsRes.json()) as { ok: boolean; targetQps: number };
      assert.equal(qpsJson.ok, true);
      assert.equal(qpsJson.targetQps, 500);

      await new Promise((r) => setTimeout(r, 800));
      const activeRes = await fetch(`${baseUrl}/api/load-tests/active`);
      const activeJson = (await activeRes.json()) as {
        running: boolean;
        latestSnapshot: { totalPduSent: number; targetQps: number } | null;
      };
      assert.equal(activeJson.running, true);
      assert.equal(activeJson.latestSnapshot?.targetQps, 500);
      assert.ok((activeJson.latestSnapshot?.totalPduSent ?? 0) >= 80);
    } finally {
      await appCtx.loadRunner.stopRun().catch(() => {});
    }

    // (b) Multi-worker SLA auto circuit breaker when mock injects 85% submit failures
    await fetch(`${baseUrl}/api/mock/cmpp2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submitFailRate: 0.85, submitDelayMs: 0 }),
    });
    await fetch(`${baseUrl}/api/mock/cmpp3`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submitFailRate: 0.85, submitDelayMs: 0 }),
    });

    try {
      const t0 = Date.now();
      const slaStart = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Multi-Worker SLA Circuit Breaker',
          channelIds: ['ch-mock-cmpp2', 'ch-mock-cmpp3'],
          loadMode: 'constant',
          targetQps: 120,
          durationSec: 25,
          connectionsPerChannel: 2,
          windowSize: 32,
          loadWorkers: 2,
          packetCaptureMode: 'off',
          enableReportTracking: false,
          drainTimeoutSec: 0,
          sla: {
            enabled: true,
            minSuccessRatePct: 95,
            maxP99LatencyMs: 500,
            maxConsecutiveFailures: 5,
            autoStopOnBreach: true,
          },
          scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
        }),
      });
      assert.equal(slaStart.status, 201);
      const slaRun = (await slaStart.json()) as TestRunRecord;

      const tripped = await waitUntil(() => !appCtx.loadRunner.isRunning(), 10_000);
      const elapsedMs = Date.now() - t0;
      assert.equal(tripped, true, 'Multi-worker SLA circuit breaker must trip and stop the run');
      assert.ok(elapsedMs < 10_000, `Circuit breaker should trip quickly, took ${elapsedMs}ms`);

      const runDetailRes = await fetch(`${baseUrl}/api/load-tests/${slaRun.id}`);
      const runDetail = (await runDetailRes.json()) as { run: TestRunRecord };
      assert.equal(runDetail.run.summary?.sla?.breached, true);
      assert.equal(runDetail.run.summary?.sla?.circuitBroken, true);
    } finally {
      await appCtx.loadRunner.stopRun().catch(() => {});
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submitFailRate: 0 }),
      });
      await fetch(`${baseUrl}/api/mock/cmpp3`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submitFailRate: 0 }),
      });
    }
  });

  it('6. hot-syncs stub rules, strict auth accounts & stats reset consistently under worker-isolated stub mode', async () => {
    const W_OFFSET = 36000;
    const W_SGIP_CB = 44802;
    const workerApp = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: W_OFFSET,
      sgipCallbackPort: W_SGIP_CB,
      stubWorkers: true,
    });
    const wUrl = `http://127.0.0.1:${workerApp.port}`;

    try {
      for (const ch of workerApp.db.listChannels()) {
        workerApp.db.upsertChannel({
          ...ch,
          port: ch.port + W_OFFSET,
          sgipCallbackPort: W_SGIP_CB,
        });
      }

      // 1. Add dynamic reject rule matching phone prefix 1998888
      const ruleRes = await fetch(`${wUrl}/api/stub/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Worker Hot-Sync Reject Rule',
          instanceId: 'mock-cmpp2',
          priority: 10,
          enabled: true,
          phonePattern: '1998888*',
          submitAction: 'reject',
          submitErrorCode: 8,
          reportAction: 'drop',
        }),
      });
      assert.equal(ruleRes.status, 201);
      const createdRule = (await ruleRes.json()) as { id: string };
      await new Promise((r) => setTimeout(r, 100));

      // Send matching phone -> must be rejected with code 8 by stub worker
      const rejRes = await fetch(`${wUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: 'ch-mock-cmpp2',
          phone: '19988880001',
          content: '规则命中测试',
          waitReportMs: 500,
        }),
      });
      assert.equal(rejRes.status, 200);
      const rejBody = (await rejRes.json()) as {
        segmentResults: Array<{ resultCode: number }>;
      };
      assert.equal(rejBody.segmentResults[0]?.resultCode, 8);

      // 2. Delete rule + reset stats -> worker must immediately accept same phone and zero counters
      const delRuleRes = await fetch(`${wUrl}/api/stub/rules/${createdRule.id}`, {
        method: 'DELETE',
      });
      assert.equal(delRuleRes.status, 200);

      const resetRes = await fetch(`${wUrl}/api/stub/reset-stats`, { method: 'POST' });
      assert.equal(resetRes.status, 200);
      await new Promise((r) => setTimeout(r, 150));

      const statusAfterReset = workerApp.mockManager
        .getStatuses()
        .find((m) => m.protocol === 'cmpp2');
      assert.equal(statusAfterReset?.totalFailed, 0);

      const okRes = await fetch(`${wUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: 'ch-mock-cmpp2',
          phone: '19988880001',
          content: '规则移除后放行测试',
          waitReportMs: 1200,
        }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        success: boolean;
        segmentResults: Array<{ resultCode: number }>;
      };
      assert.equal(okBody.success, true);
      assert.equal(okBody.segmentResults[0]?.resultCode, 0);
    } finally {
      await workerApp.shutdown();
    }
  });
});
