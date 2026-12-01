import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import type {
  LoadTestConfig,
  MockInboxItem,
  SingleSendResult,
} from '@sms-lab/shared';
import { MetricsCollector } from '../engine/metrics.js';
import { PacketCaptureBuffer } from '../engine/packet-capture.js';
import { createSmsLabApp } from '../index.js';
import { CmppClient } from '../protocols/cmpp/client.js';
import {
  decodeCmppHeader,
  encodeCmppConnectResp,
  encodeCmppSubmitResp,
  generateCmppMsgId,
} from '../protocols/cmpp/codec.js';
import { CMPP_CMD } from '../protocols/cmpp/constants.js';
import { LengthPrefixedFrameParser } from '../protocols/frame-parser.js';
import { inspectProtocolPacket } from '../protocols/inspector.js';
import { SmgpClient } from '../protocols/smgp/client.js';

function baseConfig(overrides: Partial<LoadTestConfig> = {}): LoadTestConfig {
  return {
    name: 'stress-edge-cfg',
    channelIds: ['ch-mock-cmpp2'],
    loadMode: 'constant',
    targetQps: 60,
    stepStartQps: 10,
    stepIncrementQps: 10,
    stepIntervalSec: 5,
    stepMaxQps: 100,
    burstBaseQps: 20,
    burstPeakQps: 100,
    burstCycleSec: 10,
    burstPeakSec: 3,
    totalMessages: 20,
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

async function waitRunIdle(baseUrl: string, timeoutMs = 10000): Promise<boolean> {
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

describe('Protocol Stress, Heartbeat, Throttling, Timeout, Pool & Buffer Caps', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 17000;
  const SGIP_CB_PORT = 25802;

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

  it('sends ACTIVE_TEST heartbeats on CMPP2 & SMGP3 and auto-reconnects SMGP3 after gateway restart', async () => {
    const cmppCh = appCtx.db.getChannel('ch-mock-cmpp2')!;
    const smgpCh = appCtx.db.getChannel('ch-mock-smgp3')!;

    const cmppCmds: Array<{ dir: string; cmd: string }> = [];
    const smgpCmds: Array<{ dir: string; cmd: string }> = [];

    const cmppClient = new CmppClient({
      ...cmppCh,
      heartbeatIntervalMs: 3000,
      reconnectEnabled: true,
    });
    const smgpClient = new SmgpClient({
      ...smgpCh,
      heartbeatIntervalMs: 3000,
      reconnectEnabled: true,
    });

    cmppClient.onPacket = (pkt) => {
      const meta = inspectProtocolPacket(pkt.protocol, pkt.frame);
      cmppCmds.push({ dir: pkt.direction, cmd: meta.commandName });
    };
    smgpClient.onPacket = (pkt) => {
      const meta = inspectProtocolPacket(pkt.protocol, pkt.frame);
      smgpCmds.push({ dir: pkt.direction, cmd: meta.commandName });
    };

    try {
      await Promise.all([cmppClient.connect(), smgpClient.connect()]);

      // Heartbeat minimum interval is 3000ms -> wait up to 3.6s for ACTIVE_TEST roundtrip
      let hbOk = false;
      for (let i = 0; i < 40; i++) {
        const cmppHasOut = cmppCmds.some((c) => c.dir === 'outbound' && c.cmd.includes('ACTIVE_TEST'));
        const cmppHasIn = cmppCmds.some((c) => c.dir === 'inbound' && c.cmd.includes('ACTIVE_TEST_RESP'));
        const smgpHasOut = smgpCmds.some((c) => c.dir === 'outbound' && c.cmd.includes('ACTIVE_TEST'));
        const smgpHasIn = smgpCmds.some((c) => c.dir === 'inbound' && c.cmd.includes('ACTIVE_TEST_RESP'));
        if (cmppHasOut && cmppHasIn && smgpHasOut && smgpHasIn) {
          hbOk = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(hbOk, true, `Missing ACTIVE_TEST heartbeat: CMPP=${JSON.stringify(cmppCmds)}, SMGP=${JSON.stringify(smgpCmds)}`);

      // Stop and restart SMGP3 mock gateway -> SmgpClient must auto-reconnect
      await appCtx.mockManager.stopProtocol('smgp3');
      await new Promise((r) => setTimeout(r, 80));
      await appCtx.mockManager.startProtocol('smgp3');

      let smgpReconnected = false;
      for (let i = 0; i < 40; i++) {
        if (smgpClient.isConnected()) {
          smgpReconnected = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(smgpReconnected, true, 'SmgpClient failed to auto-reconnect after restart');

      const ack = await smgpClient.submit({
        destPhone: '13300133999',
        srcId: smgpCh.spId,
        serviceId: smgpCh.serviceId,
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('SMGP reconnect ok'),
      });
      assert.equal(ack.result, 0);
    } finally {
      await Promise.allSettled([cmppClient.disconnect(), smgpClient.disconnect()]);
    }
  });

  it('rebuilds SGIP 1.2 reverse callback connection automatically after mock gateway restart', async () => {
    const first = (await (
      await fetch(`${baseUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: 'ch-mock-sgip12',
          phone: '13900130001',
          content: 'SGIP 首次发信',
          encodingMode: 'auto',
          udhMode: '6byte',
          waitReportMs: 2000,
        }),
      })
    ).json()) as SingleSendResult;
    assert.equal(first.success, true);
    assert.equal(first.segmentResults[0]?.reportStatus, 'DELIVRD');

    // Restart SGIP Mock server so cached reverse callback socket is destroyed
    await appCtx.mockManager.stopProtocol('sgip12');
    await appCtx.mockManager.startProtocol('sgip12');

    const second = (await (
      await fetch(`${baseUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: 'ch-mock-sgip12',
          phone: '13900130002',
          content: 'SGIP 重建回调发信',
          encodingMode: 'auto',
          udhMode: '6byte',
          waitReportMs: 2000,
        }),
      })
    ).json()) as SingleSendResult;
    assert.equal(second.success, true);
    assert.equal(second.segmentResults[0]?.reportStatus, 'DELIVRD');
    assert.equal(second.exactMatch, true);
  });

  it('captures mock maxTps throttling codes and recovers cleanly from SUBMIT_RESP timeouts', async () => {
    // Part A: maxTps=2 throttling across CMPP2 (code 8), SGIP12 (code 11), SMGP3 (code 1)
    const protos = ['cmpp2', 'sgip12', 'smgp3'] as const;
    try {
      await Promise.all(
        protos.map((p) =>
          fetch(`${baseUrl}/api/mock/${p}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ maxTps: 2, submitDelayMs: 0 }),
          })
        )
      );

      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          baseConfig({
            name: '三网限速流控压测',
            channelIds: ['ch-mock-cmpp2', 'ch-mock-sgip12', 'ch-mock-smgp3'],
            loadMode: 'fixed_count',
            totalMessages: 24,
            targetQps: 200,
            enableReportTracking: false,
            drainTimeoutSec: 0,
          })
        ),
      });
      assert.equal(startRes.status, 201);
      const run = (await startRes.json()) as { id: string };
      assert.equal(await waitRunIdle(baseUrl), true);

      const detail = (await (await fetch(`${baseUrl}/api/load-tests/${run.id}`)).json()) as {
        run: {
          summary?: { totalPduFailed: number; errorCodes: Record<string, number> };
          failedSamples?: Array<{ kind: string; code: string }>;
        };
      };
      assert.ok((detail.run.summary?.totalPduFailed ?? 0) > 0);
      assert.ok((detail.run.summary?.errorCodes['cmpp2:8'] ?? 0) > 0, 'Expected cmpp2:8 throttle error');
      assert.ok((detail.run.summary?.errorCodes['sgip12:11'] ?? 0) > 0, 'Expected sgip12:11 throttle error');
      assert.ok((detail.run.summary?.errorCodes['smgp3:1'] ?? 0) > 0, 'Expected smgp3:1 throttle error');
      assert.ok((detail.run.failedSamples?.length ?? 0) > 0);
    } finally {
      await Promise.all(
        protos.map((p) =>
          fetch(`${baseUrl}/api/mock/${p}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ maxTps: 0, submitDelayMs: 5 }),
          }).catch(() => {})
        )
      );
    }

    // Part B: Dumb CMPP2 gateway drops 1st SUBMIT without SUBMIT_RESP -> timeout & window release
    let submitCount = 0;
    const dumbSockets = new Set<net.Socket>();
    const dumbServer = net.createServer((sock) => {
      dumbSockets.add(sock);
      sock.on('close', () => dumbSockets.delete(sock));
      const parser = new LengthPrefixedFrameParser();
      sock.on('data', (chunk) => {
        for (const frame of parser.push(chunk)) {
          const hdr = decodeCmppHeader(frame);
          if (hdr.commandId === CMPP_CMD.CONNECT) {
            sock.write(
              encodeCmppConnectResp(
                {
                  sequenceId: hdr.sequenceId,
                  status: 0,
                  authenticatorISMG: Buffer.alloc(16, 1),
                  version: 0x20,
                },
                'cmpp2'
              )
            );
          } else if (hdr.commandId === CMPP_CMD.SUBMIT) {
            submitCount++;
            if (submitCount === 1) {
              // Deliberately swallow 1st SUBMIT to trigger client timeout
              continue;
            }
            sock.write(
              encodeCmppSubmitResp(
                {
                  sequenceId: hdr.sequenceId,
                  msgId: generateCmppMsgId(1),
                  result: 0,
                },
                'cmpp2'
              )
            );
          } else if (hdr.commandId === CMPP_CMD.TERMINATE) {
            sock.end();
          }
        }
      });
    });

    await new Promise<void>((resolve) => dumbServer.listen(0, '127.0.0.1', () => resolve()));
    const dumbPort = (dumbServer.address() as { port: number }).port;
    const baseCmpp = appCtx.db.getChannel('ch-mock-cmpp2')!;
    const timeoutClient = new CmppClient(
      { ...baseCmpp, port: dumbPort, windowSize: 1, reconnectEnabled: false },
      { submitTimeoutMs: 180 }
    );

    try {
      await timeoutClient.connect();
      await assert.rejects(
        timeoutClient.submit({
          destPhone: '13800130001',
          srcId: baseCmpp.spId,
          serviceId: baseCmpp.serviceId,
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from('drop-me'),
        }),
        /timeout/i
      );

      // Window slot (size=1) must be released cleanly after timeout
      assert.equal(timeoutClient.getInFlight(), 0);
      const secondAck = await timeoutClient.submit({
        destPhone: '13800130002',
        srcId: baseCmpp.spId,
        serviceId: baseCmpp.serviceId,
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('ok-after-timeout'),
      });
      assert.equal(secondAck.result, 0);
    } finally {
      await timeoutClient.disconnect().catch(() => {});
      for (const s of dumbSockets) s.destroy();
      await new Promise<void>((resolve) => dumbServer.close(() => resolve()));
    }
  });

  it('runs multi-connection pool and enforces strict bounded caps across capture, inbox, MO and failure buffers', async () => {
    const ch = appCtx.db.getChannel('ch-mock-cmpp2')!;

    // 1. Multi-connection pool (connectionsPerChannel=4) & Mock inbox <= 200 cap (>220 msgs)
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        baseConfig({
          name: '多连接池与环形缓冲区封顶验证',
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'fixed_count',
          totalMessages: 225,
          targetQps: 1500,
          connectionsPerChannel: 4,
          windowSize: 64,
          enableReportTracking: false,
          drainTimeoutSec: 0,
        })
      ),
    });
    assert.equal(startRes.status, 201);
    const run = (await startRes.json()) as { id: string };
    assert.equal(await waitRunIdle(baseUrl, 12000), true);

    const detail = (await (await fetch(`${baseUrl}/api/load-tests/${run.id}`)).json()) as {
      run: { summary?: { totalPduSuccess: number; submitSuccessRate: number } };
    };
    assert.ok((detail.run.summary?.totalPduSuccess ?? 0) >= 225);
    assert.equal(detail.run.summary?.submitSuccessRate, 100);
    assert.ok(appCtx.mockManager.getInbox().length <= 200);

    // 2. PacketCaptureBuffer capped strictly at maxItems (500)
    const capBuf = new PacketCaptureBuffer(500);
    const dummyFrame = encodeCmppSubmitResp(
      { sequenceId: 1, msgId: generateCmppMsgId(1), result: 0 },
      'cmpp2'
    );
    for (let i = 0; i < 600; i++) {
      capBuf.record({
        protocol: 'cmpp2',
        direction: 'inbound',
        source: 'client',
        frame: dummyFrame,
      });
    }
    assert.equal(capBuf.query({ limit: 1000 }).length, 500);

    // 3. MetricsCollector failedSamples capped strictly at 100
    const metrics = new MetricsCollector('run-cap', [ch]);
    for (let i = 0; i < 150; i++) {
      metrics.recordSubmitFailure(ch.id, 'cmpp2', 8, false, { message: `err-${i}` });
    }
    assert.equal(metrics.getFailedSamples().length, 100);

    // 4. MO Inbox capped strictly at 200
    appCtx.mockManager.clearMoInbox();
    for (let i = 0; i < 220; i++) {
      appCtx.mockManager.recordMoMessage({
        protocol: 'cmpp2',
        channelId: 'ch-mock-cmpp2',
        srcPhone: `1380013${String(i).padStart(4, '0')}`,
        destId: '10690001',
        msgId: `mo-${i}`,
        msgFmt: 0,
        tpUdhi: 0,
        text: `MO #${i}`,
        rawPayload: Buffer.from(`MO #${i}`),
      });
    }
    assert.equal(appCtx.mockManager.getMoInbox().length, 200);
  });

  it('expands template placeholders accurately, respects weighted scenario distribution, and transmits 12+ segment 7-byte UDH SMS losslessly', async () => {
    await fetch(`${baseUrl}/api/mock/inbox`, { method: 'DELETE' });

    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        baseConfig({
          name: '变量展开与9:1权重验证',
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'fixed_count',
          totalMessages: 40,
          targetQps: 200,
          scenarios: [
            {
              templateId: 'heavy',
              weight: 9,
              customContent: '[HEAVY] seq={seq} r={rand6} p={phone} t={time}',
            },
            {
              templateId: 'light',
              weight: 1,
              customContent: '[LIGHT] seq={seq}',
            },
          ],
          enableReportTracking: false,
          drainTimeoutSec: 0,
        })
      ),
    });
    assert.equal(startRes.status, 201);
    assert.equal(await waitRunIdle(baseUrl), true);

    const inbox = (await (
      await fetch(`${baseUrl}/api/mock/inbox?protocol=cmpp2`)
    ).json()) as MockInboxItem[];
    assert.equal(inbox.length, 40);

    let heavyCount = 0;
    for (const item of inbox) {
      assert.ok(!item.text.includes('{seq}'));
      assert.ok(!item.text.includes('{rand6}'));
      assert.ok(!item.text.includes('{phone}'));
      assert.ok(!item.text.includes('{time}'));
      if (item.text.startsWith('[HEAVY]')) {
        heavyCount++;
        assert.ok(item.text.includes(`p=${item.phone}`), `Expected phone substitution in "${item.text}"`);
      }
    }
    assert.ok(heavyCount >= 24, `Expected >=24/40 HEAVY messages for 9:1 weights, got ${heavyCount}`);

    // 12+ segment ultra-long SMS (~840 chars) under 7-byte UDH across all 4 protocols
    const ultraLong =
      '【超长链路极限校验】' +
      '欢迎使用三大运营商协议压测平台进行超长短信与复合Emoji无损拆片验证🎉👍🏽！'.repeat(21) +
      '结尾核验。';

    for (const chId of ['ch-mock-cmpp2', 'ch-mock-cmpp3', 'ch-mock-sgip12', 'ch-mock-smgp3']) {
      const res = await fetch(`${baseUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: chId,
          phone: '13800139999',
          content: ultraLong,
          encodingMode: 'ucs2',
          udhMode: '7byte',
          waitReportMs: 4000,
        }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as SingleSendResult;
      assert.equal(data.success, true, `Ultra-long SMS failed on ${chId}: ${data.error}`);
      assert.ok(
        data.segmentResults.length >= 12,
        `Expected >= 12 segments on ${chId}, got ${data.segmentResults.length}`
      );
      assert.ok(
        data.segmentResults.every((s) => s.reportStatus === 'DELIVRD'),
        `Missing DELIVRD on ${chId}`
      );
      assert.equal(data.exactMatch, true, `Reassembly mismatch on ${chId}`);
    }
  });
});
