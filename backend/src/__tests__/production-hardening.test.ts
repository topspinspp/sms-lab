import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import type { AuditLogEntry, TestRunRecord } from '@sms-lab/shared';
import { SmsLabDatabase } from '../db/database.js';
import { createSmsLabApp } from '../index.js';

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

describe('Production Hardening: Per-Channel Connections, Weighted Dispatch, Auth Token, Audit Logs & SQLite Retention', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 40000;
  const SGIP_CB_PORT = 48802;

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

  it('1. respects per-channel configured connections (6 vs 2) and dispatches traffic proportionally (3:1) via by_connections mode', async () => {
    const cmpp2 = appCtx.db.getChannel('ch-mock-cmpp2')!;
    const smgp3 = appCtx.db.getChannel('ch-mock-smgp3')!;
    appCtx.db.upsertChannel({ ...cmpp2, connections: 6 });
    appCtx.db.upsertChannel({ ...smgp3, connections: 2 });

    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Per-Channel Connections & Proportional Dispatch (6:2)',
        channelIds: ['ch-mock-cmpp2', 'ch-mock-smgp3'],
        loadMode: 'fixed_count',
        totalMessages: 80,
        targetQps: 160,
        durationSec: 15,
        connectionsPerChannel: 1, // ignored when useChannelConnections=true
        useChannelConnections: true,
        channelDispatchMode: 'by_connections',
        windowSize: 32,
        loadWorkers: 1,
        enableReportTracking: false,
        drainTimeoutSec: 0,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);
    const run = (await startRes.json()) as TestRunRecord;

    const done = await waitUntil(() => !appCtx.loadRunner.isRunning(), 10_000);
    assert.equal(done, true);

    const detailRes = await fetch(`${baseUrl}/api/load-tests/${run.id}`);
    const detail = (await detailRes.json()) as { run: TestRunRecord };
    const chMetrics = detail.run.summary?.channelMetrics ?? [];
    const mCmpp2 = chMetrics.find((m) => m.channelId === 'ch-mock-cmpp2');
    const mSmgp3 = chMetrics.find((m) => m.channelId === 'ch-mock-smgp3');

    assert.equal(mCmpp2?.pduSent, 60, `Expected CMPP2 (6 conns) to send 60/80, got ${mCmpp2?.pduSent}`);
    assert.equal(mSmgp3?.pduSent, 20, `Expected SMGP3 (2 conns) to send 20/80, got ${mSmgp3?.pduSent}`);
  });

  it('2. dispatches traffic accurately by custom channelWeights (7:3) under weighted mode', async () => {
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Custom Weighted Dispatch (7:3)',
        channelIds: ['ch-mock-cmpp2', 'ch-mock-smgp3'],
        loadMode: 'fixed_count',
        totalMessages: 100,
        targetQps: 200,
        durationSec: 15,
        connectionsPerChannel: 2,
        useChannelConnections: false,
        channelDispatchMode: 'weighted',
        channelWeights: {
          'ch-mock-cmpp2': 7,
          'ch-mock-smgp3': 3,
        },
        windowSize: 32,
        loadWorkers: 1,
        enableReportTracking: false,
        drainTimeoutSec: 0,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);
    const run = (await startRes.json()) as TestRunRecord;

    const done = await waitUntil(() => !appCtx.loadRunner.isRunning(), 10_000);
    assert.equal(done, true);

    const detailRes = await fetch(`${baseUrl}/api/load-tests/${run.id}`);
    const detail = (await detailRes.json()) as { run: TestRunRecord };
    const chMetrics = detail.run.summary?.channelMetrics ?? [];
    const mCmpp2 = chMetrics.find((m) => m.channelId === 'ch-mock-cmpp2');
    const mSmgp3 = chMetrics.find((m) => m.channelId === 'ch-mock-smgp3');

    assert.equal(mCmpp2?.pduSent, 70, `Expected CMPP2 (weight 7) to send 70/100, got ${mCmpp2?.pduSent}`);
    assert.equal(mSmgp3?.pduSent, 30, `Expected SMGP3 (weight 3) to send 30/100, got ${mSmgp3?.pduSent}`);
  });

  it('3. enforces optional SMS_LAB_AUTH_TOKEN across REST API and WebSocket while keeping /health & /auth/status open', async () => {
    const SECRET = 'sms-lab-guard-secret-2026';
    const authApp = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 42000,
      sgipCallbackPort: 50802,
      stubWorkers: false,
      authToken: SECRET,
    });
    const authUrl = `http://127.0.0.1:${authApp.port}`;

    try {
      // Health & auth status remain accessible without token
      const healthRes = await fetch(`${authUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).mockGateways, undefined);
      const privateHealth = await fetch(authUrl + '/api/health', {headers:{Authorization:'Bearer '+SECRET}});
      assert.ok(Array.isArray((await privateHealth.json()).mockGateways));

      const statusAnon = (await (await fetch(`${authUrl}/api/auth/status`)).json()) as {
        authRequired: boolean;
        authenticated: boolean;
      };
      assert.equal(statusAnon.authRequired, true);
      assert.equal(statusAnon.authenticated, false);

      // Protected REST routes & /metrics reject missing or wrong token with 401
      const unauthChannels = await fetch(`${authUrl}/api/channels`);
      assert.equal(unauthChannels.status, 401);

      const unauthMetrics = await fetch(`${authUrl}/metrics`);
      assert.equal(unauthMetrics.status, 401);

      const badTokenChannels = await fetch(`${authUrl}/api/channels`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(badTokenChannels.status, 401);

      // Valid Bearer token succeeds on both REST API and /metrics
      const okChannels = await fetch(`${authUrl}/api/channels`, {
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      assert.equal(okChannels.status, 200);

      const okMetrics = await fetch(`${authUrl}/metrics`, {
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      assert.equal(okMetrics.status, 200);
      assert.ok((await okMetrics.text()).includes('sms_lab_loadtest_running'));

      const statusAuthed = (await (
        await fetch(`${authUrl}/api/auth/status`, {
          headers: { Authorization: `Bearer ${SECRET}` },
        })
      ).json()) as { authRequired: boolean; authenticated: boolean };
      assert.equal(statusAuthed.authenticated, true);

      // WebSocket without token must close with code 4401
      const closedCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${authApp.port}/ws`);
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {});
        setTimeout(() => reject(new Error('WS unauth close timed out')), 3000);
      });
      assert.equal(closedCode, 4401);

      // WebSocket with valid ?token= receives hello frame
      const helloMsg = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${authApp.port}/ws?token=${encodeURIComponent(SECRET)}`
        );
        ws.on('message', (data) => {
          const txt = data.toString();
          ws.close();
          resolve(txt);
        });
        ws.on('error', reject);
        setTimeout(() => reject(new Error('WS authed hello timed out')), 3000);
      });
      assert.ok(helloMsg.includes('"type":"hello"'));
      for (const value of ['incorrect', SECRET]) {
        const result = await new Promise<string>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${authApp.port}/ws`, 'sms-lab.auth.v1');
          const timer = setTimeout(() => { ws.terminate(); reject(Error('auth timeout')); }, 3000);
          ws.on('open', () => ws.send(value));
          ws.once('message', data => { resolve(JSON.parse(data.toString()).type); ws.close(); });
          ws.once('close', code => { clearTimeout(timer); resolve(String(code)); });
          ws.once('error', reject);
        });
        assert.equal(result, value === SECRET ? 'hello' : '4401');
      }
    } finally {
      await authApp.shutdown();
    }
  });

  it('4. records structured operational audit logs for bind-host, channel toggle & rule creation', async () => {
    const disRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disRes.status, 200);

    const enRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enRes.status, 200);

    const ruleRes = await fetch(`${baseUrl}/api/stub/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Audit Test Rule',
        instanceId: 'mock-cmpp2',
        priority: 50,
        enabled: true,
        phonePattern: '1999999*',
        submitAction: 'reject',
        submitErrorCode: 8,
        reportAction: 'drop',
      }),
    });
    assert.equal(ruleRes.status, 201);

    const bindRes = await fetch(`${baseUrl}/api/stub/bind-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: '127.0.0.1' }),
    });
    assert.equal(bindRes.status, 200);

    const auditRes = await fetch(`${baseUrl}/api/audit-logs?limit=20`);
    assert.equal(auditRes.status, 200);
    const logs = (await auditRes.json()) as AuditLogEntry[];
    const actions = logs.map((l) => l.action);

    assert.ok(actions.includes('stub.bind_host'), 'Audit log should record stub.bind_host');
    assert.ok(actions.includes('stub.rule.create'), 'Audit log should record stub.rule.create');
    assert.ok(actions.includes('channel.disable'), 'Audit log should record channel.disable');
    assert.ok(actions.includes('channel.enable'), 'Audit log should record channel.enable');
    assert.equal(logs[0].action, 'stub.bind_host');
    assert.equal(logs[0].detail.host, '127.0.0.1');
  });

  it('5. prunes oldest test runs and cascades snapshot cleanup via pruneOldTestRuns()', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-lab-retention-'));
    const dbFile = path.join(tmpDir, 'retention.sqlite');
    try {
      const db = new SmsLabDatabase(dbFile);
      for (let i = 1; i <= 6; i++) {
        const id = `run-ret-${i}`;
        const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        db.insertTestRun({
          id,
          name: `Retention Run ${i}`,
          status: 'completed',
          config: {
            name: `Retention Run ${i}`,
            channelIds: ['ch-mock-cmpp2'],
            loadMode: 'constant',
            targetQps: 10,
            stepStartQps: 10,
            stepIncrementQps: 10,
            stepIntervalSec: 5,
            stepMaxQps: 50,
            burstBaseQps: 10,
            burstPeakQps: 50,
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
            scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
            enableReportTracking: false,
            drainTimeoutSec: 0,
            normalizeCrlf: false,
          },
          startedAt,
        });
        db.appendRunSnapshot(id, {
          runId: id,
          timestamp: startedAt,
          elapsedMs: 1000,
          status: 'completed',
          targetQps: 10,
          logicalTps: 10,
          pduTps: 10,
          respTps: 10,
          reportTps: 0,
          totalLogicalSent: 10,
          totalPduSent: 10,
          totalPduSuccess: 10,
          totalPduFailed: 0,
          totalSubmitTimeout: 0,
          totalReportsReceived: 0,
          totalReportsDelivered: 0,
          totalReportsFailed: 0,
          pendingReports: 0,
          submitSuccessRate: 100,
          reportDeliveryRate: 100,
          submitLatency: { min: 1, max: 5, avg: 2, p50: 2, p90: 3, p95: 4, p99: 5 },
          reportLatency: { min: 0, max: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0 },
          errorCodes: {},
          channelMetrics: [],
        });
      }

      const pruned = db.pruneOldTestRuns(3);
      assert.equal(pruned, 3, 'Should prune 3 oldest runs when retaining latest 3');
      const remaining = db.listTestRuns(20);
      assert.equal(remaining.length, 3);
      assert.deepEqual(
        remaining.map((r) => r.id),
        ['run-ret-6', 'run-ret-5', 'run-ret-4']
      );
      assert.equal(db.getTestRunDetail('run-ret-1'), undefined);
      assert.equal(db.getTestRunDetail('run-ret-6')?.snapshots.length, 1);
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. preserves weighted traffic ratio under multi-worker (loadWorkers=2) even when connection counts are inverted (4 conns weight=1 vs 1 conn weight=4)', async () => {
    const cmpp2 = appCtx.db.getChannel('ch-mock-cmpp2')!;
    const smgp3 = appCtx.db.getChannel('ch-mock-smgp3')!;
    appCtx.db.upsertChannel({ ...cmpp2, connections: 4, enabled: true });
    appCtx.db.upsertChannel({ ...smgp3, connections: 1, enabled: true });

    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Multi-Worker Inverted Conns Weighted Dispatch (1:4)',
        channelIds: ['ch-mock-cmpp2', 'ch-mock-smgp3'],
        loadMode: 'fixed_count',
        totalMessages: 100,
        targetQps: 200,
        durationSec: 15,
        connectionsPerChannel: 1,
        useChannelConnections: true,
        channelDispatchMode: 'weighted',
        channelWeights: {
          'ch-mock-cmpp2': 1,
          'ch-mock-smgp3': 4,
        },
        windowSize: 32,
        loadWorkers: 2,
        packetCaptureMode: 'off',
        enableReportTracking: false,
        drainTimeoutSec: 0,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);
    const run = (await startRes.json()) as TestRunRecord;

    const done = await waitUntil(() => !appCtx.loadRunner.isRunning(), 12_000);
    assert.equal(done, true);

    const detailRes = await fetch(`${baseUrl}/api/load-tests/${run.id}`);
    const detail = (await detailRes.json()) as { run: TestRunRecord };
    const chMetrics = detail.run.summary?.channelMetrics ?? [];
    const mCmpp2 = chMetrics.find((m) => m.channelId === 'ch-mock-cmpp2');
    const mSmgp3 = chMetrics.find((m) => m.channelId === 'ch-mock-smgp3');
    const sentA = mCmpp2?.pduSent ?? 0;
    const sentB = mSmgp3?.pduSent ?? 0;

    assert.ok(
      sentB >= 65 && sentB <= 90 && sentA >= 10 && sentA <= 35,
      `Expected SMGP3 (weight=4, 1 conn) to receive ~80% traffic over CMPP2 (weight=1, 4 conns), got CMPP2=${sentA}, SMGP3=${sentB}`
    );
  });
});
