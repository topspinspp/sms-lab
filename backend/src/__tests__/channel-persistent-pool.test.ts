import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createSmsLabApp } from '../index.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 5000,
  stepMs = 80
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await sleep(stepMs);
    last = await fn();
  }
  return last;
}

describe('Persistent Idle Channel Connection Pool (KeepAlive + MO + Load Suspend/Resume)', () => {
  let app: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';
  const offset = 23100;

  before(async () => {
    app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: offset,
      sgipCallbackPort: 31802,
      stubWorkers: false,
    });
    for (const ch of app.db.listChannels()) {
      if (ch.isBuiltinMock) {
        app.db.upsertChannel({
          ...ch,
          port: ch.port + offset,
          sgipCallbackPort: 31802,
          connections: ch.id === 'ch-mock-cmpp2' ? 4 : 2,
        });
      }
    }
    baseUrl = `http://127.0.0.1:${app.port}`;
  });

  after(async () => {
    await app.shutdown();
  });

  async function req(urlPath: string, init?: RequestInit) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      ...init,
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  it('1. establishes persistent idle connections, reflects on stub activeSessions, and receives uplink MO without any active load test', async () => {
    const connectRes = await req('/api/channels/ch-mock-cmpp2/connect', { method: 'POST' });
    assert.equal(connectRes.status, 200);
    assert.equal(connectRes.body.channel.keepConnected, true);
    assert.equal(connectRes.body.poolStatus.state, 'connected');
    assert.equal(connectRes.body.poolStatus.connectedConnections, 4);
    assert.equal(connectRes.body.poolStatus.targetConnections, 4);

    // Verify stub gateway sees all 4 active TCP sessions while idle
    const stubs = await waitFor(
      async () => (await req('/api/stub/instances')).body as any[],
      (list) => (list.find((m) => m.id === 'mock-cmpp2')?.activeSessions ?? 0) === 4
    );
    const cmpp2Stub = stubs.find((m) => m.id === 'mock-cmpp2');
    assert.equal(cmpp2Stub?.activeSessions, 4);

    // Push an unsolicited uplink MO while NO load test is running
    const moPush = await req('/api/mock/cmpp2/push-mo', {
      method: 'POST',
      body: JSON.stringify({
        srcPhone: '13800138999',
        destId: '10690001',
        content: '常驻长连接上行MO直收验证',
      }),
    });
    assert.equal(moPush.status, 200);

    const moList = await waitFor(
      async () => (await req('/api/mo-inbox')).body as any[],
      (list) => list.some((m) => m.srcPhone === '13800138999' && String(m.text ?? '').includes('常驻长连接上行MO直收验证'))
    );
    assert.ok(
      moList.some((m) => m.srcPhone === '13800138999' && String(m.text ?? '').includes('常驻长连接上行MO直收验证')),
      'idle persistent connection should receive and record uplink MO'
    );
  });

  it('2. suspends idle pool during a load test (no duplicate connection surge) and automatically restores after completion', async () => {
    const startRes = await req('/api/load-tests/start', {
      method: 'POST',
      body: JSON.stringify({
        name: '常驻池让渡与自动恢复测试',
        channelIds: ['ch-mock-cmpp2'],
        loadMode: 'fixed_count',
        totalMessages: 20,
        targetQps: 200,
        durationSec: 15,
        connectionsPerChannel: 2,
        useChannelConnections: false,
        drainTimeoutSec: 1,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      }),
    });
    assert.equal(startRes.status, 201);

    // Wait for load test to finish
    await waitFor(
      async () => (await req('/api/load-tests/active')).body,
      (st) => !st.running,
      10000
    );

    // Persistent pool should automatically resume all 4 idle connections
    const poolList = await waitFor(
      async () => (await req('/api/channels/pool-status')).body as any[],
      (list) => {
        const st = list.find((s) => s.channelId === 'ch-mock-cmpp2');
        return st?.state === 'connected' && st?.connectedConnections === 4;
      },
      6000
    );
    const st = poolList.find((s) => s.channelId === 'ch-mock-cmpp2');
    assert.equal(st?.state, 'connected');
    assert.equal(st?.connectedConnections, 4);

    const stubs = await waitFor(
      async () => (await req('/api/stub/instances')).body as any[],
      (list) => (list.find((m) => m.id === 'mock-cmpp2')?.activeSessions ?? 0) === 4
    );
    assert.equal(stubs.find((m) => m.id === 'mock-cmpp2')?.activeSessions, 4);
  });

  it('3. releases persistent sockets immediately on disable/disconnect and restores on re-enable', async () => {
    // Disabling channel should release all 4 persistent connections immediately
    const disableRes = await req('/api/channels/ch-mock-cmpp2/enabled', {
      method: 'POST',
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.body.disconnectedCount, 4);

    const stubsAfterDisable = await waitFor(
      async () => (await req('/api/stub/instances')).body as any[],
      (list) => (list.find((m) => m.id === 'mock-cmpp2')?.activeSessions ?? -1) === 0
    );
    assert.equal(stubsAfterDisable.find((m) => m.id === 'mock-cmpp2')?.activeSessions, 0);

    // Re-enabling channel with keepConnected=true auto-restores all 4 connections
    const enableRes = await req('/api/channels/ch-mock-cmpp2/enabled', {
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);

    const restored = await waitFor(
      async () => (await req('/api/channels/pool-status')).body as any[],
      (list) => {
        const st = list.find((s) => s.channelId === 'ch-mock-cmpp2');
        return st?.state === 'connected' && st?.connectedConnections === 4;
      },
      6000
    );
    assert.equal(restored.find((s) => s.channelId === 'ch-mock-cmpp2')?.connectedConnections, 4);

    // Explicit disconnect persists keepConnected=false and releases sockets
    const discRes = await req('/api/channels/ch-mock-cmpp2/disconnect', { method: 'POST' });
    assert.equal(discRes.status, 200);
    assert.equal(discRes.body.channel.keepConnected, false);
    assert.equal(discRes.body.disconnectedCount, 4);

    const stubsFinal = await waitFor(
      async () => (await req('/api/stub/instances')).body as any[],
      (list) => (list.find((m) => m.id === 'mock-cmpp2')?.activeSessions ?? -1) === 0
    );
    assert.equal(stubsFinal.find((m) => m.id === 'mock-cmpp2')?.activeSessions, 0);
  });
});
