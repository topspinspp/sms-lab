// Compares release builds without opening their configured database or contacting a real gateway.
import { createSmsLabApp } from '../backend/dist/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
const dir = mkdtempSync(join(tmpdir(), 'sms-loopback-'));
const host = '127.0.0.1',
  authToken = randomUUID();
const n = Number(process.env.BENCH_MESSAGES || 3000);
const targetQps = Number(process.env.BENCH_QPS || 1000);
assert(Number.isInteger(n) && n >= 1 && n <= 100000);
assert(Number.isInteger(targetQps) && targetQps >= 1 && targetQps <= 10000);
let app;
try {
  app = await createSmsLabApp({
    port: 0,
    authToken,
    dbPath: join(dir, 'bench.db'),
    mockHost: host,
    basePortOffset: 33600,
    stubWorkers: true,
  });
  const api = async (path, data) => {
    const res = await fetch('http://' + host + ':' + app.port + '/api/' + path, {
      method: data ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw Error(path + ' returned ' + res.status);
    return res.json();
  };
  const { version } = await api('health');
  for (const protocol of ['http_plain', 'http_techown']) {
    const plain = protocol === 'http_plain';
    const port = plain ? 43970 : 43972,
      callback = port + 1;
    const endpoint = 'http://' + host + ':' + callback + '/' + protocol.slice(5) + '/callback';
    const stub = await api('stub/instances', {
      name: protocol,
      id: 'bench-' + protocol,
      protocol,
      host,
      port,
      enabled: true,
      reportDelayMs: 20,
      submitDelayMs: 0,
      httpReportCallbackUrl: endpoint,
    });
    assert(stub.running && stub.host === host);
    await api('channels', {
      id: protocol,
      name: protocol,
      protocol,
      host,
      port,
      account: 'bench',
      password: 'fixture',
      httpCallbackHost: host,
      httpCallbackPort: callback,
      connections: 4,
    });
    const timer = monitorEventLoopDelay({ resolution: 10 });
    timer.enable();
    const t = performance.now();
    const run = await api('load-tests/start', {
      channelIds: [protocol],
      loadMode: 'fixed_count',
      totalMessages: n,
      targetQps,
      connectionsPerChannel: 4,
      windowSize: 64,
      loadWorkers: 1,
      packetCaptureMode: 'off',
      enableReportTracking: true,
      drainTimeoutSec: 8,
      scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
    });
    while (app.loadRunner.isRunning()) {
      if (performance.now() - t > (n / targetQps) * 1000 + 60000) throw Error('loopback run timed out');
      await wait(20);
    }
    timer.disable();
    const elapsed = Math.round(performance.now() - t);
    const s = app.db.getTestRunDetail(run.id).run.summary;
    const hits = (await api('receipts?limit=1&runId=' + run.id)).total;
    console.log(
      JSON.stringify({
        version,
        protocol,
        n,
        targetQps,
        elapsed,
        accepted: s.totalPduSuccess,
        reports: hits,
        billed: s.totalBilledCost,
        submitP99: s.submitLatency?.p99,
        loopP99: +(timer.percentile(99) / 1e6).toFixed(2),
      })
    );
    assert.deepEqual([s.totalPduSuccess, s.totalReportsUnique, hits, s.totalBilledCost], [n, n, n, n]);
  }
} finally {
  await app?.shutdown();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
