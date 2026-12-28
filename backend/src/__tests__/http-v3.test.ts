import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import type { ChannelConfig, MockGatewayConfig, StubTelemetrySnapshot } from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import {
  computeHttpV3MaxSockets,
  HttpV3Client,
  isLoopbackHost,
} from '../protocols/http-v3/client.js';
import {
  buildHttpV3AuthHeaders,
  computeHttpV3Sign,
  HTTP_V3_PATHS,
  inspectHttpV3Packet,
  parseHttpV3Timestamp,
  validateHttpV3Timer,
  verifyHttpV3Sign,
  encodeHttpV3Packet,
  HTTP_V3_CMD,
} from '../protocols/http-v3/codec.js';

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

describe('HTTP V3 (New SMS Platform) Protocol Codec, Server & Client Full-Stack Suite', () => {
  it('1. validates HMAC-SHA1 sign (hex/hex_upper/base64), timestamp, timer & packet inspector', () => {
    const appKey = 'ak_test_001';
    const appSecret = 'sec_secret_xyz';
    const ts = String(Date.now());

    for (const fmt of ['hex', 'hex_upper', 'base64'] as const) {
      const sign = computeHttpV3Sign(appKey, ts, appSecret, fmt);
      const ok = verifyHttpV3Sign(appKey, ts, sign, appSecret);
      assert.equal(ok.valid, true, `format ${fmt} should verify`);
      assert.equal(ok.matchedFormat, fmt);
    }

    assert.equal(verifyHttpV3Sign(appKey, ts, 'bad-sign', appSecret).valid, false);
    assert.equal(verifyHttpV3Sign(appKey, ts, computeHttpV3Sign(appKey, ts, 'wrong', 'hex'), appSecret).valid, false);

    assert.ok(parseHttpV3Timestamp(ts) !== null);
    assert.ok(parseHttpV3Timestamp('20251010120000') !== null);
    assert.equal(parseHttpV3Timestamp('not-a-ts'), null);

    const future = new Date(Date.now() + 3600_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    const futureStr = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())} ${pad(future.getHours())}:${pad(future.getMinutes())}:${pad(future.getSeconds())}`;
    assert.equal(validateHttpV3Timer(futureStr), 'ok');
    assert.equal(validateHttpV3Timer('2025/10/10 12:00:00'), 'TIMER_FORAMT_ERROR');
    assert.equal(validateHttpV3Timer('2020-01-01 00:00:00'), 'TIMER_OUT_ERROR');

    const frame = encodeHttpV3Packet({
      cmd: HTTP_V3_CMD.SEND_PERSONALITY_REQ,
      commandName: 'HTTP_V3_SEND_PERSONALITY',
      seq: 7,
      method: 'POST',
      path: HTTP_V3_PATHS.SEND_PERSONALITY,
      headers: { appKey, timestamp: ts, sign: 'abcdef0123456789001122334455' },
      body: {
        requestId: 'req-001',
        customerInfos: [{ phoneNumber: '13800138000', content: 'hello' }],
      },
    });
    const inspected = inspectHttpV3Packet(frame);
    assert.equal(inspected.commandName, 'HTTP_V3_SEND_PERSONALITY');
    assert.equal(inspected.sequenceId, 7);
    assert.ok(inspected.summary.includes('req-001'));
    assert.ok(inspected.fields.some((f) => f.name === 'header.appKey' && f.value === appKey));
  });

  it('2. serves all 6 HTTP V3 endpoints per PDF spec (auth, error codes, templates, retry x3 & MO)', async () => {
    const app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 28800,
      sgipCallbackPort: 37602,
      stubWorkers: false,
    });
    const apiBase = `http://127.0.0.1:${app.port}`;
    const v3Port = 37889;

    // Spin up a custom external customer callback server to verify auth headers, JSONArray body & 3x retry
    const reportDeliveries: Array<{ headers: http.IncomingHttpHeaders; body: unknown }> = [];
    const moDeliveries: Array<{ headers: http.IncomingHttpHeaders; body: unknown }> = [];
    let failFirstTwoReports = 2;

    const cbServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if ((req.url ?? '').includes('/mo')) {
          moDeliveries.push({ headers: req.headers, body: parsed });
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('SUCCESS');
        } else {
          reportDeliveries.push({ headers: req.headers, body: parsed });
          if (failFirstTwoReports > 0) {
            failFirstTwoReports--;
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('RETRY_ME');
          } else {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('SUCCESS');
          }
        }
      });
    });
    await new Promise<void>((resolve) => cbServer.listen(0, '127.0.0.1', () => resolve()));
    const cbAddr = cbServer.address() as { port: number };
    const reportCbUrl = `http://127.0.0.1:${cbAddr.port}/cb/report`;
    const moCbUrl = `http://127.0.0.1:${cbAddr.port}/cb/mo`;

    try {
      // Create strict HTTP V3 stub instance with fixed customer callback URLs
      const createRes = await postJson(`${apiBase}/api/stub/instances`, {
        id: 'mock-http-v3-spec',
        protocol: 'http_v3',
        name: 'HTTP V3 规范验证挡板',
        host: '127.0.0.1',
        port: v3Port,
        authMode: 'strict',
        defaultSecret: 'v3-secret-888',
        submitDelayMs: 0,
        reportDelayMs: 20,
        httpReportCallbackUrl: reportCbUrl,
        httpMoCallbackUrl: moCbUrl,
        httpV3StrictTimestamp: true,
      });
      assert.equal(createRes.status, 201);

      // Register SP account for strict mode
      const accRes = await postJson(`${apiBase}/api/stub/accounts`, {
        instanceId: 'mock-http-v3-spec',
        account: 'ak_cust_01',
        password: 'v3-secret-888',
        maxConnections: 0,
        allowedIps: ['127.0.0.1'],
        enabled: true,
      });
      assert.equal(accRes.status, 201);

      const stubBase = `http://127.0.0.1:${v3Port}`;

      // 2.1 Auth errors
      const missingKey = await postJson(`${stubBase}${HTTP_V3_PATHS.QUERY_TEMPLATE}`, { pageNum: 1, pageSize: 10 });
      assert.equal(missingKey.json.success, false);
      assert.equal(missingKey.json.code, 'APP_KEY_ERROR');

      const staleTs = String(Date.now() - 60_000);
      const staleRes = await postJson(
        `${stubBase}${HTTP_V3_PATHS.QUERY_TEMPLATE}`,
        { pageNum: 1, pageSize: 10 },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'hex', staleTs)
      );
      assert.equal(staleRes.json.code, 'TIMESTAMP_ERROR');

      const badSignRes = await postJson(
        `${stubBase}${HTTP_V3_PATHS.QUERY_TEMPLATE}`,
        { pageNum: 1, pageSize: 10 },
        { appKey: 'ak_cust_01', timestamp: String(Date.now()), sign: 'deadbeef' }
      );
      assert.equal(badSignRes.json.code, 'SIGN_ERROR');

      // 2.2 Query templates (4. 分页查询 & 5. 详情查询) using Base64 sign format
      const qList = await postJson(
        `${stubBase}${HTTP_V3_PATHS.QUERY_TEMPLATE}`,
        { pageNum: 1, pageSize: 10 },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'base64')
      );
      assert.equal(qList.json.success, true);
      assert.equal(qList.json.code, '0');
      const listResult = qList.json.result as { dataList: Array<{ templateCode: string }>; total: number };
      assert.ok(listResult.total >= 2);
      assert.ok(listResult.dataList.some((t) => t.templateCode === 'SMS_test'));

      const qDetail = await postJson(
        `${stubBase}${HTTP_V3_PATHS.QUERY_TEMPLATE_BY_CODE}`,
        { templateCode: 'SMS_123' },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'hex_upper')
      );
      assert.equal(qDetail.json.success, true);
      assert.equal((qDetail.json.result as { templateCode: string }).templateCode, 'SMS_123');

      const qMissing = await postJson(
        `${stubBase}${HTTP_V3_PATHS.QUERY_TEMPLATE_BY_CODE}`,
        { templateCode: 'SMS_DOES_NOT_EXIST' },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'hex')
      );
      assert.equal(qMissing.json.success, false);
      assert.equal(qMissing.json.code, 'PNY_TEMPLE_ERROR');

      // 2.3 Validation errors on sendPersonality
      const emptyPhones = await postJson(
        `${stubBase}${HTTP_V3_PATHS.SEND_PERSONALITY}`,
        { requestId: 'req-empty', customerInfos: [] },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'hex')
      );
      assert.equal(emptyPhones.json.code, 'PNY_SEND_EMTPTY_ERROR');

      const badTimer = await postJson(
        `${stubBase}${HTTP_V3_PATHS.SEND_PERSONALITY}`,
        {
          requestId: 'req-bad-timer',
          timer: 'invalid-date',
          customerInfos: [{ phoneNumber: '13800138000', content: 'hi' }],
        },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'hex')
      );
      assert.equal(badTimer.json.code, 'TIMER_FORAMT_ERROR');

      // 2.4 Send template SMS (2. 发送模板内容信息)
      const sendTplRes = await postJson(
        `${stubBase}${HTTP_V3_PATHS.SEND_TEMPLATE}`,
        {
          requestId: 'req-tpl-001',
          templateCode: 'SMS_123',
          signName: '新平台',
          customerInfos: [
            { phoneNumber: '15533388888', templateParam: '{"name":"张三","age":"18"}' },
            { phoneNumber: '15533399999', templateParam: '{"name":"李四","age":"20"}' },
          ],
        },
        buildHttpV3AuthHeaders('ak_cust_01', 'v3-secret-888', 'hex')
      );
      assert.equal(sendTplRes.json.success, true);
      assert.equal(sendTplRes.json.code, 'SUCCESS');
      const tplResult = sendTplRes.json.result as {
        bizId: string;
        customerResults: Array<{ phoneNumber: string; smsId: string }>;
      };
      assert.ok(tplResult.bizId);
      assert.equal(tplResult.customerResults.length, 2);

      // Wait for status report push + 2 retries (= 3 total deliveries until SUCCESS)
      const waitUntil = Date.now() + 3000;
      while (reportDeliveries.length < 3 && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(reportDeliveries.length, 3, 'Should retry status report push until SUCCESS (up to 3x)');
      const lastRpt = reportDeliveries[2];
      // Verify outbound callback carries valid HMAC-SHA1 auth headers
      const verifiedRptAuth = verifyHttpV3Sign(
        String(lastRpt.headers.appkey ?? ''),
        String(lastRpt.headers.timestamp ?? ''),
        String(lastRpt.headers.sign ?? ''),
        'v3-secret-888'
      );
      assert.equal(verifiedRptAuth.valid, true, 'Status report callback must be HMAC-SHA1 signed');
      assert.ok(Array.isArray(lastRpt.body));
      assert.equal((lastRpt.body as Array<Record<string, unknown>>).length, 2);
      assert.equal((lastRpt.body as Array<Record<string, unknown>>)[0].code, 'DELIVRD');

      // 2.5 Push MO (7. 接收上行)
      const moRes = await postJson(`${apiBase}/api/mock/http_v3/push-mo`, {
        instanceId: 'mock-http-v3-spec',
        srcPhone: '15533388888',
        destId: '123',
        content: '谢谢回复',
      });
      assert.equal(moRes.status, 200);
      const moWait = Date.now() + 2000;
      while (moDeliveries.length < 1 && Date.now() < moWait) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(moDeliveries.length, 1);
      const moItem = (moDeliveries[0].body as Array<Record<string, unknown>>)[0];
      assert.equal(moItem.phoneNumber, '15533388888');
      assert.equal(moItem.content, '谢谢回复');
      assert.equal(moItem.smsUpExtendCode, '123');
      assert.ok(typeof moItem.moTime === 'string');
    } finally {
      cbServer.closeAllConnections?.();
      await new Promise<void>((r) => cbServer.close(() => r()));
      await app.shutdown();
    }
  });

  it('3. runs full self-test loop (one-click preset, handshake, single-send, template mode & batched load test in worker-isolated mode)', async () => {
    const app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 29400,
      sgipCallbackPort: 38202,
      stubWorkers: true,
    });
    const apiBase = `http://127.0.0.1:${app.port}`;
    const v3Port = 38489;

    try {
      // 3.1 One-click self-test pair preset (idempotent)
      const pair1 = await postJson(`${apiBase}/api/stub/presets/http-v3-pair`, {
        port: v3Port,
        appKey: '100001',
        appSecret: 'mock-secret',
        sendMode: 'personality',
        signFormat: 'hex',
      });
      assert.equal(pair1.status, 201);
      assert.equal(pair1.json.stubCreated, true);
      assert.equal(pair1.json.channelCreated, true);
      const channelId = (pair1.json.channel as { id: string }).id;

      // Second call must be idempotent (HTTP 200)
      const pair2 = await postJson(`${apiBase}/api/stub/presets/http-v3-pair`, { port: v3Port });
      assert.equal(pair2.status, 200);
      assert.equal(pair2.json.stubCreated, false);
      assert.equal(pair2.json.channelCreated, false);

      // 3.2 Channel handshake inspection (/inter/sms/V3/querySmsTemplate)
      const testRes = await postJson(`${apiBase}/api/channels/${channelId}/test`, {});
      assert.equal(testRes.status, 200);
      assert.equal(testRes.json.ok, true);

      // 3.3 Single send verification (including long SMS reassembly + report tracking)
      const longMsg = '【新短信平台V3】尊敬的客户，这是一条超过七十字的长短信自测内容，包含复杂表情👨‍👩‍👧‍👦与生僻字𠮷，验证客户端与挡板服务端无损收发与状态报告回执闭环。';
      const singleRes = await postJson(`${apiBase}/api/send-single`, {
        channelId,
        phone: '13900139001',
        content: longMsg,
        encodingMode: 'auto',
        udhMode: '6byte',
        waitReportMs: 2500,
      });
      assert.equal(singleRes.status, 200);
      assert.equal(singleRes.json.success, true);
      assert.equal(singleRes.json.exactMatch, true);
      const segs = singleRes.json.segmentResults as Array<{ reportStatus?: string }>;
      assert.ok(segs.length >= 2);
      assert.ok(segs.every((s) => s.reportStatus === 'DELIVRD'));

      // 3.3b Also verify template mode (/inter/sms/V3/send) + base64 HMAC-SHA1 sign via a second channel
      const tplChannelRes = await postJson(`${apiBase}/api/channels`, {
        name: '本机 HTTP V3 模板模式通道',
        protocol: 'http_v3',
        host: '127.0.0.1',
        port: v3Port,
        account: '100001',
        password: 'mock-secret',
        spId: '10690000',
        serviceId: 'SMSV3',
        httpV3SendMode: 'template',
        httpV3TemplateCode: 'SMS_123',
        httpV3SignName: '测试签名',
        httpV3SignFormat: 'base64',
        windowSize: 32,
        connections: 2,
      });
      assert.equal(tplChannelRes.status, 201);
      const tplChId = (tplChannelRes.json as { id: string }).id;
      const tplSingle = await postJson(`${apiBase}/api/send-single`, {
        channelId: tplChId,
        phone: '13900139002',
        content: '{"name":"王五","age":"28"}',
        encodingMode: 'auto',
        udhMode: '6byte',
        waitReportMs: 2500,
      });
      assert.equal(tplSingle.status, 200);
      assert.equal(tplSingle.json.success, true);
      const tplSegs = tplSingle.json.segmentResults as Array<{ reportStatus?: string }>;
      assert.equal(tplSegs.length, 1);
      assert.equal(tplSegs[0].reportStatus, 'DELIVRD');

      // 3.4 Batched load test (batchPhonesPerSubmit=3 -> 1 request returns 3 smsIds & 3 reports!)
      const startLoad = await postJson(`${apiBase}/api/load-tests/start`, {
        name: 'HTTP V3 自测批量压测',
        channelIds: [channelId],
        loadMode: 'fixed_count',
        rateLimitUnit: 'logical',
        targetQps: 100,
        totalMessages: 12,
        durationSec: 10,
        connectionsPerChannel: 2,
        windowSize: 32,
        batchPhonesPerSubmit: 3,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1391000',
        phonePool: [],
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
        enableReportTracking: true,
        drainTimeoutSec: 2,
        normalizeCrlf: false,
        packetCaptureMode: 'all',
        loadWorkers: 1,
      });
      assert.equal(startLoad.status, 201);
      const runId = String(startLoad.json.id ?? (startLoad.json.run as { id?: string } | undefined)?.id ?? '');
      assert.ok(runId, 'startLoad should return run id');

      // Poll until load test finishes
      const deadline = Date.now() + 10_000;
      let runObj: Record<string, unknown> = {};
      while (Date.now() < deadline) {
        const r = await fetch(`${apiBase}/api/load-tests/${runId}`);
        const detail = (await r.json()) as { run?: Record<string, unknown> } & Record<string, unknown>;
        runObj = detail.run ?? detail;
        if (runObj.status === 'completed' || runObj.status === 'failed') break;
        await new Promise((res) => setTimeout(res, 100));
      }
      assert.equal(runObj.status, 'completed');
      const summary = runObj.summary as {
        totalPduSuccess: number;
        totalPduFailed: number;
        totalReportsDelivered: number;
        avgPduTps?: number;
        peakPduTps?: number;
        submitLatency: {
          count?: number;
          p75?: number;
          stdDev?: number;
          buckets?: Array<{ label: string; count: number; pct: number }>;
        };
        reportLatency: {
          count?: number;
          buckets?: Array<{ label: string; count: number; pct: number }>;
        };
      };
      assert.equal(summary.totalPduSuccess, 12);
      assert.equal(summary.totalPduFailed, 0);
      assert.equal(summary.totalReportsDelivered, 36, '12 batches × 3 phones = 36 delivered reports');
      assert.ok((summary.avgPduTps ?? 0) > 0, 'avgPduTps should be positive');
      assert.ok((summary.peakPduTps ?? 0) > 0, 'peakPduTps should be positive');
      assert.equal(summary.submitLatency.buckets?.length, 9);
      assert.equal(
        summary.submitLatency.buckets?.reduce((sum, b) => sum + b.count, 0),
        12,
        'Submit latency bucket counts must sum exactly to totalPduSuccess'
      );
      assert.equal(summary.reportLatency.buckets?.length, 8);
      assert.equal(
        summary.reportLatency.buckets?.reduce((sum, b) => sum + b.count, 0),
        36,
        'Report latency bucket counts must sum exactly to totalReportsDelivered'
      );

      // Verify CSV & HTML exports include latency distribution sections
      const csvText = await (await fetch(`${apiBase}/api/load-tests/${runId}/export?format=csv`)).text();
      assert.ok(csvText.includes('Submit 响应延迟分布'));
      assert.ok(csvText.includes('状态回执延迟分布'));
      const htmlText = await (await fetch(`${apiBase}/api/load-tests/${runId}/export?format=html`)).text();
      assert.ok(htmlText.includes('Submit 响应各时间延迟分布'));
      assert.ok(htmlText.includes('状态回执各时间延迟分布'));

      // 3.5 Verify stub telemetry recorded report RESP latency & packets captured for http_v3
      await new Promise((r) => setTimeout(r, 300));
      const stubList = (await (await fetch(`${apiBase}/api/stub/instances`)).json()) as Array<{
        id: string;
        totalReceived: number;
        totalReportsSent: number;
        reportRespLatencyOverall?: { count: number };
      }>;
      const v3Stub = stubList.find((s) => s.id === 'mock-http-v3');
      assert.ok(v3Stub);
      assert.ok(v3Stub.totalReceived >= 14);
      assert.ok(v3Stub.totalReportsSent >= 36);
      assert.ok((v3Stub.reportRespLatencyOverall?.count ?? 0) > 0, 'Worker-isolated HTTP V3 stub must track report RESP latency');

      const packets = (await (await fetch(`${apiBase}/api/packets?protocol=http_v3&limit=200`)).json()) as Array<{
        protocol: string;
        commandName: string;
      }>;
      assert.ok(packets.length > 0);
      assert.ok(packets.some((p) => p.commandName === 'HTTP_V3_SEND_PERSONALITY'));
      assert.ok(packets.some((p) => p.commandName === 'HTTP_V3_REPORT_CALLBACK'));

      // 3.6 Integration Workbench: diagnose, remote templates, idempotency, callback receiver, no-split long SMS & dual TPS
      const errCodesRes = await fetch(`${apiBase}/api/http-v3/error-codes`);
      assert.equal(errCodesRes.status, 200);
      const errCodesList = (await errCodesRes.json()) as Array<{ code: string; numeric: number }>;
      assert.equal(errCodesList.length, 25);

      const chBefore = (await (await fetch(`${apiBase}/api/channels`)).json()) as Array<
        Record<string, unknown>
      >;
      const v3Ch = chBefore.find((c) => c.id === 'ch-mock-http-v3')!;
      const updChResp = await fetch(`${apiBase}/api/channels/ch-mock-http-v3`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...v3Ch,
          httpBasePath: '/gw-proxy',
          httpV3NoSplitLongSms: true,
          httpV3BizProperties: 'trace_v3_wb',
        }),
      });
      assert.equal(updChResp.status, 200);
      const updChJson = (await updChResp.json()) as Record<string, unknown>;
      assert.equal(updChJson.httpBasePath, '/gw-proxy');
      assert.equal(updChJson.httpV3NoSplitLongSms, true);

      const diag = await postJson(`${apiBase}/api/http-v3/diagnose`, {
        channelId: 'ch-mock-http-v3',
      });
      assert.equal(diag.status, 200);
      assert.equal(diag.json.ok, true);
      assert.ok(String(diag.json.curlCommand).includes('curl -X POST'));
      assert.ok(String(diag.json.endpointUrl).includes('/gw-proxy/inter/sms/V3/querySmsTemplate'));

      const tplListRes = await postJson(
        `${apiBase}/api/http-v3/channels/ch-mock-http-v3/templates`,
        { pageNum: 1, pageSize: 10 }
      );
      assert.equal(tplListRes.status, 200);
      assert.equal(tplListRes.json.success, true);
      const tplDetailRes = await postJson(
        `${apiBase}/api/http-v3/channels/ch-mock-http-v3/templates/SMS_OTP`,
        {}
      );
      assert.equal(tplDetailRes.status, 200);
      assert.equal(tplDetailRes.json.success, true);

      const cbStart = await postJson(`${apiBase}/api/http-v3/callback-receiver/start`, {
        listenHost: '127.0.0.1',
        listenPort: 0,
        verifySign: true,
        appKey: '100001',
        appSecret: 'mock-secret',
        strictTimestamp: true,
      });
      assert.equal(cbStart.status, 200);
      assert.equal(cbStart.json.running, true);
      assert.ok(String(cbStart.json.reportUrl).endsWith('/callback/report'));

      const idemRes = await postJson(
        `${apiBase}/api/http-v3/channels/ch-mock-http-v3/idempotency-test`,
        {
          phone: '13800138888',
          content: '【SMS-Lab】幂等与透传测试',
          bizProperties: 'trace_v3_wb',
        }
      );
      assert.equal(idemRes.status, 200);
      assert.equal((idemRes.json.firstCall as { code: string }).code, 'SUCCESS');
      assert.equal((idemRes.json.secondCall as { code: string }).code, 'SUCCESS');

      await new Promise((r) => setTimeout(r, 250));
      const cbAfter = (await (await fetch(`${apiBase}/api/http-v3/callback-receiver`)).json()) as {
        totalReportItems: number;
        signPassed: number;
        signFailed: number;
        bizPropertiesCount: number;
      };
      assert.ok(cbAfter.totalReportItems >= 2, 'Persistent callback receiver should receive reports');
      assert.ok(cbAfter.signPassed >= 1, 'Inbound signature check should pass');
      assert.equal(cbAfter.signFailed, 0);
      assert.ok(cbAfter.bizPropertiesCount >= 2, 'bizProperties should round-trip into callback');

      await postJson(`${apiBase}/api/http-v3/callback-receiver/stop`, {});

      const longText150 = '【SMS-Lab】这是一条超过七十字的长短信整包直发验证文本。'.repeat(6);
      assert.ok(longText150.length > 140 && longText150.length <= 1000);
      const unsplitRes = await postJson(`${apiBase}/api/send-single`, {
        channelId: 'ch-mock-http-v3',
        phone: '13800139999',
        content: longText150,
        encodingMode: 'auto',
        udhMode: '6byte',
        waitReportMs: 800,
      });
      assert.equal(unsplitRes.status, 200);
      assert.equal(unsplitRes.json.success, true);
      assert.equal(
        (unsplitRes.json.segmentResults as unknown[]).length,
        1,
        'httpV3NoSplitLongSms must send <=1000-char SMS as 1 single HTTP request'
      );

      const prevSummary = runObj.summary as { totalSmsCount?: number; avgSmsTps?: number };
      assert.equal(prevSummary.totalSmsCount, 36);
      assert.ok((prevSummary.avgSmsTps ?? 0) > (summary.avgPduTps ?? 0));

      // 3.7 Heterogeneous mixed-scenario run (batch 50 + notify 10 + otp 1) under rateLimitUnit='sms'
      const mixStart = await postJson(`${apiBase}/api/load-tests/start`, {
        name: 'HTTP V3 混合方案三类测试',
        channelIds: [channelId],
        loadMode: 'constant',
        rateLimitUnit: 'sms',
        targetQps: 1000,
        totalMessages: 1000,
        durationSec: 2,
        connectionsPerChannel: 2,
        windowSize: 32,
        batchPhonesPerSubmit: 1,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1392000',
        phonePool: [],
        scenarios: [
          {
            templateId: 'v3-batch',
            category: 'batch',
            batchSize: 50,
            weight: 50,
            customContent: '【SMS-Lab】批量营销文案，退订回T',
          },
          {
            templateId: 'v3-notify',
            category: 'notify',
            batchSize: 10,
            weight: 30,
            customContent: '【SMS-Lab】订单ORD{{seq}}已发货，手机{{phone}}',
          },
          {
            templateId: 'v3-otp',
            category: 'otp',
            batchSize: 1,
            weight: 20,
            customContent: '【SMS-Lab】验证码{{rand6}}，5分钟有效',
          },
        ],
        enableReportTracking: true,
        drainTimeoutSec: 2,
        normalizeCrlf: false,
        packetCaptureMode: 'off',
        loadWorkers: 1,
      });
      assert.equal(mixStart.status, 201);
      const mixId = String(mixStart.json.id);
      let mixObj: Record<string, unknown> = {};
      const mixDeadline = Date.now() + 10_000;
      while (Date.now() < mixDeadline) {
        const r = await fetch(`${apiBase}/api/load-tests/${mixId}`);
        const d = (await r.json()) as { run?: Record<string, unknown> };
        mixObj = d.run ?? {};
        if (mixObj.status === 'completed' || mixObj.status === 'failed') break;
        await new Promise((res) => setTimeout(res, 100));
      }
      assert.equal(mixObj.status, 'completed');
      const mixSum = mixObj.summary as {
        phoneReturnRate?: number;
        totalBilledCost?: number;
        duplicateReportRate?: number;
        reportRecoveryRate?: number;
        categoryMetrics?: Array<{ category: string; returnedSmsIds: number; deliveryRate: number }>;
        acceptanceChecks?: Array<{ key: string; passed: boolean }>;
      };
      assert.equal(mixSum.phoneReturnRate, 100);
      assert.ok((mixSum.totalBilledCost ?? 0) > 0);
      assert.equal(mixSum.duplicateReportRate, 0);
      assert.ok((mixSum.reportRecoveryRate ?? 0) >= 99);
      assert.ok((mixSum.categoryMetrics?.length ?? 0) >= 2, 'Should produce per-category breakdown');
      assert.ok((mixSum.acceptanceChecks?.length ?? 0) >= 7, 'Should evaluate acceptance checks');
    } finally {
      await app.shutdown();
    }
  });

  it('4. supports high-concurrency HTTP V3 socket pools (1..2000), dynamic OS/loopback maxSockets policy, multi-worker sharding & socket telemetry', async () => {
    // 4.1 Pure function tests: isLoopbackHost & computeHttpV3MaxSockets
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('127.0.1.1'), true);
    assert.equal(isLoopbackHost('api.customer.com'), false);
    assert.equal(isLoopbackHost('10.20.30.40'), false);

    assert.equal(
      computeHttpV3MaxSockets({
        hostname: '127.0.0.1',
        requestedSockets: 1000,
        workerCount: 8,
        platform: 'win32',
      }),
      24
    );
    assert.equal(
      computeHttpV3MaxSockets({
        hostname: 'localhost',
        requestedSockets: 1000,
        workerCount: 1,
        platform: 'win32',
      }),
      128
    );
    assert.equal(
      computeHttpV3MaxSockets({
        hostname: 'sms.customer.com',
        requestedSockets: 250,
        workerCount: 8,
        platform: 'win32',
      }),
      250
    );
    assert.equal(
      computeHttpV3MaxSockets({
        hostname: '127.0.0.1',
        requestedSockets: 1500,
        workerCount: 1,
        platform: 'linux',
      }),
      1500
    );
    assert.equal(
      computeHttpV3MaxSockets({
        hostname: 'sms.customer.com',
        requestedSockets: 2500,
        workerCount: 4,
        platform: 'linux',
      }),
      2000
    );

    // 4.2 End-to-end API validation, 1..2000 HTTP V3 channel config, multi-worker sharding & telemetry
    const app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 29600,
      sgipCallbackPort: 38402,
      stubWorkers: true,
    });
    const apiBase = `http://127.0.0.1:${app.port}`;
    const v3Port = 38589;

    try {
      const pair = await postJson(`${apiBase}/api/stub/presets/http-v3-pair`, {
        port: v3Port,
        appKey: '100001',
        appSecret: 'mock-secret',
        sendMode: 'personality',
        signFormat: 'hex',
      });
      assert.equal(pair.status, 201);
      const v3ChannelId = (pair.json.channel as { id: string }).id;

      // HTTP V3 accepts up to 2000 connections, rejects 2001; CMPP2 still rejects 201
      const highV3Ch = await postJson(`${apiBase}/api/channels`, {
        name: '公网高并发 HTTP V3 通道',
        protocol: 'http_v3',
        host: 'sms-api.example.com',
        port: 443,
        account: '100001',
        password: 'mock-secret',
        connections: 1500,
        windowSize: 64,
      });
      assert.equal(highV3Ch.status, 201);
      assert.equal(highV3Ch.json.connections, 1500);
      const highV3Id = String(highV3Ch.json.id);

      const overV3Ch = await postJson(`${apiBase}/api/channels`, {
        name: '超限 HTTP V3',
        protocol: 'http_v3',
        host: 'sms-api.example.com',
        port: 443,
        connections: 2001,
      });
      assert.equal(overV3Ch.status, 400);

      const overCmppCh = await postJson(`${apiBase}/api/channels`, {
        name: '超限 CMPP2',
        protocol: 'cmpp2',
        host: '127.0.0.1',
        port: 29600 + 7890,
        connections: 201,
      });
      assert.equal(overCmppCh.status, 400);

      // Mixed CMPP2 + HTTP V3 load test with connectionsPerChannel > 200 must return 400
      const mixedBadStart = await postJson(`${apiBase}/api/load-tests/start`, {
        name: '混选超限拦截检查',
        channelIds: ['ch-mock-cmpp2', v3ChannelId],
        connectionsPerChannel: 500,
        useChannelConnections: false,
        durationSec: 2,
        targetQps: 10,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      });
      assert.equal(mixedBadStart.status, 400);

      // Pure HTTP V3 multi-worker run with 120 connections across 4 workers (30/worker <= win32 loopback cap)
      const highLoadStart = await postJson(`${apiBase}/api/load-tests/start`, {
        name: 'HTTP V3 120 连接 4 Worker 遥测测试',
        channelIds: [v3ChannelId],
        loadMode: 'fixed_count',
        rateLimitUnit: 'logical',
        targetQps: 200,
        totalMessages: 40,
        durationSec: 5,
        connectionsPerChannel: 120,
        windowSize: 64,
        batchPhonesPerSubmit: 1,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1393000',
        phonePool: [],
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
        enableReportTracking: true,
        drainTimeoutSec: 2,
        normalizeCrlf: false,
        packetCaptureMode: 'off',
        loadWorkers: 4,
      });
      assert.equal(highLoadStart.status, 201);
      const runId = String(highLoadStart.json.id);

      let runObj: Record<string, unknown> = {};
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const r = await fetch(`${apiBase}/api/load-tests/${runId}`);
        const d = (await r.json()) as { run?: Record<string, unknown> };
        runObj = d.run ?? {};
        if (runObj.status === 'completed' || runObj.status === 'failed') break;
        await new Promise((res) => setTimeout(res, 100));
      }
      assert.equal(runObj.status, 'completed');
      const sum = runObj.summary as {
        totalPduSuccess: number;
        totalPduFailed: number;
        channelMetrics: Array<{
          channelId: string;
          httpMaxSockets?: number;
          httpActiveSockets?: number;
          httpFreeSockets?: number;
          httpQueuedRequests?: number;
        }>;
      };
      assert.equal(sum.totalPduSuccess, 40);
      assert.equal(sum.totalPduFailed, 0);
      const cm = sum.channelMetrics.find((c) => c.channelId === v3ChannelId);
      assert.ok(cm, 'channelMetrics should contain HTTP V3 channel');
      assert.equal(cm.httpMaxSockets, 120, '4 workers × 30 sockets should aggregate to 120');
      assert.notEqual(cm.httpActiveSockets, undefined);
      assert.notEqual(cm.httpFreeSockets, undefined);
      assert.equal(cm.httpQueuedRequests, 0);

      // Cleanup temporary high-concurrency channel
      await fetch(`${apiBase}/api/channels/${highV3Id}`, { method: 'DELETE' });
    } finally {
      await app.shutdown();
    }
  });

  it('5. tracks live HTTP V3 stub activeTcpConnections, inFlightRequests, carrier telemetry & drops to 0 on disconnect', async () => {
    const app = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: 29800,
      sgipCallbackPort: 38602,
      stubWorkers: true,
    });
    const apiBase = `http://127.0.0.1:${app.port}`;
    const v3Port = 38789;
    let client: HttpV3Client | null = null;

    const waitForMock = async (
      predicate: (v3Mock: MockGatewayConfig) => boolean,
      timeoutMs = 2500
    ): Promise<MockGatewayConfig> => {
      const deadline = Date.now() + timeoutMs;
      let latest: MockGatewayConfig | undefined;
      while (Date.now() < deadline) {
        const list = (await (await fetch(`${apiBase}/api/mock`)).json()) as MockGatewayConfig[];
        latest = list.find((m) => m.protocol === 'http_v3');
        if (latest && predicate(latest)) return latest;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for HTTP V3 mock state; latest=${JSON.stringify(latest)}`);
    };

    try {
      const pair = await postJson(`${apiBase}/api/stub/presets/http-v3-pair`, {
        port: v3Port,
        appKey: '100001',
        appSecret: 'mock-secret',
        sendMode: 'personality',
        signFormat: 'hex',
      });
      assert.equal(pair.status, 201);
      const ch = pair.json.channel as ChannelConfig;

      client = new HttpV3Client(ch, { socketPoolSize: 8, workerCount: 1 });
      await client.connect();

      const connectedMock = await waitForMock(
        (m) => (m.activeTcpConnections ?? 0) >= 1 && (m.activeSessions ?? 0) >= 1
      );
      assert.ok((connectedMock.activeTcpConnections ?? 0) >= 1);
      assert.ok((connectedMock.activeSessions ?? 0) >= 1);
      assert.equal(typeof connectedMock.inFlightRequests, 'number');
      assert.ok(connectedMock.sessions && connectedMock.sessions.length >= 1);
      assert.ok((connectedMock.sessions[0].tcpConnections ?? 0) >= 1);

      const telemetry = (await (
        await fetch(`${apiBase}/api/stub/telemetry`)
      ).json()) as StubTelemetrySnapshot;
      assert.ok((telemetry.totalTcpConnections ?? 0) >= 1);
      const httpCarrier = telemetry.carriers.find((c) => c.carrier === 'http');
      assert.ok(httpCarrier, 'Telemetry carriers should include http carrier when HTTP V3 stub exists');
      assert.ok((httpCarrier.activeTcpConnections ?? 0) >= 1);

      const cbReceiver = (await (
        await fetch(`${apiBase}/api/http-v3/callback-receiver`)
      ).json()) as { activeTcpConnections?: number };
      assert.equal(typeof cbReceiver.activeTcpConnections, 'number');

      await client.disconnect();
      client = null;

      const disconnectedMock = await waitForMock(
        (m) => (m.activeTcpConnections ?? -1) === 0 && (m.activeSessions ?? -1) === 0
      );
      assert.equal(disconnectedMock.activeTcpConnections, 0);
      assert.equal(disconnectedMock.activeSessions, 0);
    } finally {
      if (client) await client.disconnect().catch(() => {});
      await app.shutdown();
    }
  });
});
