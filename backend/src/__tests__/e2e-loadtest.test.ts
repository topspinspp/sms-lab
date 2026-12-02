import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import type {
  ConformanceSuiteResult,
  MoMessageItem,
  MockInboxItem,
  SingleSendResult,
} from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';

describe('End-to-End 3-Carrier Protocol & Load Test Integration', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 11000;
  const SGIP_CB_PORT = 19802;

  before(async () => {
    appCtx = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: PORT_OFFSET,
      sgipCallbackPort: SGIP_CB_PORT,
    });
    baseUrl = `http://127.0.0.1:${appCtx.port}`;

    // Point seeded channels in memory DB to isolated test mock ports
    const channels = appCtx.db.listChannels();
    for (const ch of channels) {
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

  it('sends long SMS with complex ZWJ Emoji, rare CJK & special chars across CMPP2, CMPP3, SGIP12, SMGP3 with 100% lossless mock reassembly and delivery reports', async () => {
    const complexContent =
      '【全链路压测】长短信+复合Emoji校验：👨‍👩‍👧‍👦👩‍💻👍🏽🇨🇳1️⃣❤️‍🔥 ' +
      '生僻字：陶𠮷张𠀀王𪚥 ' +
      '特殊字符：\r\n\t€£¥™©®±×÷≠≤≥—… ' +
      '重复填充确保跨越多个分片边界测试！'.repeat(4);

    const channelIds = [
      'ch-mock-cmpp2',
      'ch-mock-cmpp3',
      'ch-mock-sgip12',
      'ch-mock-smgp3',
    ];

    for (let i = 0; i < channelIds.length; i++) {
      const chId = channelIds[i];
      const res = await fetch(`${baseUrl}/api/send-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: chId,
          phone: `1380013900${i}`,
          content: complexContent,
          encodingMode: 'ucs2',
          udhMode: i % 2 === 0 ? '6byte' : '7byte',
          waitReportMs: 2500,
        }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as SingleSendResult;
      assert.equal(data.success, true, `Failed on ${chId}: ${data.error}`);
      assert.ok(data.segmentResults.length >= 2);
      for (const seg of data.segmentResults) {
        assert.equal(seg.resultCode, 0);
        assert.equal(
          seg.reportStatus,
          'DELIVRD',
          `Missing DELIVRD report on ${chId} segment ${seg.index}`
        );
      }
      assert.equal(
        data.exactMatch,
        true,
        `Reassembled text mismatch on ${chId}: got "${data.mockInboxItem?.text}"`
      );
    }
  });

  it('executes multi-protocol concurrent load test, tracks reports, persists to SQLite and exports JSON/CSV/HTML', async () => {
    const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'E2E 四协议混压自动化验收',
        channelIds: [
          'ch-mock-cmpp2',
          'ch-mock-cmpp3',
          'ch-mock-sgip12',
          'ch-mock-smgp3',
        ],
        loadMode: 'constant',
        targetQps: 60,
        durationSec: 2,
        connectionsPerChannel: 1,
        windowSize: 32,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1390013',
        scenarios: [
          { templateId: 'tpl-normal-otp', weight: 1 },
          { templateId: 'tpl-long-marketing', weight: 1 },
          { templateId: 'tpl-emoji-zwj-boundary', weight: 1 },
          { templateId: 'tpl-rare-cjk', weight: 1 },
        ],
        enableReportTracking: true,
        drainTimeoutSec: 2,
      }),
    });
    assert.equal(startRes.status, 201);
    const createdRun = (await startRes.json()) as { id: string };

    // Wait for completion (2s run + <=2s drain)
    let finished = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const actRes = await fetch(`${baseUrl}/api/load-tests/active`);
      const act = (await actRes.json()) as { running: boolean };
      if (!act.running) {
        finished = true;
        break;
      }
    }
    assert.equal(finished, true, 'Load test did not finish in time');

    const detailRes = await fetch(`${baseUrl}/api/load-tests/${createdRun.id}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as {
      run: {
        status: string;
        summary: {
          totalLogicalSent: number;
          totalPduSent: number;
          submitSuccessRate: number;
          totalReportsDelivered: number;
          channelMetrics: Array<{ protocol: string; pduSent: number }>;
        };
      };
      snapshots: unknown[];
    };

    assert.equal(detail.run.status, 'completed');
    assert.ok(detail.run.summary.totalLogicalSent > 20);
    assert.ok(detail.run.summary.totalPduSent >= detail.run.summary.totalLogicalSent);
    assert.equal(detail.run.summary.submitSuccessRate, 100);
    assert.ok(detail.run.summary.totalReportsDelivered > 0);
    assert.equal(detail.run.summary.channelMetrics.length, 4);
    assert.ok(detail.snapshots.length >= 2);

    // Verify JSON, CSV, HTML export endpoints
    for (const fmt of ['json', 'csv', 'html'] as const) {
      const expRes = await fetch(
        `${baseUrl}/api/load-tests/${createdRun.id}/export?format=${fmt}`
      );
      assert.equal(expRes.status, 200);
      const body = await expRes.text();
      assert.ok(body.length > 100);
      if (fmt === 'html') {
        assert.ok(body.includes('SMS-Lab 三大运营商短信协议压测报告'));
      }
    }

    // Verify packet capture captured frames across protocols
    const pktRes = await fetch(`${baseUrl}/api/packets?limit=50`);
    assert.equal(pktRes.status, 200);
    const packets = (await pktRes.json()) as unknown[];
    assert.ok(packets.length > 10);
  });

  it('supports Templates and LoadTest Plans CRUD lifecycle', async () => {
    const createTplRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '自定义压测模板',
        category: 'normal',
        content: '【SMS-Lab】自定义内容 {seq}',
        encodingMode: 'auto',
        udhMode: '6byte',
      }),
    });
    assert.equal(createTplRes.status, 201);
    const tpl = (await createTplRes.json()) as { id: string; name: string };

    const updateTplRes = await fetch(`${baseUrl}/api/templates/${tpl.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '自定义压测模板-已修改',
        category: 'mixed',
        content: '【SMS-Lab】修改后内容 🎉 {seq}',
        encodingMode: 'ucs2',
        udhMode: '7byte',
      }),
    });
    assert.equal(updateTplRes.status, 200);
    const updatedTpl = (await updateTplRes.json()) as { name: string };
    assert.equal(updatedTpl.name, '自定义压测模板-已修改');

    const delTplRes = await fetch(`${baseUrl}/api/templates/${tpl.id}`, {
      method: 'DELETE',
    });
    assert.equal(delTplRes.status, 200);

    // Plans CRUD
    const planPayload = {
      name: '核心回归方案',
      description: '用于回归验证',
      config: {
        name: '核心回归方案',
        channelIds: ['ch-mock-cmpp2'],
        loadMode: 'constant',
        rateLimitUnit: 'pdu',
        batchPhonesPerSubmit: 1,
        targetQps: 30,
        stepStartQps: 10,
        stepIncrementQps: 10,
        stepIntervalSec: 5,
        stepMaxQps: 100,
        burstBaseQps: 10,
        burstPeakQps: 50,
        burstCycleSec: 10,
        burstPeakSec: 3,
        totalMessages: 50,
        durationSec: 5,
        connectionsPerChannel: 1,
        windowSize: 16,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1380013',
        phonePool: [],
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
        enableReportTracking: true,
        drainTimeoutSec: 2,
        normalizeCrlf: false,
      },
    };

    const createPlanRes = await fetch(`${baseUrl}/api/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(planPayload),
    });
    assert.equal(createPlanRes.status, 201);
    const createdPlan = (await createPlanRes.json()) as { id: string; name: string };

    const listPlansRes = await fetch(`${baseUrl}/api/plans`);
    assert.equal(listPlansRes.status, 200);
    const plansList = (await listPlansRes.json()) as Array<{ id: string }>;
    assert.ok(plansList.some((p) => p.id === createdPlan.id));

    const updPlanRes = await fetch(`${baseUrl}/api/plans/${createdPlan.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...planPayload, name: '核心回归方案V2' }),
    });
    assert.equal(updPlanRes.status, 200);
    const updPlan = (await updPlanRes.json()) as { name: string };
    assert.equal(updPlan.name, '核心回归方案V2');

    const delPlanRes = await fetch(`${baseUrl}/api/plans/${createdPlan.id}`, {
      method: 'DELETE',
    });
    assert.equal(delPlanRes.status, 200);
  });

  it('runs one-click full-scenario conformance suite across CMPP2 and SGIP12', async () => {
    for (const channelId of ['ch-mock-cmpp2', 'ch-mock-sgip12']) {
      const res = await fetch(`${baseUrl}/api/conformance/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelId, phone: '13800138123', waitReportMs: 1200 }),
      });
      assert.equal(res.status, 200);
      const report = (await res.json()) as ConformanceSuiteResult;
      assert.ok(report.totalCases >= 12);
      assert.equal(
        report.passedCases,
        report.totalCases,
        `Conformance failures on ${channelId}: ${JSON.stringify(
          report.cases.filter((c) => !c.passed)
        )}`
      );
      for (const c of report.cases) {
        assert.equal(c.passed, true);
        assert.ok(c.billingUnits >= 1);
      }
    }
  });

  it('pushes MO uplink messages including long MO across all 4 protocols', async () => {
    await fetch(`${baseUrl}/api/mo-inbox`, { method: 'DELETE' });
    const longMoText =
      '【上行长回复】用户从手机端回复长文本内容验证反向拆片与重组无损一致性！'.repeat(4);

    const cases = [
      { protocol: 'cmpp2', srcPhone: '13800130001', destId: '10690001', content: 'TD 退订' },
      { protocol: 'cmpp3', srcPhone: '13800130002', destId: '10690002', content: 'YES 🎉' },
      { protocol: 'sgip12', srcPhone: '13800130003', destId: '10690003', content: 'SGIP MO 回复' },
      { protocol: 'smgp3', srcPhone: '13800130004', destId: '10690004', content: longMoText },
    ] as const;

    for (const tc of cases) {
      const res = await fetch(`${baseUrl}/api/mock/${tc.protocol}/push-mo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          srcPhone: tc.srcPhone,
          destId: tc.destId,
          content: tc.content,
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; pushedSegments: number };
      assert.equal(body.ok, true);
      assert.ok(body.pushedSegments >= 1);
    }

    const inboxRes = await fetch(`${baseUrl}/api/mo-inbox`);
    assert.equal(inboxRes.status, 200);
    const moItems = (await inboxRes.json()) as MoMessageItem[];
    for (const tc of cases) {
      const found = moItems.find(
        (m) => m.protocol === tc.protocol && m.srcPhone === tc.srcPhone
      );
      assert.ok(found, `Missing MO message for ${tc.protocol}`);
      assert.equal(found.text, tc.content);
    }
  });

  it('supports batchPhonesPerSubmit, autoPrefix86, extCode, custom phone pool, packet search/export and Prometheus metrics', async () => {
    const origCh = appCtx.db.getChannel('ch-mock-cmpp2')!;
    try {
      await fetch(`${baseUrl}/api/channels/ch-mock-cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...origCh,
          autoPrefix86: true,
          extCode: '888',
        }),
      });
      await fetch(`${baseUrl}/api/mock/inbox`, { method: 'DELETE' });

      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '群发+86+扩展码+PDU口径验证',
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'fixed_count',
          rateLimitUnit: 'pdu',
          batchPhonesPerSubmit: 3,
          targetQps: 30,
          totalMessages: 2,
          durationSec: 5,
          connectionsPerChannel: 1,
          windowSize: 16,
          encodingMode: 'auto',
          udhMode: '6byte',
          phoneMode: 'pool',
          phonePrefix: '1380013',
          phonePool: ['13800137001', '13800137002', '13800137003'],
          scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
          enableReportTracking: true,
          drainTimeoutSec: 2,
        }),
      });
      assert.equal(startRes.status, 201);

      let finished = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
          running: boolean;
        };
        if (!act.running) {
          finished = true;
          break;
        }
      }
      assert.equal(finished, true);

      const inboxRes = await fetch(`${baseUrl}/api/mock/inbox?protocol=cmpp2`);
      const inbox = (await inboxRes.json()) as MockInboxItem[];
      for (const expectedPhone of ['8613800137001', '8613800137002', '8613800137003']) {
        const hit = inbox.find((item) => item.phone === expectedPhone);
        assert.ok(hit, `Expected batched +86 phone ${expectedPhone} in inbox`);
        assert.ok(hit.spId.endsWith('888'), `Expected extCode 888 suffix on ${hit.spId}`);
      }

      // Full-lifecycle packet search & JSON/TXT export
      const searchPktRes = await fetch(
        `${baseUrl}/api/packets?q=${encodeURIComponent('8613800137001')}&limit=20`
      );
      assert.equal(searchPktRes.status, 200);
      const matchedPkts = (await searchPktRes.json()) as unknown[];
      assert.ok(matchedPkts.length >= 1, 'Expected packet trace match for 8613800137001');

      const expJsonRes = await fetch(`${baseUrl}/api/packets/export?format=json&limit=20`);
      assert.equal(expJsonRes.status, 200);
      const jsonArr = JSON.parse(await expJsonRes.text()) as unknown[];
      assert.ok(Array.isArray(jsonArr) && jsonArr.length > 0);

      // Channel-based packet filtering & export
      const chSingleRes = await fetch(
        `${baseUrl}/api/packets?channelId=ch-mock-cmpp2&limit=50`
      );
      assert.equal(chSingleRes.status, 200);
      const chSinglePkts = (await chSingleRes.json()) as Array<{ channelId?: string }>;
      assert.ok(chSinglePkts.length >= 1, 'Expected ch-mock-cmpp2 packets');
      assert.ok(chSinglePkts.every((p) => p.channelId === 'ch-mock-cmpp2'));

      const chMultiRes = await fetch(
        `${baseUrl}/api/packets?channelIds=ch-mock-cmpp2,ch-mock-sgip12&limit=100`
      );
      assert.equal(chMultiRes.status, 200);
      const chMultiPkts = (await chMultiRes.json()) as Array<{ channelId?: string }>;
      assert.ok(chMultiPkts.length >= 1);
      assert.ok(
        chMultiPkts.every(
          (p) => p.channelId === 'ch-mock-cmpp2' || p.channelId === 'ch-mock-sgip12'
        )
      );

      const chExportRes = await fetch(
        `${baseUrl}/api/packets/export?format=json&channelId=ch-mock-cmpp2&limit=50`
      );
      assert.equal(chExportRes.status, 200);
      const chExportArr = JSON.parse(await chExportRes.text()) as Array<{ channelId?: string }>;
      assert.ok(chExportArr.length >= 1);
      assert.ok(chExportArr.every((p) => p.channelId === 'ch-mock-cmpp2'));

      const expTxtRes = await fetch(`${baseUrl}/api/packets/export?format=txt&limit=20`);
      assert.equal(expTxtRes.status, 200);
      assert.ok((await expTxtRes.text()).length > 50);

      // Prometheus /metrics
      const promRes = await fetch(`${baseUrl}/metrics`);
      assert.equal(promRes.status, 200);
      assert.ok((promRes.headers.get('content-type') ?? '').includes('text/plain'));
      const promBody = await promRes.text();
      assert.ok(promBody.includes('sms_lab_mock_gateway_up'));
      assert.ok(promBody.includes('sms_lab_loadtest_running'));
    } finally {
      appCtx.db.upsertChannel(origCh);
    }
  });

  it('triggers SLA circuit breaker, records failed samples, and delivers webhook notification', async () => {
    const receivedHooks: string[] = [];
    const hookServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        receivedHooks.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', () => resolve()));
    const hookPort = (hookServer.address() as { port: number }).port;

    try {
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submitFailRate: 1 }),
      });

      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'SLA 熔断告警演练',
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'constant',
          targetQps: 20,
          durationSec: 10,
          connectionsPerChannel: 1,
          windowSize: 16,
          encodingMode: 'auto',
          udhMode: '6byte',
          phoneMode: 'sequence',
          phonePrefix: '1380013',
          scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
          enableReportTracking: false,
          drainTimeoutSec: 0,
          sla: {
            enabled: true,
            minSuccessRatePct: 95,
            maxP99LatencyMs: 500,
            maxConsecutiveFailures: 5,
            autoStopOnBreach: true,
          },
          webhookUrl: `http://127.0.0.1:${hookPort}/hook`,
        }),
      });
      assert.equal(startRes.status, 201);
      const run = (await startRes.json()) as { id: string };

      let finished = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
          running: boolean;
        };
        if (!act.running) {
          finished = true;
          break;
        }
      }
      assert.equal(finished, true, 'SLA circuit breaker should stop the run quickly');

      const detailRes = await fetch(`${baseUrl}/api/load-tests/${run.id}`);
      const detail = (await detailRes.json()) as {
        run: {
          status: string;
          summary: { sla?: { breached: boolean; circuitBroken: boolean } };
          failedSamples?: unknown[];
        };
      };
      assert.equal(detail.run.status, 'stopped');
      assert.equal(detail.run.summary.sla?.breached, true);
      assert.equal(detail.run.summary.sla?.circuitBroken, true);
      assert.ok((detail.run.failedSamples?.length ?? 0) > 0);

      for (let i = 0; i < 15 && receivedHooks.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(receivedHooks.length >= 1, 'Expected Webhook POST after run completion');
      assert.ok(receivedHooks[0].includes('SLA 熔断告警演练'));
    } finally {
      await fetch(`${baseUrl}/api/mock/cmpp2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submitFailRate: 0 }),
      }).catch(() => {});
      await new Promise<void>((resolve) => hookServer.close(() => resolve()));
    }
  });

  it('7. Preserves accurate PDU pacing for multi-part SMS regardless of stub performanceMode', async () => {
    const runPduCase = async (perfEnabled: boolean) => {
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: perfEnabled }),
      });

      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `多片PDU精准控速(perf=${perfEnabled})`,
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'constant',
          rateLimitUnit: 'pdu',
          targetQps: 300,
          durationSec: 2,
          connectionsPerChannel: 2,
          windowSize: 64,
          encodingMode: 'auto',
          udhMode: '6byte',
          phoneMode: 'sequence',
          phonePrefix: '1380013',
          scenarios: [{ templateId: 'tpl-long-marketing', weight: 1 }],
          enableReportTracking: false,
          drainTimeoutSec: 1,
        }),
      });
      assert.equal(startRes.status, 201);
      const run = (await startRes.json()) as { id: string };

      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
          running: boolean;
        };
        if (!act.running) break;
      }

      const detailRes = await fetch(`${baseUrl}/api/load-tests/${run.id}`);
      const detail = (await detailRes.json()) as {
        run: {
          summary: {
            rateLimitUnit?: string;
            totalPduSent: number;
            totalLogicalSent: number;
            elapsedMs: number;
          };
        };
      };
      return detail.run.summary;
    };

    try {
      const perfOff = await runPduCase(false);
      const perfOn = await runPduCase(true);

      for (const s of [perfOff, perfOn]) {
        assert.equal(s.rateLimitUnit, 'pdu');
        // Multi-part template sends > 1 PDU per logical SMS
        assert.ok(s.totalPduSent > s.totalLogicalSent, 'Expected multi-part SMS PDU > logical');
        // At 300 PDU/s over 2s, totalPduSent should stay close to ~600 (not collapse from dropped tokens)
        assert.ok(
          s.totalPduSent >= 420 && s.totalPduSent <= 800,
          `Expected totalPduSent near 600 for 300 PDU/s * 2s, got ${s.totalPduSent} (logical=${s.totalLogicalSent})`
        );
      }
    } finally {
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }).catch(() => {});
    }
  });

  it('8. Supports client packetCaptureMode off/sample and multi-worker parallel load execution', async () => {
    try {
      // Enable stub performanceMode so only client packets could enter packetCapture
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      await fetch(`${baseUrl}/api/packets`, { method: 'DELETE' });

      // 8a. packetCaptureMode='off' with 2 parallel workers across CMPP2 + SGIP12 + SMGP3
      const offRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '多核Worker关闭抓包验证',
          channelIds: ['ch-mock-cmpp2', 'ch-mock-sgip12', 'ch-mock-smgp3'],
          loadMode: 'fixed_count',
          rateLimitUnit: 'pdu',
          targetQps: 400,
          totalMessages: 80,
          durationSec: 10,
          connectionsPerChannel: 2,
          windowSize: 64,
          encodingMode: 'auto',
          udhMode: '6byte',
          phoneMode: 'sequence',
          phonePrefix: '1380013',
          scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
          enableReportTracking: true,
          drainTimeoutSec: 2,
          packetCaptureMode: 'off',
          loadWorkers: 2,
        }),
      });
      assert.equal(offRes.status, 201);
      const offRun = (await offRes.json()) as { id: string };

      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
          running: boolean;
        };
        if (!act.running) break;
      }

      const offDetail = (await (await fetch(`${baseUrl}/api/load-tests/${offRun.id}`)).json()) as {
        run: {
          status: string;
          summary: {
            totalPduSent: number;
            totalPduSuccess: number;
            totalReportsDelivered: number;
          };
        };
      };
      assert.equal(offDetail.run.status, 'completed');
      assert.equal(offDetail.run.summary.totalPduSent, 80);
      assert.equal(offDetail.run.summary.totalPduSuccess, 80);
      assert.ok(
        offDetail.run.summary.totalReportsDelivered >= 70,
        `Expected async reports delivered across workers, got ${offDetail.run.summary.totalReportsDelivered}`
      );

      const pktsAfterOff = (await (await fetch(`${baseUrl}/api/packets?limit=100`)).json()) as unknown[];
      assert.equal(pktsAfterOff.length, 0, 'Expected zero captured packets when packetCaptureMode=off');

      // 8b. packetCaptureMode='sample' (1/20) captures a small sampled subset
      const sampleRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '抽样抓包验证',
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'fixed_count',
          targetQps: 400,
          totalMessages: 50,
          durationSec: 10,
          connectionsPerChannel: 1,
          windowSize: 64,
          encodingMode: 'auto',
          udhMode: '6byte',
          phoneMode: 'sequence',
          phonePrefix: '1380013',
          scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
          enableReportTracking: true,
          drainTimeoutSec: 2,
          packetCaptureMode: 'sample',
          packetSampleRate: 20,
          loadWorkers: 1,
        }),
      });
      assert.equal(sampleRes.status, 201);
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const act = (await (await fetch(`${baseUrl}/api/load-tests/active`)).json()) as {
          running: boolean;
        };
        if (!act.running) break;
      }
      const pktsAfterSample = (await (await fetch(`${baseUrl}/api/packets?limit=200`)).json()) as unknown[];
      assert.ok(
        pktsAfterSample.length >= 1 && pktsAfterSample.length <= 25,
        `Expected sampled packet count in [1..25], got ${pktsAfterSample.length}`
      );
    } finally {
      await fetch(`${baseUrl}/api/stub/performance-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }).catch(() => {});
    }
  });
});
