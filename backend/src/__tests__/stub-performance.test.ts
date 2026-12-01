import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createSmsLabApp } from '../index.js';
import { DelayWheel } from '../mock/delay-wheel.js';
import { isSafeRegexPattern, StubEngine } from '../mock/stub-engine.js';
import { CmppClient } from '../protocols/cmpp/client.js';
import {
  decodeCmppSubmitFast,
  encodeCmppConnect,
  encodeCmppSubmit,
} from '../protocols/cmpp/codec.js';
import { CmppMockServer } from '../protocols/cmpp/mock-server.js';
import { LengthPrefixedFrameParser } from '../protocols/frame-parser.js';
import { SgipClient } from '../protocols/sgip/client.js';
import {
  decodeSgipBind,
  decodeSgipHeader,
  encodeSgipBind,
  encodeSgipResultResp,
  encodeSgipSubmit,
} from '../protocols/sgip/codec.js';
import { SGIP_CMD } from '../protocols/sgip/constants.js';
import { SgipMockServer } from '../protocols/sgip/mock-server.js';
import { decodeSmgpSubmitFast } from '../protocols/smgp/codec.js';

function tmpDbPath(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return path.join(dir, 'test.sqlite');
}

describe('Stub Performance Optimizations (Zero-Copy, DelayWheel, Backpressure, SGIP Pool & Worker Threads)', () => {
  it('1. LengthPrefixedFrameParser handles fragmented chunks and 500 glued frames via pushInto & push', () => {
    const parser = new LengthPrefixedFrameParser(12, 65536);
    const frames: Buffer[] = [];
    for (let i = 1; i <= 500; i++) {
      const f = encodeCmppConnect({
        sequenceId: i,
        sourceAddr: '100001',
        sharedSecret: 'mock-secret',
        version: 'cmpp2',
        timestampStr: '1201120000',
        timestampNum: 1201120000,
      });
      frames.push(f);
    }
    const glued = Buffer.concat(frames);

    // Split arbitrarily into 7 irregular chunks (cutting across frame boundaries)
    const receivedSeqs: number[] = [];
    const cuts = [0, 7, 45, 513, 3333, 8191, 14000, glued.length];
    for (let i = 0; i < cuts.length - 1; i++) {
      const slice = glued.subarray(cuts[i], cuts[i + 1]);
      parser.pushInto(slice, (view) => {
        receivedSeqs.push(view.readUInt32BE(8));
      });
    }
    assert.equal(receivedSeqs.length, 500);
    assert.equal(receivedSeqs[0], 1);
    assert.equal(receivedSeqs[499], 500);

    // Backwards-compatible push() still copies safely
    const copied = parser.push(glued.subarray(0, frames[0].length * 3));
    assert.equal(copied.length, 3);
    assert.throws(() => parser.pushInto(Buffer.from([0, 0, 0, 4, 0, 0, 0, 0]), () => {}));
  });

  it('2. DelayWheel schedules, flushes, corks & clears batches accurately', async () => {
    const wheel = new DelayWheel(10, 512, 5000);
    let fired = 0;
    for (let i = 0; i < 1000; i++) {
      assert.equal(wheel.schedule(() => { fired++; }, (i % 4) * 10 + 10), true);
    }
    assert.equal(wheel.size(), 1000);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fired, 1000);
    assert.equal(wheel.size(), 0);

    // Clear cancels un-fired items
    let canceledFired = 0;
    for (let i = 0; i < 50; i++) {
      wheel.schedule(() => { canceledFired++; }, 200);
    }
    assert.equal(wheel.size(), 50);
    wheel.clear();
    assert.equal(wheel.size(), 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(canceledFired, 0);
  });

  it('3. StubEngine precompiled index fast-paths 0 rules and invalidates cleanly on setRules()', () => {
    const engine = new StubEngine();
    assert.equal(engine.hasContentKeywordRule('mock-cmpp2', 'cmpp2'), false);

    let contentCalled = false;
    const baseCfg = {
      id: 'mock-cmpp2',
      protocol: 'cmpp2' as const,
      name: 'CMPP2',
      host: '127.0.0.1',
      port: 7890,
      enabled: true,
      running: true,
      submitDelayMs: 0,
      submitFailRate: 0,
      submitErrorCode: 8,
      reportDelayMs: 10,
      reportFailRate: 0,
      reportErrorStat: 'UNDELIV',
      maxTps: 0,
      activeSessions: 0,
      totalReceived: 0,
      totalFailed: 0,
      totalReportsSent: 0,
    };

    const fastDec = engine.evaluateSubmit({
      instanceId: 'mock-cmpp2',
      protocol: 'cmpp2',
      config: baseCfg,
      phones: ['13800138000'],
      account: '100001',
      throttled: false,
      defaultThrottleCode: 8,
      defaultReportErrorCode: 5,
      getContent: () => {
        contentCalled = true;
        return '验证码 1234';
      },
    });
    assert.equal(fastDec.submitAction, 'accept');
    assert.equal(contentCalled, false);

    engine.setRules([
      {
        id: 'kw-1',
        name: '关键字拒收',
        instanceId: 'cmpp2',
        priority: 1,
        enabled: true,
        contentKeyword: '验证码',
        submitAction: 'reject',
        submitErrorCode: 88,
        reportAction: 'drop',
      },
    ]);
    assert.equal(engine.hasContentKeywordRule('mock-cmpp2', 'cmpp2'), true);

    const hitDec = engine.evaluateSubmit({
      instanceId: 'mock-cmpp2',
      protocol: 'cmpp2',
      config: baseCfg,
      phones: ['+8613800138000'],
      account: '100001',
      throttled: false,
      defaultThrottleCode: 8,
      defaultReportErrorCode: 5,
      getContent: () => '您的验证码为 8888',
    });
    assert.equal(hitDec.submitAction, 'reject');
    assert.equal(hitDec.submitErrorCode, 88);
    assert.equal(engine.getRulesWithHits()[0].hitCount, 1);
  });

  it('4. CmppMockServer enforces TCP backpressure protection under slow consumer conditions', async () => {
    const server = new CmppMockServer(
      'cmpp2',
      {
        id: 'mock-bp-test',
        protocol: 'cmpp2',
        name: 'Backpressure Test CMPP',
        host: '127.0.0.1',
        port: 0,
        enabled: true,
        running: false,
        performanceMode: true,
        submitDelayMs: 0,
        submitFailRate: 0,
        submitErrorCode: 8,
        reportDelayMs: 0,
        reportFailRate: 0,
        reportErrorStat: 'UNDELIV',
        maxTps: 0,
        maxWriteBufferBytes: 128, // Deliberately low threshold to trigger backpressure deterministically
        activeSessions: 0,
        totalReceived: 0,
        totalFailed: 0,
        totalReportsSent: 0,
      },
      { onInboxItem: () => {} }
    );

    await server.start();
    const listenAddr = (server as unknown as { server: net.Server }).server.address() as net.AddressInfo;

    const sock = net.createConnection({ host: '127.0.0.1', port: listenAddr.port });
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });

    // Pause socket reading so kernel/client receives slowly, filling server's writableLength
    sock.pause();
    const connectPkt = encodeCmppConnect({
      sequenceId: 1,
      sourceAddr: '100001',
      sharedSecret: 'mock-secret',
      version: 'cmpp2',
    });
    const batch: Buffer[] = [connectPkt];
    for (let i = 2; i <= 500; i++) {
      batch.push(
        encodeCmppSubmit(
          {
            sequenceId: i,
            msgId: Buffer.alloc(8),
            pkTotal: 1,
            pkNumber: 1,
            registeredDelivery: 1,
            msgLevel: 1,
            serviceId: 'SMSLAB',
            feeUserType: 2,
            feeTerminalId: '',
            tpPid: 0,
            tpUdhi: 0,
            msgFmt: 8,
            msgSrc: '100001',
            feeType: '01',
            feeCode: '000000',
            validTime: '',
            atTime: '',
            srcId: '10690000',
            destTerminalIds: ['13800138000'],
            msgContent: Buffer.from('00410042', 'hex'),
            reserveOrLinkId: '',
          },
          'cmpp2'
        )
      );
    }
    sock.write(Buffer.concat(batch));

    await new Promise((r) => setTimeout(r, 150));
    const cfg = server.getConfig();
    assert.ok((cfg.totalBackpressureDropped ?? 0) > 0, 'expected backpressure drops > 0');
    assert.ok((cfg.errorCodeCounts?.['BACKPRESSURE_DROP'] ?? 0) > 0);

    sock.destroy();
    await server.stop();
  });

  it('5. SgipMockServer opens multi-connection reverse callback pool (sgipCallbackPoolSize: 2)', async () => {
    let inboundCbConnections = 0;
    let totalReports = 0;
    const cbServer = net.createServer((sock) => {
      inboundCbConnections++;
      const parser = new LengthPrefixedFrameParser(20, 65536);
      sock.on('data', (chunk) => {
        parser.pushInto(chunk, (frame) => {
          const hdr = decodeSgipHeader(frame);
          if (hdr.commandId === SGIP_CMD.BIND) {
            sock.write(
              encodeSgipResultResp(SGIP_CMD.BIND_RESP, { seq: hdr.seq, result: 0, reserve: '' })
            );
          } else if (hdr.commandId === SGIP_CMD.REPORT) {
            totalReports++;
            sock.write(
              encodeSgipResultResp(SGIP_CMD.REPORT_RESP, { seq: hdr.seq, result: 0, reserve: '' })
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) => cbServer.listen(0, '127.0.0.1', resolve));
    const cbPort = (cbServer.address() as net.AddressInfo).port;

    const srv = new SgipMockServer(
      {
        id: 'mock-sgip-pool',
        protocol: 'sgip12',
        name: 'SGIP Pool Test',
        host: '127.0.0.1',
        port: 0,
        enabled: true,
        running: false,
        performanceMode: true,
        submitDelayMs: 0,
        submitFailRate: 0,
        submitErrorCode: 11,
        reportDelayMs: 0,
        reportFailRate: 0,
        reportErrorStat: 'UNDELIV',
        maxTps: 0,
        sgipCallbackHost: '127.0.0.1',
        sgipCallbackPort: cbPort,
        sgipCallbackPoolSize: 2,
        activeSessions: 0,
        totalReceived: 0,
        totalFailed: 0,
        totalReportsSent: 0,
      },
      { onInboxItem: () => {} }
    );
    await srv.start();
    const srvPort = ((srv as unknown as { server: net.Server }).server.address() as net.AddressInfo).port;

    const client = net.createConnection({ host: '127.0.0.1', port: srvPort });
    await new Promise<void>((resolve) => client.once('connect', resolve));

    const bind = encodeSgipBind({
      seq: { nodeId: 3000000001, timestamp: 1201120000, seqId: 1 },
      loginType: 1,
      loginName: '10003',
      loginPassword: 'mock-secret',
      reserve: '',
    });
    const submits: Buffer[] = [bind];
    for (let i = 2; i <= 21; i++) {
      submits.push(
        encodeSgipSubmit({
          seq: { nodeId: 3000000001, timestamp: 1201120000, seqId: i },
          spNumber: '10690000',
          chargeNumber: '000000000000000000000',
          userNumbers: ['13800138000'],
          corpId: '10003',
          serviceType: 'SMSLAB',
          feeType: 1,
          feeValue: '0',
          givenValue: '0',
          agentFlag: 0,
          morelatetoMTFlag: 2,
          priority: 1,
          expireTime: '',
          scheduleTime: '',
          reportFlag: 1,
          tpPid: 0,
          tpUdhi: 0,
          messageCoding: 0,
          messageType: 0,
          messageContent: Buffer.from('ok', 'ascii'),
          reserve: '',
        })
      );
    }
    client.write(Buffer.concat(submits));

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(inboundCbConnections, 2, 'should open 2 pooled callback TCP connections');
    assert.equal(totalReports, 20, 'should deliver all 20 SGIP reports across pool');

    client.destroy();
    await srv.stop();
    await new Promise<void>((resolve) => cbServer.close(() => resolve()));
  });

  it('6. Worker-thread isolated stub mode handles auth, rules, telemetry & shutdown end-to-end', async () => {
    const app = await createSmsLabApp({
      port: 0,
      dbPath: tmpDbPath('sms-lab-worker-'),
      mockHost: '127.0.0.1',
      basePortOffset: 23000,
      sgipCallbackPort: 31802,
      stubWorkers: true,
    });

    try {
      const statuses = app.mockManager.getStatuses();
      assert.equal(statuses.length, 4);
      assert.ok(statuses.every((s) => s.workerIsolated === true && s.running));

      await app.mockManager.updateInstance('mock-cmpp2', {
        authMode: 'strict',
        performanceMode: true,
        submitDelayMs: 0,
        reportDelayMs: 10,
      });

      app.mockManager.upsertRule({
        id: 'worker-rule-1',
        name: 'Worker 尾号拒收',
        instanceId: 'mock-cmpp2',
        priority: 1,
        enabled: true,
        phonePattern: '13900001111',
        submitAction: 'reject',
        submitErrorCode: 77,
        reportAction: 'drop',
      });

      const cmppCfg = app.mockManager.getStatuses().find((s) => s.id === 'mock-cmpp2')!;
      const client = new CmppClient({
        id: 'worker-test-ch',
        name: 'Worker Test CMPP2',
        protocol: 'cmpp2',
        host: '127.0.0.1',
        port: cmppCfg.port,
        account: '100001',
        password: 'mock-secret',
        spId: '10690000',
        serviceId: 'SMSLAB',
        nodeId: 3000000001,
        sgipCallbackHost: '127.0.0.1',
        sgipCallbackPort: 31802,
        windowSize: 32,
        heartbeatIntervalMs: 60000,
        reconnectEnabled: false,
        isBuiltinMock: false,
      });

      const reports: string[] = [];
      client.onReport = (r) => reports.push(r.stat);
      await client.connect();

      const okRes = await client.submit({
        destPhone: '13800138000',
        srcId: '10690000',
        serviceId: 'SMSLAB',
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('hello worker', 'ascii'),
      });
      assert.equal(okRes.result, 0);

      const rejRes = await client.submit({
        destPhone: '13900001111',
        srcId: '10690000',
        serviceId: 'SMSLAB',
        msgFmt: 0,
        tpUdhi: 0,
        pkTotal: 1,
        pkNumber: 1,
        payloadBytes: Buffer.from('blocked', 'ascii'),
      });
      assert.equal(rejRes.result, 77);

      await new Promise((r) => setTimeout(r, 320));
      assert.ok(reports.includes('DELIVRD'));
      const ruleHit = app.mockManager.listRules().find((r) => r.id === 'worker-rule-1')?.hitCount ?? 0;
      assert.equal(ruleHit, 1);

      await client.disconnect();
    } finally {
      await app.shutdown();
    }
  });

  it('7. SGIP shared callback server deduplicates reports across multiple concurrent connections', async () => {
    const app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 24100,
      sgipCallbackPort: 32902,
    });
    try {
      await app.mockManager.updateInstance('mock-sgip12', {
        submitDelayMs: 0,
        reportDelayMs: 10,
      });
      const sgipPort = app.mockManager.getStatuses().find((s) => s.protocol === 'sgip12')!.port;
      const baseCh = {
        id: 'sgip-multi-ch',
        name: 'SGIP Multi Conn',
        protocol: 'sgip12' as const,
        host: '127.0.0.1',
        port: sgipPort,
        account: '10003',
        password: 'mock-secret',
        spId: '10690003',
        serviceId: 'SMSLAB',
        nodeId: 3000000001,
        sgipCallbackHost: '127.0.0.1',
        sgipCallbackPort: 32902,
        windowSize: 32,
        heartbeatIntervalMs: 60000,
        reconnectEnabled: false,
        isBuiltinMock: false,
      };
      const c1 = new SgipClient(baseCh);
      const c2 = new SgipClient(baseCh);
      let r1 = 0;
      let r2 = 0;
      c1.onReport = () => { r1++; };
      c2.onReport = () => { r2++; };

      await c1.connect();
      await c2.connect();

      for (let i = 0; i < 5; i++) {
        await c1.submit({
          destPhone: '13800138001',
          srcId: '10690003',
          serviceId: 'SMSLAB',
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from(`c1-${i}`, 'ascii'),
        });
        await c2.submit({
          destPhone: '13800138002',
          srcId: '10690003',
          serviceId: 'SMSLAB',
          msgFmt: 0,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: Buffer.from(`c2-${i}`, 'ascii'),
        });
      }

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(r1, 5, 'client 1 should receive exactly its 5 reports');
      assert.equal(r2, 5, 'client 2 should receive exactly its 5 reports');

      await c1.disconnect();
      await c2.disconnect();
    } finally {
      await app.shutdown();
    }
  });

  it('8. Rejects ReDoS regex rules, preserves built-in channel protection, validates truncated frames & unique Prometheus labels', async () => {
    // ReDoS safety checks
    assert.equal(isSafeRegexPattern('/(a+)+$/'), false);
    assert.equal(isSafeRegexPattern('/(a|aa)+b/'), true); // simple alternation ok
    assert.equal(isSafeRegexPattern('/(\\w+)\\1/'), false); // backreference rejected
    assert.equal(isSafeRegexPattern('/^138\\d{8}$/'), true);

    // Truncated frame bounds checks
    assert.throws(() => decodeSgipBind(Buffer.alloc(25)), /Truncated SGIP_BIND/);
    assert.throws(() => decodeCmppSubmitFast(Buffer.alloc(40), 'cmpp2'), /Truncated CMPP_SUBMIT/);
    assert.throws(() => decodeSmgpSubmitFast(Buffer.alloc(50)), /Truncated SMGP_SUBMIT/);

    const app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 24200,
      sgipCallbackPort: 33002,
    });
    try {
      const baseUrl = `http://127.0.0.1:${app.port}`;

      // ReDoS regex rejected with HTTP 400
      const badRuleRes = await fetch(`${baseUrl}/api/stub/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'ReDoS Attack',
          instanceId: '*',
          priority: 1,
          enabled: true,
          contentKeyword: '/(a+)+$/',
          submitAction: 'reject',
          reportAction: 'drop',
        }),
      });
      assert.equal(badRuleRes.status, 400);

      // PUT on built-in channel preserves isBuiltinMock=true so DELETE still returns 400
      const chs = (await (await fetch(`${baseUrl}/api/channels`)).json()) as Array<{
        id: string;
        name: string;
        protocol: string;
        host: string;
        port: number;
      }>;
      const builtin = chs.find((c) => c.id === 'ch-mock-cmpp2')!;
      const putRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...builtin, isBuiltinMock: false }),
      });
      assert.equal(putRes.status, 200);
      const delRes = await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2`, { method: 'DELETE' });
      assert.equal(delRes.status, 400);

      // POST duplicate channel ID returns 409
      const dupRes = await fetch(`${baseUrl}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(builtin),
      });
      assert.equal(dupRes.status, 409);

      // Multi-instance same-protocol stub emits unique Prometheus label sets
      const extraRes = await fetch(`${baseUrl}/api/stub/instances`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          protocol: 'cmpp2',
          name: 'Extra CMPP2',
          host: '127.0.0.1',
          port: 32490,
        }),
      });
      assert.equal(extraRes.status, 201);
      const metricsText = await (await fetch(`${baseUrl}/metrics`)).text();
      const recvLines = metricsText
        .split('\n')
        .filter((l) => l.startsWith('sms_lab_mock_received_total{'));
      const uniqueKeys = new Set(recvLines.map((l) => l.split(' ')[0]));
      assert.equal(uniqueKeys.size, recvLines.length, 'Prometheus metric+label keys must be unique');
      assert.ok(recvLines.length >= 5);
    } finally {
      await app.shutdown();
    }
  });
});
