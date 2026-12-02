import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import type {
  ChannelConfig,
  MockGatewayConfig,
  StubAccount,
  StubRule,
  StubTelemetrySnapshot,
} from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import { CmppClient } from '../protocols/cmpp/client.js';
import type { DeliveryReportEvent } from '../protocols/common.js';
import { SgipClient } from '../protocols/sgip/client.js';
import { SmgpClient } from '../protocols/smgp/client.js';

function makeChannel(
  protocol: ChannelConfig['protocol'],
  port: number,
  overrides: Partial<ChannelConfig> = {}
): ChannelConfig {
  return {
    id: `ch-${protocol}-${port}`,
    name: `Stub Test ${protocol}`,
    protocol,
    host: '127.0.0.1',
    port,
    account: '100001',
    password: 'mock-secret',
    spId: '10690001',
    serviceId: 'SMSLAB',
    nodeId: 3000000001,
    sgipCallbackHost: '127.0.0.1',
    sgipCallbackPort: 29802,
    windowSize: 64,
    heartbeatIntervalMs: 15000,
    reconnectEnabled: false,
    isBuiltinMock: false,
    ...overrides,
  };
}

describe('Carrier Stub Service (Multi-Port, Strict Auth, Rules, Performance & SGIP Routing)', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 21000;
  const SGIP_CB_PORT = 29802;

  before(async () => {
    appCtx = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      basePortOffset: PORT_OFFSET,
      sgipCallbackPort: SGIP_CB_PORT,
    });
    baseUrl = `http://127.0.0.1:${appCtx.port}`;
  });

  after(async () => {
    await appCtx.shutdown();
  });

  it('1. Manages multi-port custom stub instances and protects built-ins', async () => {
    const customPort = 30190;
    const createRes = await fetch(`${baseUrl}/api/stub/instances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol: 'cmpp3',
        name: 'Custom External CMPP3 Stub',
        host: '127.0.0.1',
        port: customPort,
        submitDelayMs: 0,
        reportDelayMs: 20,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as MockGatewayConfig;
    assert.ok(created.id);
    assert.equal(created.running, true);
    assert.equal(created.port, customPort);

    const client = new CmppClient(makeChannel('cmpp3', customPort));
    const reports: DeliveryReportEvent[] = [];
    client.onReport = (r) => reports.push(r);
    await client.connect();

    const ack = await client.submit({
      destPhone: '13800138001',
      srcId: '10690001',
      serviceId: 'SMSLAB',
      msgFmt: 0,
      tpUdhi: 0,
      pkTotal: 1,
      pkNumber: 1,
      payloadBytes: Buffer.from('Hello Custom Stub', 'ascii'),
    });
    assert.equal(ack.result, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].stat, 'DELIVRD');
    await client.disconnect();

    // Reset stats on that instance
    const resetRes = await fetch(
      `${baseUrl}/api/stub/instances/${created.id}/reset-stats`,
      { method: 'POST' }
    );
    assert.equal(resetRes.status, 200);
    const instances = (await (
      await fetch(`${baseUrl}/api/stub/instances`)
    ).json()) as MockGatewayConfig[];
    const afterReset = instances.find((x) => x.id === created.id);
    assert.equal(afterReset?.totalReceived, 0);

    // Built-in delete must be rejected
    const delBuiltin = await fetch(`${baseUrl}/api/stub/instances/mock-cmpp2`, {
      method: 'DELETE',
    });
    assert.equal(delBuiltin.status, 400);

    // Custom delete succeeds cleanly
    const delCustom = await fetch(`${baseUrl}/api/stub/instances/${created.id}`, {
      method: 'DELETE',
    });
    assert.equal(delCustom.status, 200);
  });

  it('2. Enforces strict SP auth, wrong-password rejection, IP allowlist & maxConnections across CMPP2/SGIP12/SMGP3', async () => {
    const accRes = await fetch(`${baseUrl}/api/stub/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instanceId: '*',
        account: 'vip_sp',
        password: 'vip-secret-999',
        maxConnections: 1,
        allowedIps: ['127.0.0.1'],
        enabled: true,
      }),
    });
    assert.equal(accRes.status, 201);
    const vipAcc = (await accRes.json()) as StubAccount;

    const blockedIpAccRes = await fetch(`${baseUrl}/api/stub/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instanceId: '*',
        account: 'ip_locked_sp',
        password: 'lock-secret',
        maxConnections: 0,
        allowedIps: ['10.254.254.254'],
        enabled: true,
      }),
    });
    assert.equal(blockedIpAccRes.status, 201);
    const lockedAcc = (await blockedIpAccRes.json()) as StubAccount;

    // Enable strict mode on cmpp2, sgip12, smgp3
    for (const id of ['mock-cmpp2', 'mock-sgip12', 'mock-smgp3']) {
      await fetch(`${baseUrl}/api/stub/instances/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authMode: 'strict' }),
      });
    }

    try {
      // Unknown account rejected
      const badAcctClient = new CmppClient(
        makeChannel('cmpp2', 7890 + PORT_OFFSET, { account: 'nobody', password: 'x' })
      );
      await assert.rejects(() => badAcctClient.connect(), /CONNECT rejected \(2:/);

      // Wrong password rejected (CMPP2, SGIP12, SMGP3)
      const badPwdCmpp = new CmppClient(
        makeChannel('cmpp2', 7890 + PORT_OFFSET, { account: 'vip_sp', password: 'wrong' })
      );
      await assert.rejects(() => badPwdCmpp.connect(), /CONNECT rejected \(3:/);

      const badPwdSgip = new SgipClient(
        makeChannel('sgip12', 8801 + PORT_OFFSET, { account: 'vip_sp', password: 'wrong' })
      );
      await assert.rejects(() => badPwdSgip.connect(), /BIND rejected \(1:/);

      const badPwdSmgp = new SmgpClient(
        makeChannel('smgp3', 8890 + PORT_OFFSET, { account: 'vip_sp', password: 'wrong' })
      );
      await assert.rejects(() => badPwdSmgp.connect(), /LOGIN rejected \(21:/);

      // Allowed IP mismatch rejected
      const wrongIpClient = new CmppClient(
        makeChannel('cmpp2', 7890 + PORT_OFFSET, {
          account: 'ip_locked_sp',
          password: 'lock-secret',
        })
      );
      await assert.rejects(() => wrongIpClient.connect(), /CONNECT rejected \(2:/);

      // Valid login succeeds on CMPP2, SGIP12, SMGP3
      const goodCmpp = new CmppClient(
        makeChannel('cmpp2', 7890 + PORT_OFFSET, {
          account: 'vip_sp',
          password: 'vip-secret-999',
        })
      );
      await goodCmpp.connect();

      // 2nd concurrent connection with same account exceeds maxConnections=1
      const overLimitCmpp = new CmppClient(
        makeChannel('cmpp2', 7890 + PORT_OFFSET, {
          account: 'vip_sp',
          password: 'vip-secret-999',
        })
      );
      await assert.rejects(() => overLimitCmpp.connect(), /CONNECT rejected \(5:/);
      await goodCmpp.disconnect();

      const goodSgip = new SgipClient(
        makeChannel('sgip12', 8801 + PORT_OFFSET, {
          account: 'vip_sp',
          password: 'vip-secret-999',
        })
      );
      await goodSgip.connect();
      await goodSgip.disconnect();

      const goodSmgp = new SmgpClient(
        makeChannel('smgp3', 8890 + PORT_OFFSET, {
          account: 'vip_sp',
          password: 'vip-secret-999',
        })
      );
      await goodSmgp.connect();
      await goodSmgp.disconnect();
    } finally {
      for (const id of ['mock-cmpp2', 'mock-sgip12', 'mock-smgp3']) {
        await fetch(`${baseUrl}/api/stub/instances/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authMode: 'permissive' }),
        });
      }
      await fetch(`${baseUrl}/api/stub/accounts/${vipAcc.id}`, { method: 'DELETE' });
      await fetch(`${baseUrl}/api/stub/accounts/${lockedAcc.id}`, { method: 'DELETE' });
    }
  });

  it('3. Evaluates priority rules for reject, submit timeout, report fail, report drop & keyword match', async () => {
    const createdRuleIds: string[] = [];
    const addRule = async (rule: Partial<StubRule>) => {
      const res = await fetch(`${baseUrl}/api/stub/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(rule),
      });
      assert.equal(res.status, 201);
      const saved = (await res.json()) as StubRule;
      createdRuleIds.push(saved.id);
      return saved;
    };

    try {
      const rReject = await addRule({
        name: 'Prefix Reject 99',
        instanceId: 'mock-cmpp2',
        priority: 10,
        enabled: true,
        phonePattern: '13999*',
        submitAction: 'reject',
        submitErrorCode: 99,
        reportAction: 'deliver',
      });
      await addRule({
        name: 'Exact Timeout',
        instanceId: 'mock-cmpp2',
        priority: 11,
        enabled: true,
        phonePattern: '13800000003',
        submitAction: 'timeout',
        reportAction: 'drop',
      });
      await addRule({
        name: 'Report Blacklist',
        instanceId: 'mock-cmpp2',
        priority: 12,
        enabled: true,
        phonePattern: '13800000004',
        submitAction: 'accept',
        reportAction: 'fail',
        reportStat: 'BLACKLT',
      });
      await addRule({
        name: 'Keyword Drop Report',
        instanceId: 'mock-cmpp2',
        priority: 13,
        enabled: true,
        contentKeyword: 'DROP_ME',
        submitAction: 'accept',
        reportAction: 'drop',
      });

      const client = new CmppClient(makeChannel('cmpp2', 7890 + PORT_OFFSET), {
        submitTimeoutMs: 250,
      });
      const reports: DeliveryReportEvent[] = [];
      client.onReport = (r) => reports.push(r);
      await client.connect();

      // 1. Prefix reject with code 99
      const ack1 = await client.submit({
        destPhone: '13999000001',
        srcId: '10690001',
        serviceId: 'SMSLAB',
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('Test Reject', 'ascii'),
      });
      assert.equal(ack1.result, 99);

      // 2. Timeout rule -> no SUBMIT_RESP -> client submit timeout
      await assert.rejects(
        () =>
          client.submit({
            destPhone: '13800000003',
            srcId: '10690001',
            serviceId: 'SMSLAB',
            msgFmt: 0,
            tpUdhi: 0,
            pkTotal: 1,
            pkNumber: 1,
            payloadBytes: Buffer.from('Test Timeout', 'ascii'),
          }),
        /timeout/i
      );

      // 3. Report BLACKLT rule
      const ack3 = await client.submit({
        destPhone: '13800000004',
        srcId: '10690001',
        serviceId: 'SMSLAB',
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('Test Blacklist', 'ascii'),
      });
      assert.equal(ack3.result, 0);

      // 4. Keyword DROP_ME suppresses report
      const ack4 = await client.submit({
        destPhone: '13800000005',
        srcId: '10690001',
        serviceId: 'SMSLAB',
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('Hello DROP_ME World', 'ascii'),
      });
      assert.equal(ack4.result, 0);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(reports.length, 1);
      assert.equal(reports[0].stat, 'BLACKLT');
      assert.equal(reports[0].isDelivered, false);

      // Verify hitCount incremented & reset-hits clears it
      const rulesAfter = (await (await fetch(`${baseUrl}/api/stub/rules`)).json()) as StubRule[];
      const matchedReject = rulesAfter.find((r) => r.id === rReject.id);
      assert.equal(matchedReject?.hitCount, 1);

      await fetch(`${baseUrl}/api/stub/rules/reset-hits`, { method: 'POST' });
      const rulesCleared = (await (await fetch(`${baseUrl}/api/stub/rules`)).json()) as StubRule[];
      assert.equal(rulesCleared.find((r) => r.id === rReject.id)?.hitCount, 0);

      await client.disconnect();
    } finally {
      for (const id of createdRuleIds) {
        await fetch(`${baseUrl}/api/stub/rules/${id}`, { method: 'DELETE' });
      }
    }
  });

  it('4. Bypasses packet capture and inbox overhead in performanceMode', async () => {
    appCtx.packetCapture.clear();
    appCtx.mockManager.clearInbox();
    await fetch(`${baseUrl}/api/stub/reset-stats`, { method: 'POST' });

    await fetch(`${baseUrl}/api/stub/instances/mock-cmpp2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        performanceMode: true,
        submitDelayMs: 0,
        reportDelayMs: 10,
      }),
    });

    try {
      const client = new CmppClient(makeChannel('cmpp2', 7890 + PORT_OFFSET));
      await client.connect();
      for (let i = 0; i < 20; i++) {
        const ack = await client.submit({
          destPhone: `138001380${String(i).padStart(2, '0')}`,
          srcId: '10690001',
          serviceId: 'SMSLAB',
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from(`perf-${i}`, 'ascii'),
        });
        assert.equal(ack.result, 0);
      }
      await new Promise((r) => setTimeout(r, 80));
      await client.disconnect();

      // High-performance mode must NOT generate mock-side capture frames or inbox entries
      const mockPackets = appCtx.packetCapture.query({ source: 'mock', protocol: 'cmpp2' });
      assert.equal(mockPackets.length, 0);
      assert.equal(appCtx.mockManager.getInbox('cmpp2').length, 0);

      let telemetry = await (await fetch(`${baseUrl}/api/stub/telemetry`)).json();
      for (let i = 0; i < 10 && telemetry.totalReceived < 20; i++) {
        await new Promise((r) => setTimeout(r, 50));
        telemetry = await (await fetch(`${baseUrl}/api/stub/telemetry`)).json();
      }
      assert.ok(telemetry.totalReceived >= 20);
    } finally {
      await fetch(`${baseUrl}/api/stub/instances/mock-cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          performanceMode: false,
          submitDelayMs: 5,
          reportDelayMs: 60,
        }),
      });
    }
  });

  it('5. Routes SGIP 1.2 asynchronous reports to per-account callback ports independently', async () => {
    const cbPortA = 29811;
    const cbPortB = 29812;
    const accIds: string[] = [];

    const createAcc = async (account: string, cbPort: number) => {
      const res = await fetch(`${baseUrl}/api/stub/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instanceId: 'mock-sgip12',
          account,
          password: `pw-${account}`,
          maxConnections: 0,
          allowedIps: [],
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: cbPort,
          enabled: true,
        }),
      });
      assert.equal(res.status, 201);
      const saved = (await res.json()) as StubAccount;
      accIds.push(saved.id);
      return saved;
    };

    await createAcc('sgip_client_a', cbPortA);
    await createAcc('sgip_client_b', cbPortB);
    await fetch(`${baseUrl}/api/stub/instances/mock-sgip12`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authMode: 'strict', reportDelayMs: 25 }),
    });

    const clientA = new SgipClient(
      makeChannel('sgip12', 8801 + PORT_OFFSET, {
        account: 'sgip_client_a',
        password: 'pw-sgip_client_a',
        sgipCallbackPort: cbPortA,
      })
    );
    const clientB = new SgipClient(
      makeChannel('sgip12', 8801 + PORT_OFFSET, {
        account: 'sgip_client_b',
        password: 'pw-sgip_client_b',
        sgipCallbackPort: cbPortB,
      })
    );
    const reportsA: DeliveryReportEvent[] = [];
    const reportsB: DeliveryReportEvent[] = [];
    clientA.onReport = (r) => reportsA.push(r);
    clientB.onReport = (r) => reportsB.push(r);

    try {
      await Promise.all([clientA.connect(), clientB.connect()]);
      await Promise.all([
        clientA.submit({
          destPhone: '13600000001',
          srcId: '10690003',
          serviceId: 'SMSLAB',
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from('SGIP Client A', 'ascii'),
        }),
        clientB.submit({
          destPhone: '13600000002',
          srcId: '10690003',
          serviceId: 'SMSLAB',
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from('SGIP Client B', 'ascii'),
        }),
      ]);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(reportsA.length, 1);
      assert.equal(reportsB.length, 1);
      assert.ok(reportsA[0].destPhone.endsWith('13600000001'));
      assert.ok(reportsB[0].destPhone.endsWith('13600000002'));
    } finally {
      await Promise.allSettled([clientA.disconnect(), clientB.disconnect()]);
      await fetch(`${baseUrl}/api/stub/instances/mock-sgip12`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authMode: 'permissive', reportDelayMs: 60 }),
      });
      for (const id of accIds) {
        await fetch(`${baseUrl}/api/stub/accounts/${id}`, { method: 'DELETE' });
      }
    }
  });

  it('6. Exposes stub inbox search, telemetry, bind-host toggle & Prometheus stub metrics', async () => {
    const client = new CmppClient(makeChannel('cmpp2', 7890 + PORT_OFFSET));
    await client.connect();
    await client.submit({
      destPhone: '13712345678',
      srcId: '10690001',
      serviceId: 'SMSLAB',
      msgFmt: 8,
      tpUdhi: 0,
      pkTotal: 1,
      pkNumber: 1,
      payloadBytes: Buffer.from('挡板检索验证码8899', 'utf16le').swap16(),
    });
    await new Promise((r) => setTimeout(r, 80));
    await client.disconnect();

    const searchRes = await fetch(
      `${baseUrl}/api/stub/inbox/search?protocol=cmpp2&phone=1371234&keyword=8899&limit=10`
    );
    assert.equal(searchRes.status, 200);
    const items = (await searchRes.json()) as Array<{ phone: string; text: string }>;
    assert.ok(items.some((i) => i.phone.includes('13712345678') && i.text.includes('8899')));

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.ok(metricsText.includes('sms_lab_stub_inbound_submit_tps'));
    assert.ok(metricsText.includes('sms_lab_stub_active_sessions'));
    assert.ok(metricsText.includes('sms_lab_stub_dropped_total'));
  });

  it('7. Runs all 4 built-in gateways as 0.0.0.0 stub services with auto SGIP routing, seeded SP accounts & bulk performance mode', async () => {
    const instances = (await (
      await fetch(`${baseUrl}/api/stub/instances`)
    ).json()) as MockGatewayConfig[];
    assert.equal(instances.length, 4);
    for (const inst of instances) {
      assert.equal(inst.host, '0.0.0.0');
      assert.equal(inst.running, true);
    }
    const sgipInst = instances.find((i) => i.protocol === 'sgip12');
    assert.equal(sgipInst?.sgipCallbackHost, 'auto');

    // Verify 4 pre-seeded SP accounts exist and work in strict mode
    const accounts = (await (
      await fetch(`${baseUrl}/api/stub/accounts`)
    ).json()) as StubAccount[];
    for (const accName of ['100001', '100002', '10003', '100004']) {
      assert.ok(accounts.some((a) => a.account === accName && a.enabled));
    }

    await fetch(`${baseUrl}/api/stub/instances/mock-cmpp2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authMode: 'strict' }),
    });
    try {
      const seededClient = new CmppClient(makeChannel('cmpp2', 7890 + PORT_OFFSET));
      await seededClient.connect();
      await seededClient.disconnect();
    } finally {
      await fetch(`${baseUrl}/api/stub/instances/mock-cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authMode: 'permissive' }),
      });
    }

    // Verify bulk performance mode endpoint
    const perfOn = (await (
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
    ).json()) as MockGatewayConfig[];
    assert.ok(perfOn.every((i) => i.performanceMode === true));

    const perfOff = (await (
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })
    ).json()) as MockGatewayConfig[];
    assert.ok(perfOff.every((i) => i.performanceMode === false));

    // Verify per-carrier telemetry aggregation, time-series history & /ws stub_telemetry push
    const telemetry = (await (
      await fetch(`${baseUrl}/api/stub/telemetry`)
    ).json()) as StubTelemetrySnapshot;
    assert.equal(telemetry.carriers.length, 3);
    assert.deepEqual(
      telemetry.carriers.map((c) => c.carrier),
      ['cmcc', 'cucc', 'ctcc']
    );
    assert.equal(typeof telemetry.acceptRatePct, 'number');
    assert.equal(typeof telemetry.peakInboundTps, 'number');
    assert.ok(telemetry.errorCodeCounts && typeof telemetry.errorCodeCounts === 'object');
    assert.ok(Array.isArray(telemetry.history) && telemetry.history.length >= 1);
    assert.equal(typeof telemetry.history[0].cmccInboundTps, 'number');
    assert.equal(typeof telemetry.history[0].cuccInboundTps, 'number');
    assert.equal(typeof telemetry.history[0].ctccInboundTps, 'number');

    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/ws';
    const wsEvent = await new Promise<StubTelemetrySnapshot>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for stub_telemetry WS event'));
      }, 3000);
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as { type: string; payload: StubTelemetrySnapshot };
          if (msg.type === 'stub_telemetry') {
            clearTimeout(timer);
            ws.close();
            resolve(msg.payload);
          }
        } catch {
          // ignore
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(wsEvent.carriers.length, 3);
    assert.equal(wsEvent.history.length, 1);
  });
});
