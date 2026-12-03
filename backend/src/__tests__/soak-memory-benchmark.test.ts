import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { after, before, describe, it } from 'node:test';
import type { TestRunRecord } from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 80
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

describe('P2: High-Throughput Soak Test, Memory Stability & Event-Loop Latency Guard', () => {
  let appCtx: Awaited<ReturnType<typeof createSmsLabApp>>;
  let baseUrl = '';

  const PORT_OFFSET = 38000;
  const SGIP_CB_PORT = 46802;
  // Default 5s for fast CI runs; override via SMS_LAB_SOAK_SEC=60 for extended pre-release soak
  const SOAK_SEC = Math.max(4, Number(process.env.SMS_LAB_SOAK_SEC) || 5);

  before(async () => {
    appCtx = await createSmsLabApp({
      port: 0,
      dbPath: ':memory:',
      mockHost: '127.0.0.1',
      basePortOffset: PORT_OFFSET,
      sgipCallbackPort: SGIP_CB_PORT,
      stubWorkers: true,
    });
    baseUrl = `http://127.0.0.1:${appCtx.port}`;

    for (const ch of appCtx.db.listChannels()) {
      appCtx.db.upsertChannel({
        ...ch,
        port: ch.port + PORT_OFFSET,
        sgipCallbackPort: SGIP_CB_PORT,
      });
    }
    await fetch(`${baseUrl}/api/stub/performance-mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
  });

  after(async () => {
    await appCtx.shutdown();
  });

  it(`sustains high-throughput multi-worker soak for ${SOAK_SEC}s with bounded heap growth, healthy event loop & zero leaked sockets`, async () => {
    const eld = monitorEventLoopDelay({ resolution: 20 });
    eld.enable();

    const heapSamplesMb: number[] = [];
    const sampleTimer = setInterval(() => {
      heapSamplesMb.push(process.memoryUsage().heapUsed / (1024 * 1024));
    }, 500);

    try {
      const startRes = await fetch(`${baseUrl}/api/load-tests/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Soak Memory & Event-Loop Benchmark (${SOAK_SEC}s)`,
          channelIds: ['ch-mock-cmpp2', 'ch-mock-cmpp3', 'ch-mock-smgp3'],
          loadMode: 'constant',
          rateLimitUnit: 'pdu',
          targetQps: 12000,
          durationSec: SOAK_SEC,
          connectionsPerChannel: 4,
          windowSize: 256,
          loadWorkers: 2,
          packetCaptureMode: 'off',
          enableReportTracking: false,
          drainTimeoutSec: 0,
          scenarios: [{ templateId: 'tpl-verify-code', weight: 1 }],
        }),
      });
      assert.equal(startRes.status, 201);
      const started = (await startRes.json()) as TestRunRecord;

      const finished = await waitUntil(
        () => !appCtx.loadRunner.isRunning(),
        (SOAK_SEC + 15) * 1000
      );
      assert.equal(finished, true, 'Soak run must complete cleanly within deadline');

      const detailRes = await fetch(`${baseUrl}/api/load-tests/${started.id}`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as { run: TestRunRecord };
      const summary = detail.run.summary;
      assert.ok(summary, 'Completed soak run must persist summary metrics');
      assert.ok(
        summary.totalPduSent >= 3000,
        `Expected high-throughput soak totalPduSent >= 3000, got ${summary.totalPduSent}`
      );
      assert.ok(
        summary.submitSuccessRate >= 99,
        `Expected submitSuccessRate >= 99%, got ${summary.submitSuccessRate}%`
      );

      // Verify all sockets released cleanly across worker-isolated stubs
      const allSocketsReleased = await waitUntil(
        () =>
          appCtx.mockManager
            .getStatuses()
            .every((m) => m.activeSessions === 0),
        6000
      );
      assert.equal(allSocketsReleased, true, 'All mock gateway sockets must be released to 0');

      // Check bounded heap delta (compare steady-state baseline after warmup vs final sample)
      if (heapSamplesMb.length >= 4) {
        const steadyStart = heapSamplesMb[1];
        const peakMb = Math.max(...heapSamplesMb);
        const growthMb = peakMb - steadyStart;
        assert.ok(
          growthMb < 120,
          `Heap grew excessively during soak: +${growthMb.toFixed(1)} MB (samples: ${heapSamplesMb.map((x) => x.toFixed(1)).join(', ')})`
        );
      }

      // Main-thread event loop must stay responsive while worker threads drive load
      const p99DelayMs = eld.percentile(99) / 1e6;
      assert.ok(
        p99DelayMs < 350,
        `Main-thread event loop P99 delay too high during soak: ${p99DelayMs.toFixed(1)}ms`
      );
    } finally {
      clearInterval(sampleTimer);
      eld.disable();
      await appCtx.loadRunner.stopRun().catch(() => {});
    }
  });
});
