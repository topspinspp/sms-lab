import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import type {
  LoadTestConfig,
  MockInboxItem,
  SingleSendResult,
  TestRunRecord,
} from '@sms-lab/shared';
import { SmsLabDatabase } from '../db/database.js';
import { DynamicRateLimiter } from '../engine/rate-limiter.js';
import { sendRunWebhookNotification } from '../engine/webhook.js';
import {
  createSmsLabApp,
  installDaemonSignalGuard,
  installGracefulShutdown,
} from '../index.js';
import { CmppClient } from '../protocols/cmpp/client.js';

function baseConfig(overrides: Partial<LoadTestConfig> = {}): LoadTestConfig {
  return {
    name: 'unit-cfg',
    channelIds: ['ch-mock-cmpp2'],
    loadMode: 'constant',
    targetQps: 50,
    stepStartQps: 10,
    stepIncrementQps: 20,
    stepIntervalSec: 5,
    stepMaxQps: 50,
    burstBaseQps: 15,
    burstPeakQps: 120,
    burstCycleSec: 10,
    burstPeakSec: 3,
    totalMessages: 50,
    durationSec: 10,
    connectionsPerChannel: 1,
    windowSize: 32,
    encodingMode: 'auto',
    udhMode: '6byte',
    phoneMode: 'sequence',
    phonePrefix: '1380013',
    phonePool: [],
    scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
    enableReportTracking: true,
    drainTimeoutSec: 2,
    normalizeCrlf: false,
    ...overrides,
  };
}

async function waitRunIdle(baseUrl: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
      running: boolean;
    };
    if (!act.running) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

