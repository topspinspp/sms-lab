import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import type { ChannelConfig, MockGatewayConfig } from '@sms-lab/shared';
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

describe('P0: Channel Enable/Disable Live Release, 200-Connection Pool & DB Migration', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 32000;
  const SGIP_CB_PORT = 40802;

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

  const getMockStatus = (protocol: MockGatewayConfig['protocol']) =>
    appCtx.mockManager.getStatuses().find((m) => m.protocol === protocol);

  it('1. validates connections (1..200) on Channel CRUD and LoadTest start API', async () => {
    // Reject 0 and 201 on channel creation
    for (const badConn of [0, 201, -5]) {
      const res = await fetch(`${baseUrl}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Bad Conn ${badConn}`,
          protocol: 'cmpp2',
          host: '127.0.0.1',
          port: 7890 + PORT_OFFSET,
          connections: badConn,
        }),
      });
      assert.equal(res.status, 400, `Expected 400 for connections=${badConn}`);
    }

    // Accept 200 connections and persist cleanly
    const createRes = await fetch(`${baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '200 连接外部通道',
        protocol: 'cmpp2',
        host: '127.0.0.1',
        port: 7890 + PORT_OFFSET,
        account: '100001',
        password: 'mock-secret',
        connections: 200,
        windowSize: 64,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as ChannelConfig;
    assert.equal(created.connections, 200);
    assert.equal(created.enabled, true);

    // Reject connectionsPerChannel > 200 or < 1 on load test start
    for (const badPool of [0, 201]) {
      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Invalid Pool Size',
          channelIds: ['ch-mock-cmpp2'],
          connectionsPerChannel: badPool,
          durationSec: 2,
          targetQps: 10,
          scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
        }),
      });
      assert.equal(startRes.status, 400, `Expected 400 for connectionsPerChannel=${badPool}`);
    }

    // Cleanup created channel
    const delRes = await fetch(`${baseUrl}/api/channels/${created.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
  });

  it('2. blocks handshake, single-send, conformance & load-test on disabled channels and recovers after re-enable', async () => {
    const disableRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    const disableBody = (await disableRes.json()) as {
      channel: ChannelConfig;
      disconnectedCount: number;
      stoppedRun: boolean;
    };
    assert.equal(disableBody.channel.enabled, false);

    // All active operations targeting the disabled channel must reject with 400
    const testRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/test`, {
      method: 'POST',
    });
    assert.equal(testRes.status, 400);

    const singleRes = await fetch(`${baseUrl}/api/send-single`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId: 'ch-mock-cmpp2',
        phone: '13800138000',
        content: '测试停用拦截',
      }),
    });
    assert.equal(singleRes.status, 400);

    const confRes = await fetch(`${baseUrl}/api/conformance/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: 'ch-mock-cmpp2' }),
    });
    assert.equal(confRes.status, 400);

    const loadRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Disabled Channel Load Test',
        channelIds: ['ch-mock-cmpp2'],
        durationSec: 2,
        targetQps: 10,
        connectionsPerChannel: 1,
        scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
      }),
    });
    assert.equal(loadRes.status, 400);

    // Re-enable and verify full recovery
    const enableRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);

    const okTestRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/test`, {
      method: 'POST',
    });
    assert.equal(okTestRes.status, 200);
    const okTest = (await okTestRes.json()) as { ok: boolean };
    assert.equal(okTest.ok, true);
  });

  it('3. single-thread multi-channel run releases disabled channel TCP sockets immediately and stops when last channel is disabled', async () => {
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Live Disconnect Single-Thread Test',
        channelIds: ['ch-mock-cmpp2', 'ch-mock-smgp3'],
        loadMode: 'constant',
        targetQps: 80,
        durationSec: 30,
        connectionsPerChannel: 4,
        windowSize: 32,
        loadWorkers: 1,
        enableReportTracking: true,
        drainTimeoutSec: 1,
        scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);

    try {
      const bothConnected = await waitUntil(
        () =>
          (getMockStatus('cmpp2')?.activeSessions ?? 0) === 4 &&
          (getMockStatus('smgp3')?.activeSessions ?? 0) === 4,
        6000
      );
      assert.equal(bothConnected, true, 'Both CMPP2 and SMGP3 should reach 4 active sessions');

      // Disable CMPP2 mid-run
      const dis1Res = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(dis1Res.status, 200);
      const dis1 = (await dis1Res.json()) as {
        disconnectedCount: number;
        stoppedRun: boolean;
      };
      assert.equal(dis1.disconnectedCount, 4);
      assert.equal(dis1.stoppedRun, false);

      // CMPP2 sessions must drop to 0 while SMGP3 remains running with 4 sessions
      const cmppDropped = await waitUntil(
        () => (getMockStatus('cmpp2')?.activeSessions ?? -1) === 0,
        5000
      );
      assert.equal(cmppDropped, true, 'CMPP2 activeSessions should drop to 0 immediately');
      assert.equal(getMockStatus('smgp3')?.activeSessions, 4);

      const smgpBefore = getMockStatus('smgp3')?.totalReceived ?? 0;
      await new Promise((r) => setTimeout(r, 350));
      const smgpAfter = getMockStatus('smgp3')?.totalReceived ?? 0;
      assert.ok(smgpAfter > smgpBefore, 'Remaining SMGP3 channel should keep dispatching traffic');

      // Disable the last active channel -> run must stop automatically
      const dis2Res = await fetch(`${baseUrl}/api/channels/ch-mock-smgp3/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(dis2Res.status, 200);
      const dis2 = (await dis2Res.json()) as {
        disconnectedCount: number;
        stoppedRun: boolean;
      };
      assert.equal(dis2.disconnectedCount, 4);
      assert.equal(dis2.stoppedRun, true);

      const allClosed = await waitUntil(
        () =>
          !appCtx.loadRunner.isRunning() &&
          (getMockStatus('smgp3')?.activeSessions ?? -1) === 0,
        6000
      );
      assert.equal(allClosed, true, 'Run should stop cleanly and release all remaining sockets');
    } finally {
      await appCtx.loadRunner.stopRun().catch(() => {});
      await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      await fetch(`${baseUrl}/api/channels/ch-mock-smgp3/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
    }
  });

  it('4. multi-worker (loadWorkers=2) run broadcasts channel disconnect across workers cleanly', async () => {
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Live Disconnect Multi-Worker Test',
        channelIds: ['ch-mock-cmpp2', 'ch-mock-cmpp3'],
        loadMode: 'constant',
        targetQps: 200,
        durationSec: 30,
        connectionsPerChannel: 4,
        windowSize: 32,
        loadWorkers: 2,
        packetCaptureMode: 'off',
        enableReportTracking: false,
        drainTimeoutSec: 0,
        scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);

    try {
      const workersConnected = await waitUntil(
        () =>
          (getMockStatus('cmpp2')?.activeSessions ?? 0) === 4 &&
          (getMockStatus('cmpp3')?.activeSessions ?? 0) === 4,
        10_000
      );
      assert.equal(workersConnected, true, 'Multi-worker run should connect 4 sessions per channel');

      // Disable CMPP2 -> worker threads must disconnect all 4 sockets of CMPP2
      const dis1 = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(dis1.status, 200);

      const cmpp2Zero = await waitUntil(
        () => (getMockStatus('cmpp2')?.activeSessions ?? -1) === 0,
        6000
      );
      assert.equal(cmpp2Zero, true, 'Worker threads should drop all CMPP2 sessions');
      assert.equal(getMockStatus('cmpp3')?.activeSessions, 4);

      // Disable last channel CMPP3 -> run stops cleanly
      const dis2 = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp3/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(dis2.status, 200);
      const dis2Data = (await dis2.json()) as { stoppedRun: boolean };
      assert.equal(dis2Data.stoppedRun, true);

      const allZero = await waitUntil(
        () =>
          !appCtx.loadRunner.isRunning() &&
          (getMockStatus('cmpp3')?.activeSessions ?? -1) === 0,
        8000
      );
      assert.equal(allZero, true, 'Multi-worker run should terminate and drop all sockets');
    } finally {
      await appCtx.loadRunner.stopRun().catch(() => {});
      await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      await fetch(`${baseUrl}/api/channels/ch-mock-cmpp3/enabled`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
    }
  });

  it('5. establishes 200 concurrent TCP connections per channel, dispatches traffic, and releases all 200 sockets with zero leaks', async () => {
    await fetch(`${baseUrl}/api/stub/performance-mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    try {
      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '200 Concurrent Connections Stress Verification',
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'constant',
          targetQps: 1200,
          durationSec: 15,
          connectionsPerChannel: 200,
          windowSize: 16,
          loadWorkers: 1,
          packetCaptureMode: 'off',
          enableReportTracking: false,
          drainTimeoutSec: 0,
          scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
        }),
      });
      assert.equal(startRes.status, 201);

      const reached200 = await waitUntil(
        () => (getMockStatus('cmpp2')?.activeSessions ?? 0) === 200,
        12_000
      );
      assert.equal(
        reached200,
        true,
        `Expected 200 active CMPP2 sessions, observed ${getMockStatus('cmpp2')?.activeSessions}`
      );

      const beforeRecv = getMockStatus('cmpp2')?.totalReceived ?? 0;
      await new Promise((r) => setTimeout(r, 400));
      const afterRecv = getMockStatus('cmpp2')?.totalReceived ?? 0;
      assert.ok(afterRecv > beforeRecv + 50, '200-connection pool should sustain steady throughput');

      await appCtx.loadRunner.stopRun();
      const releasedAll = await waitUntil(
        () => (getMockStatus('cmpp2')?.activeSessions ?? -1) === 0,
        8000
      );
      assert.equal(
        releasedAll,
        true,
        `Expected 0 active sessions after stop, observed ${getMockStatus('cmpp2')?.activeSessions}`
      );
    } finally {
      await appCtx.loadRunner.stopRun().catch(() => {});
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
    }
  });

  it('6. migrates legacy SQLite channels table missing connections/enabled columns seamlessly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-lab-legacy-ch-'));
    const dbFile = path.join(tmpDir, 'legacy.sqlite');
    try {
      const raw = new DatabaseSync(dbFile);
      raw.exec(`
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
          node_id INTEGER NOT NULL,
          sgip_callback_host TEXT NOT NULL,
          sgip_callback_port INTEGER NOT NULL,
          window_size INTEGER NOT NULL,
          heartbeat_interval_ms INTEGER NOT NULL,
          reconnect_enabled INTEGER NOT NULL,
          is_builtin_mock INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO channels VALUES (
          'ch-legacy-1', '旧版移动网关', 'cmpp2', '10.0.0.10', 7890,
          '900001', 'secret', '10690099', 'LEGACY', 3000000001,
          '127.0.0.1', 8802, 32, 15000, 1, 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        );
      `);
      raw.close();

      const migrated = new SmsLabDatabase(dbFile);
      const ch = migrated.getChannel('ch-legacy-1');
      assert.ok(ch, 'Legacy channel row must be preserved');
      assert.equal(ch.connections, 2, 'Default connections should migrate to 2');
      assert.equal(ch.enabled, true, 'Default enabled should migrate to true');

      // Update with new fields and verify persistence
      const updated = migrated.upsertChannel({
        ...ch,
        connections: 120,
        enabled: false,
      });
      assert.equal(updated.connections, 120);
      assert.equal(updated.enabled, false);
      migrated.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