describe('Resilience, Rate Curves, Multi-Protocol Batch, WebSocket & DB Migration', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 15000;
  const SGIP_CB_PORT = 23802;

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

  it('evaluates step/burst load profiles accurately and supports live dynamic QPS adjustment', async () => {
    const stepRl = new DynamicRateLimiter(baseConfig({ loadMode: 'step' }));
    assert.equal(stepRl.getTargetQps(0), 10);
    assert.equal(stepRl.getTargetQps(5100), 30);
    assert.equal(stepRl.getTargetQps(10100), 50);
    assert.equal(stepRl.getTargetQps(25000), 50); // capped at stepMaxQps

    const burstRl = new DynamicRateLimiter(baseConfig({ loadMode: 'burst' }));
    assert.equal(burstRl.getTargetQps(1000), 120); // inside peak (0..3s)
    assert.equal(burstRl.getTargetQps(3500), 15); // base (3..10s)
    assert.equal(burstRl.getTargetQps(11000), 120); // next cycle peak
    assert.equal(burstRl.getTargetQps(15000), 15); // next cycle base

    // Idle QPS adjustment must return 400
    const idleQps = await fetch(`${baseUrl}/api/load-tests/qps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetQps: 88 }),
    });
    assert.equal(idleQps.status, 400);

    // Start run, adjust QPS live, then stop
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        baseConfig({
          name: '动态调速与手动停止测试',
          targetQps: 20,
          durationSec: 10,
          enableReportTracking: false,
          drainTimeoutSec: 0,
        })
      ),
    });
    assert.equal(startRes.status, 201);
    const created = (await startRes.json()) as { id: string };

    const qpsRes = await fetch(`${baseUrl}/api/load-tests/qps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetQps: 88 }),
    });
    assert.equal(qpsRes.status, 200);
    const qpsBody = (await qpsRes.json()) as { ok: boolean; targetQps: number };
    assert.equal(qpsBody.ok, true);
    assert.equal(qpsBody.targetQps, 88);

    const activeRes = await fetch(`${baseUrl}/api/load-tests/active`);
    const active = (await activeRes.json()) as {
      running: boolean;
      latestSnapshot: { targetQps: number } | null;
    };
    assert.equal(active.running, true);
    assert.equal(active.latestSnapshot?.targetQps, 88);

    await new Promise((r) => setTimeout(r, 350));
    const stopRes = await fetch(`${baseUrl}/api/load-tests/stop`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    assert.equal(await waitRunIdle(baseUrl), true);

    const detail = (await (await fetch(`${baseUrl}/api/load-tests/${created.id}`)).json()) as {
      run: { status: string; summary?: { totalLogicalSent: number } };
    };
    assert.equal(detail.run.status, 'stopped');
    assert.ok((detail.run.summary?.totalLogicalSent ?? 0) > 0);
  });

  it('enforces sliding window backpressure and auto-reconnects after Mock gateway restart', async () => {
    const ch = appCtx.db.getChannel('ch-mock-cmpp2')!;
    const client = new CmppClient({
      ...ch,
      windowSize: 2,
      reconnectEnabled: true,
    });

    try {
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submitDelayMs: 35 }),
      });

      await client.connect();
      let maxInFlight = 0;
      const sampler = setInterval(() => {
        maxInFlight = Math.max(maxInFlight, client.getInFlight());
      }, 5);

      const submitOne = (idx: number) =>
        client.submit({
          destPhone: `1380013500${idx}`,
          srcId: ch.spId,
          serviceId: ch.serviceId,
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from(`win-test-${idx}`),
        });

      const acks = await Promise.all(Array.from({ length: 8 }, (_, i) => submitOne(i)));
      clearInterval(sampler);

      assert.ok(maxInFlight <= 2, `Sliding window exceeded: maxInFlight=${maxInFlight}`);
      assert.ok(acks.every((a) => a.result === 0));
      assert.equal(client.getInFlight(), 0);

      // Force server drop and restart -> client should auto-reconnect cleanly
      await appCtx.mockManager.stopProtocol('cmpp2');
      await new Promise((r) => setTimeout(r, 80));
      await appCtx.mockManager.startProtocol('cmpp2');

      let reconnected = false;
      for (let i = 0; i < 40; i++) {
        if (client.isConnected()) {
          reconnected = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(reconnected, true, 'CmppClient failed to auto-reconnect after mock restart');

      const postAck = await submitOne(9);
      assert.equal(postAck.result, 0);
    } finally {
      await client.disconnect().catch(() => {});
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submitDelayMs: 5 }),
      }).catch(() => {});
    }
  });

  it('tracks delivery report failures (REJECTD) and fails cleanly on unreachable gateway handshake', async () => {
    try {
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportFailRate: 1, reportErrorStat: 'REJECTD', reportDelayMs: 20 }),
      });

      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          baseConfig({
            name: '回执失败诊断验证',
            loadMode: 'fixed_count',
            totalMessages: 4,
            targetQps: 40,
            enableReportTracking: true,
            drainTimeoutSec: 2,
          })
        ),
      });
      assert.equal(startRes.status, 201);
      const run = (await startRes.json()) as { id: string };
      assert.equal(await waitRunIdle(baseUrl), true);

      const detail = (await (await fetch(`${baseUrl}/api/load-tests/${run.id}`)).json()) as {
        run: {
          summary?: {
            reportDeliveryRate: number;
            totalReportsFailed: number;
            errorCodes: Record<string, number>;
          };
          failedSamples?: Array<{ kind: string; code: string }>;
        };
      };
      assert.equal(detail.run.summary?.reportDeliveryRate, 0);
      assert.ok((detail.run.summary?.totalReportsFailed ?? 0) >= 4);
      assert.ok((detail.run.summary?.errorCodes['cmpp2:RPT_REJECTD'] ?? 0) >= 4);
      assert.ok(
        detail.run.failedSamples?.some(
          (f) => f.kind === 'report_failed' && f.code === 'REJECTD'
        )
      );

      // Unreachable port handshake must fail cleanly without throwing 500
      const deadChRes = await fetch(`${baseUrl}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '不可达测试通道',
          protocol: 'cmpp2',
          host: '127.0.0.1',
          port: 1,
          account: '999999',
          password: 'pw',
        }),
      });
      assert.equal(deadChRes.status, 201);
      const deadCh = (await deadChRes.json()) as { id: string };
      try {
        const testRes = await fetch(`${baseUrl}/api/channels/${deadCh.id}/test`, {
          method: 'POST',
        });
        assert.equal(testRes.status, 200);
        const testBody = (await testRes.json()) as { ok: boolean; message: string };
        assert.equal(testBody.ok, false);
        assert.ok(testBody.message.length > 0);
      } finally {
        await fetch(`${baseUrl}/api/channels/${deadCh.id}`, { method: 'DELETE' });
      }
    } finally {
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportFailRate: 0, reportErrorStat: 'UNDELIV', reportDelayMs: 60 }),
      }).catch(() => {});
    }
  });

  it('supports SGIP 1.2 and SMGP 3.0 multi-recipient batch + autoPrefix86 + extCode + GB18030 E2E', async () => {
    const targets = [
      { chId: 'ch-mock-sgip12', proto: 'sgip12' as const },
      { chId: 'ch-mock-smgp3', proto: 'smgp3' as const },
    ];

    for (const t of targets) {
      const orig = appCtx.db.getChannel(t.chId)!;
      try {
        await fetch(`${baseUrl}/api/channels/${t.chId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...orig, autoPrefix86: true, extCode: '666' }),
        });
        await fetch(`${baseUrl}/api/mock/inbox`, { method: 'DELETE' });

        const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            baseConfig({
              name: `${t.proto} 群发+86+扩展码`,
              channelIds: [t.chId],
              loadMode: 'fixed_count',
              totalMessages: 1,
              batchPhonesPerSubmit: 3,
              targetQps: 20,
              phoneMode: 'pool',
              phonePool: ['13900136001', '13900136002', '13900136003'],
              enableReportTracking: true,
              drainTimeoutSec: 2,
            })
          ),
        });
        assert.equal(startRes.status, 201);
        const run = (await startRes.json()) as { id: string };
        assert.equal(await waitRunIdle(baseUrl), true);

        const detail = (await (await fetch(`${baseUrl}/api/load-tests/${run.id}`)).json()) as {
          run: { summary?: { totalReportsDelivered: number } };
        };
        assert.ok(
          (detail.run.summary?.totalReportsDelivered ?? 0) >= 3,
          `Expected >=3 delivered reports on ${t.proto}, got ${detail.run.summary?.totalReportsDelivered}`
        );

        const inbox = (await (
          await fetch(`${baseUrl}/api/mock/inbox?protocol=${t.proto}`)
        ).json()) as MockInboxItem[];
        for (const p of ['8613900136001', '8613900136002', '8613900136003']) {
          const hit = inbox.find((item) => item.phone === p);
          assert.ok(hit, `Missing ${p} in ${t.proto} inbox`);
          assert.ok(hit.spId.endsWith('666'), `Expected extCode 666 on ${hit.spId}`);
        }
      } finally {
        appCtx.db.upsertChannel(orig);
      }
    }

    // GB18030 E2E send with rare CJK characters
    const gbRes = await fetch(`${baseUrl}/api/send-single`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId: 'ch-mock-cmpp3',
        phone: '13800138999',
        content: '【GB18030实发】生僻字核验：陶𠮷、张𠀀、王𪚥！',
        encodingMode: 'gb18030',
        udhMode: '6byte',
        waitReportMs: 2000,
      }),
    });
    assert.equal(gbRes.status, 200);
    const gbData = (await gbRes.json()) as SingleSendResult;
    assert.equal(gbData.success, true);
    assert.equal(gbData.exactMatch, true);
    assert.equal(gbData.segmentResults[0]?.reportStatus, 'DELIVRD');
  });

  it('streams all WebSocket event types and adapts DingTalk/WeCom/Feishu/Generic Webhook payloads', async () => {
    const receivedTypes = new Set<string>();
    const ws = new WebSocket(`ws://127.0.0.1:${appCtx.port}/ws`);
    const ws2 = new WebSocket(`ws://127.0.0.1:${appCtx.port}/ws`);

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      }),
      new Promise<void>((resolve, reject) => {
        ws2.once('open', () => resolve());
        ws2.once('error', reject);
      }),
    ]);

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString()) as { type: string };
        receivedTypes.add(parsed.type);
      } catch {
        // ignore
      }
    });

    try {
      // Abruptly terminate second WS client to verify server doesn't crash
      ws2.terminate();

      await fetch(`${baseUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: 'ch-mock-cmpp2',
          phone: '13800138777',
          content: 'WS 事件验证',
          encodingMode: 'auto',
          udhMode: '6byte',
          waitReportMs: 1000,
        }),
      });

      await fetch(`${baseUrl}/api/mock/cmpp2/push-mo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          srcPhone: '13800138777',
          destId: '10690001',
          content: 'TD WS MO',
        }),
      });

      await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          baseConfig({
            name: 'WS 实时指标验证',
            durationSec: 2,
            targetQps: 15,
            enableReportTracking: false,
            drainTimeoutSec: 0,
          })
        ),
      });
      assert.equal(await waitRunIdle(baseUrl), true);
      await new Promise((r) => setTimeout(r, 250));

      for (const expectedType of [
        'mock_inbox',
        'mo_message',
        'packet_batch',
        'run_state',
        'metrics_tick',
      ]) {
        assert.ok(
          receivedTypes.has(expectedType),
          `Missing WebSocket event type "${expectedType}"; got ${Array.from(receivedTypes).join(', ')}`
        );
      }
    } finally {
      ws.close();
      ws2.close();
    }

    // Multi-platform Webhook payload formatting & HTTP 500 fault tolerance
    const captured = new Map<string, Record<string, unknown>>();
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c.toString()));
      req.on('end', () => {
        const reqPath = req.url ?? '/';
        if (reqPath === '/fail-500') {
          res.writeHead(500);
          res.end('server error');
          return;
        }
        captured.set(reqPath, JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const hookPort = (srv.address() as { port: number }).port;

    const sampleRun: TestRunRecord = {
      id: 'run-hook-1',
      name: 'Webhook 适配测试',
      status: 'completed',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      config: baseConfig(),
    };

    try {
      await sendRunWebhookNotification(
        `http://127.0.0.1:${hookPort}/oapi.dingtalk.com/robot/send`,
        sampleRun
      );
      await sendRunWebhookNotification(
        `http://127.0.0.1:${hookPort}/qyapi.weixin.qq.com/cgi-bin/webhook/send`,
        sampleRun
      );
      await sendRunWebhookNotification(
        `http://127.0.0.1:${hookPort}/open.feishu.cn/open-apis/bot/v2/hook`,
        sampleRun
      );
      await sendRunWebhookNotification(`http://127.0.0.1:${hookPort}/generic`, sampleRun);
      await sendRunWebhookNotification(`http://127.0.0.1:${hookPort}/fail-500`, sampleRun);

      assert.equal(captured.get('/oapi.dingtalk.com/robot/send')?.msgtype, 'text');
      assert.equal(captured.get('/qyapi.weixin.qq.com/cgi-bin/webhook/send')?.msgtype, 'text');
      assert.equal(captured.get('/open.feishu.cn/open-apis/bot/v2/hook')?.msg_type, 'text');
      assert.equal(captured.get('/generic')?.event, 'load_test_finished');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('migrates legacy SQLite schema seamlessly and persists records across restarts', () => {
    const tmpFile = path.join(
      os.tmpdir(),
      `sms-lab-migration-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`
    );

    try {
      // 1. Seed a legacy SQLite DB missing auto_prefix_86, ext_code, failed_samples_json, and test_plans
      const rawDb = new DatabaseSync(tmpFile);
      rawDb.exec(`
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL,
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          account TEXT NOT NULL,
          password TEXT NOT NULL,
          sp_id TEXT NOT NULL,
          service_id TEXT NOT NULL,
          node_id INTEGER NOT NULL DEFAULT 3000000001,
          sgip_callback_host TEXT NOT NULL DEFAULT '127.0.0.1',
          sgip_callback_port INTEGER NOT NULL DEFAULT 8802,
          window_size INTEGER NOT NULL DEFAULT 32,
          heartbeat_interval_ms INTEGER NOT NULL DEFAULT 15000,
          reconnect_enabled INTEGER NOT NULL DEFAULT 1,
          is_builtin_mock INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE test_runs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          status TEXT NOT NULL,
          config_json TEXT NOT NULL,
          summary_json TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        INSERT INTO channels (id, name, protocol, host, port, account, password, sp_id, service_id, created_at, updated_at)
        VALUES ('ch-legacy', '旧版生产通道', 'cmpp3', '10.0.0.1', 7891, 'oldacc', 'oldpw', '10690099', 'OLD', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z');
      `);
      rawDb.close();

      // 2. Open with current SmsLabDatabase -> auto-migrates columns and preserves legacy data
      const db1 = new SmsLabDatabase(tmpFile);
      const legacyCh = db1.getChannel('ch-legacy');
      assert.ok(legacyCh);
      assert.equal(legacyCh.name, '旧版生产通道');
      assert.equal(legacyCh.autoPrefix86, false);
      assert.equal(legacyCh.extCode, '');

      db1.upsertPlan({
        id: 'plan-disk-1',
        name: '磁盘持久化方案',
        description: 'restart test',
        config: baseConfig(),
      });
      db1.insertTestRun({
        id: 'run-disk-1',
        name: '磁盘持久化报告',
        status: 'completed',
        config: baseConfig(),
        startedAt: '2026-12-01T00:00:00Z',
      });
      db1.updateTestRun('run-disk-1', 'completed', undefined, '2026-12-01T00:00:10Z', [
        {
          id: 'fs-1',
          timestamp: '2026-12-01T00:00:05Z',
          channelId: 'ch-legacy',
          channelName: '旧版生产通道',
          protocol: 'cmpp3',
          kind: 'submit_error',
          phone: '13800138000',
          code: '8',
          message: '流控',
        },
      ]);
      db1.close();

      // 3. Reopen and verify persistence
      const db2 = new SmsLabDatabase(tmpFile);
      assert.equal(db2.getPlan('plan-disk-1')?.name, '磁盘持久化方案');
      const runDetail = db2.getTestRunDetail('run-disk-1');
      assert.equal(runDetail?.run.failedSamples?.length, 1);
      assert.equal(runDetail?.run.failedSamples?.[0].code, '8');
      db2.close();

      // 4. Crash recovery marks stale running/draining runs as failed using last snapshot
      const db3 = new SmsLabDatabase(tmpFile);
      db3.insertTestRun({
        id: 'run-stale-crash',
        name: '模拟宕机遗留任务',
        status: 'running',
        config: baseConfig(),
        startedAt: '2026-12-01T01:00:00Z',
      });
      db3.appendRunSnapshot('run-stale-crash', {
        runId: 'run-stale-crash',
        status: 'running',
        elapsedMs: 3000,
        timestamp: '2026-12-01T01:00:03Z',
        targetQps: 50,
        pduTps: 45,
        logicalTps: 45,
        respTps: 45,
        reportTps: 40,
        totalLogicalSent: 120,
        totalPduSent: 120,
        totalPduSuccess: 118,
        totalPduFailed: 2,
        totalSubmitTimeout: 0,
        totalReportsReceived: 100,
        totalReportsDelivered: 100,
        totalReportsFailed: 0,
        pendingReports: 18,
        submitSuccessRate: 98.33,
        reportDeliveryRate: 100,
        submitLatency: { min: 1, avg: 4, p50: 3, p90: 6, p95: 7, p99: 9, max: 12 },
        reportLatency: { min: 5, avg: 10, p50: 9, p90: 14, p95: 16, p99: 18, max: 20 },
        errorCodes: { 'cmpp2:8': 2 },
        channelMetrics: [],
      });
      assert.equal(db3.recoverInterruptedRuns(), 1);
      const recoveredDetail = db3.getTestRunDetail('run-stale-crash');
      assert.equal(recoveredDetail?.run.status, 'failed');
      assert.equal(recoveredDetail?.run.summary?.status, 'failed');
      assert.equal(recoveredDetail?.run.summary?.totalLogicalSent, 120);
      assert.ok(recoveredDetail?.run.finishedAt);
      db3.close();
    } finally {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.rmSync(tmpFile + suffix, { force: true });
        } catch {
          // ignore
        }
      }
    }
  });

  it('exposes release version in /api/health and installs idempotent graceful shutdown hooks', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; version?: string };
    assert.equal(health.ok, true);
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
    ) as { version: string };
    assert.equal(health.version, pkg.version);

    const listeners: Record<string, Array<() => void>> = {};
    const exitCodes: Array<number | undefined> = [];
    let shutdownCalls = 0;

    installGracefulShutdown(
      async () => {
        shutdownCalls++;
      },
      {
        on(sig, fn) {
          listeners[sig] = listeners[sig] ?? [];
          listeners[sig].push(fn);
        },
        exit(code) {
          exitCodes.push(code);
        },
      },
      1000
    );

    assert.equal(listeners.SIGINT?.length, 1);
    assert.equal(listeners.SIGTERM?.length, 1);
    listeners.SIGINT[0]();
    listeners.SIGTERM[0](); // Second signal must be ignored idempotently
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownCalls, 1);
    assert.deepEqual(exitCodes, [0]);

    // Verify SIGHUP guard activates only for non-Windows daemon mode
    const hupListeners: Array<() => void> = [];
    const mockHupProc = {
      on(sig: 'SIGHUP', fn: () => void) {
        if (sig === 'SIGHUP') hupListeners.push(fn);
      },
    };
    assert.equal(installDaemonSignalGuard({}, mockHupProc, 'linux'), false);
    assert.equal(installDaemonSignalGuard({ SMS_LAB_DAEMON: '1' }, mockHupProc, 'win32'), false);
    assert.equal(installDaemonSignalGuard({ SMS_LAB_DAEMON: '1' }, mockHupProc, 'linux'), true);
    assert.equal(hupListeners.length, 1);
    hupListeners[0](); // Must not throw or exit
  });
});
