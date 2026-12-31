import { SystemMonitor } from './api/system.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { formatPrometheusMetrics } from './api/prometheus.js';
import { createApiRouter } from './api/routes.js';
import { WsHub } from './api/ws.js';
import { SmsLabDatabase } from './db/database.js';
import { ChannelPoolManager } from './engine/channel-pool.js';
import { LoadRunner } from './engine/load-runner.js';
import { PacketCaptureBuffer } from './engine/packet-capture.js';
import { MockManager } from './mock/mock-manager.js';
import { HttpV3CallbackReceiver } from './protocols/http-v3/callback-receiver.js';

export interface SmsLabAppOptions {
  port?: number;
  dbPath?: string;
  mockHost?: string;
  basePortOffset?: number;
  sgipCallbackPort?: number;
  stubWorkers?: boolean;
  authToken?: string;
}

/**
 * Reads the platform version from the root package.json
 * (works for both the source tree and the packaged release layout).
 */
function readAppVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, '../../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface ShutdownProcessLike {
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  exit(code?: number): unknown;
}

/**
 * Registers idempotent SIGINT / SIGTERM handlers that run the graceful `shutdown()`
 * (finalizes any active load test, stops Mock gateways, closes WebSocket/HTTP/SQLite)
 * and force-exits if shutdown takes longer than `forceExitMs`.
 */
export function installGracefulShutdown(
  shutdown: () => Promise<void>,
  proc: ShutdownProcessLike = process,
  forceExitMs = 15_000
): void {
  let shuttingDown = false;
  const handle = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[SMS-Lab] Received ${signal}, shutting down gracefully...`);
    const timer = setTimeout(() => proc.exit(1), forceExitMs);
    timer.unref();
    shutdown().then(
      () => proc.exit(0),
      () => proc.exit(1)
    );
  };
  proc.on('SIGINT', () => handle('SIGINT'));
  proc.on('SIGTERM', () => handle('SIGTERM'));
}

/**
 * When started in background daemon mode (`SMS_LAB_DAEMON=1`), ignore SIGHUP so
 * closing an SSH session or controlling terminal never terminates the server.
 */
export function installDaemonSignalGuard(
  env: NodeJS.ProcessEnv = process.env,
  proc: { on(signal: 'SIGHUP', listener: () => void): unknown } = process,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === 'win32') return false;
  const flag = (env.SMS_LAB_DAEMON ?? '').trim().toLowerCase();
  if (flag !== '1' && flag !== 'true') return false;
  proc.on('SIGHUP', () => {
    console.log('[SMS-Lab] Ignored SIGHUP in daemon mode (use SIGTERM or stop.sh to stop).');
  });
  return true;
}

// Resolve management access before opening SQLite or starting any listeners.
export function managementAccess(options: SmsLabAppOptions, env: NodeJS.ProcessEnv = process.env) {
  const db = options.dbPath ?? env.SMS_LAB_DB_PATH ?? path.resolve('backend/data/sms-lab.db');
  const local = db === ':memory:' ? undefined : path.join(path.dirname(db), 'admin.token');
  const file = env.SMS_LAB_AUTH_TOKEN_FILE?.trim() || (local && fs.existsSync(local) ? local : undefined);
  let token = (options.authToken ?? env.SMS_LAB_AUTH_TOKEN ?? '').trim();
  if (!token && file) {
    token = fs.readFileSync(file, 'utf8').trim();
    if (!token || /[\r\n]/.test(token)) throw Error('管理口令文件必须包含单行非空口令');
  }
  const host = env.SMS_LAB_ADMIN_HOST?.trim() || (token ? '0.0.0.0' : '127.0.0.1');
  if (!token && host !== '127.0.0.1') throw Error('对外开放管理端口前请先设置 SMS_LAB_AUTH_TOKEN 或口令文件');
  return { token, host };
}

export async function createSmsLabApp(options: SmsLabAppOptions = {}) {
  const { token: authToken, host: adminHost } = managementAccess(options);
  if ((process.env.SMS_LAB_DB_DRIVER || 'sqlite') !== 'sqlite') throw Error('此版本仅支持 sqlite 驱动');
  const db = new SmsLabDatabase(options.dbPath);
  const recovered = db.recoverInterruptedRuns();
  if (recovered > 0) {
    console.warn(
      `[SMS-Lab] Marked ${recovered} load test run(s) interrupted by a previous shutdown as failed.`
    );
  }
  const storage = db.storage;
  const monitor = new SystemMonitor(db);
  const packetCapture = new PacketCaptureBuffer(500);

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (
        err instanceof SyntaxError &&
        (err as SyntaxError & { status?: unknown }).status === 400
      ) {
        res.status(400).json({ error: '请求体 JSON 格式错误' });
        return;
      }
      next(err);
    }
  );

  const server = http.createServer(app);
  const wsHub = new WsHub(server, authToken);

  packetCapture.subscribe((pkt) => wsHub.emitPacket(pkt));

  const stubOnly =
    process.env.SMS_LAB_MODE === 'stub' || process.argv.includes('--stub-only');
  const envStubWorkers = process.env.SMS_LAB_STUB_WORKERS?.trim().toLowerCase();
  const stubWorkers =
    options.stubWorkers ??
    (process.argv.includes('--no-stub-workers') ||
    envStubWorkers === '0' ||
    envStubWorkers === 'false'
      ? false
      : true);
  const mockHost = options.mockHost ?? process.env.SMS_LAB_MOCK_HOST ?? '0.0.0.0';

  const mockManager = new MockManager({
    db,
    defaultHost: mockHost,
    basePortOffset: options.basePortOffset,
    sgipCallbackPort: options.sgipCallbackPort,
    stubWorkers,
    onPacket: (event) => packetCapture.record(event),
    onInboxUpdate: (item) => wsHub.emitMockInbox(item),
    onMoMessage: (item) => wsHub.emitMoMessage(item),
    onStubTelemetry: (snap) => wsHub.emitStubTelemetry(snap),
  });

  await mockManager.startAll();

  const channelPool = new ChannelPoolManager({
    db,
    mockManager,
    packetCapture,
    onStatusChange: (statuses) => wsHub.emitChannelPoolStatus(statuses),
  });

  const loadRunner = new LoadRunner({
    db,
    mockManager,
    packetCapture,
    channelPool,
    onMetricsTick: (snap) => wsHub.emitMetrics(snap),
    onRunStateChange: (run) => wsHub.emitRunState(run),
  });

  monitor.getWaiting = () =>
    loadRunner
      .getActiveState({ includeSnapshots: false })
      .runs.flatMap((r) => r.latestSnapshot?.channelMetrics ?? [])
      .reduce((n, c) => n + (c.httpQueuedRequests ?? 0), 0);
  const httpV3CallbackReceiver = new HttpV3CallbackReceiver({
    onDeliver: (mo) => mockManager.recordMoMessage(mo),
    onPacket: (pkt) => packetCapture.record(pkt),
  });

  if (!stubOnly) {
    channelPool.startAutoConnect();
  }

  app.use(
    '/api',
    createApiRouter({
      monitor,
      db,
      mockManager,
      packetCapture,
      loadRunner,
      channelPool,
      httpV3CallbackReceiver,
      version: readAppVersion(),
      mode: stubOnly ? 'stub' : 'full',
      authToken,
    })
  );

  const metricsPublic =
    process.env.SMS_LAB_METRICS_PUBLIC === '1' ||
    process.env.SMS_LAB_METRICS_PUBLIC === 'true';

  app.get('/metrics', (req, res) => {
    if (authToken && !metricsPublic) {
      const authHeader = String(req.headers.authorization ?? '');
      const provided = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : typeof req.headers['x-sms-lab-token'] === 'string'
          ? req.headers['x-sms-lab-token'].trim()
          : '';
      const a = Buffer.from(provided);
      const b = Buffer.from(authToken);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.status(401).json({ error: '未授权访问 /metrics，请提供有效访问口令' });
        return;
      }
    }
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(formatPrometheusMetrics({ mockManager, loadRunner })+monitor.prometheus());
  });

  // Serve built frontend in production or when frontend/dist exists
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const frontendDist = path.resolve(currentDir, '../../frontend/dist');
  if (fs.existsSync(path.join(frontendDist, 'index.html'))) {
    app.use(express.static(frontendDist));
    app.get(/^(?!\/api|\/ws|\/metrics).*/, (_req, res) => {
      res.sendFile(path.join(frontendDist, 'index.html'));
    });
  }

  // Catch-all JSON error handler for Express 5 async route errors
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      res.status(500).json({
        error: err instanceof Error ? err.message : '服务器内部错误',
      });
    }
  );

  const port = options.port ?? Number(process.env.PORT || 3100);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, adminHost);
    });
  } catch (err) {
    await mockManager.stopAll().catch(() => {});
    wsHub.close();
    monitor.close();
    await db.drainStorage();
    db.close();
    throw err;
  }

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  const maintain = () => {
    const wave=Number(process.env.SMS_LAB_WAVE_DAYS),trace=Number(process.env.SMS_LAB_TRACE_DAYS);
    if(wave || trace) storage.track(storage.adapter.call('compactHistory',wave,trace));
  };
  const maintenance=setInterval(maintain,3600000);
  maintenance.unref();
  maintain();
  const shutdown = async () => {
    clearInterval(maintenance);
    await loadRunner.stopRun().catch(() => {});
    await httpV3CallbackReceiver.stop().catch(() => {});
    await channelPool.shutdown().catch(() => {});
    await mockManager.stopAll().catch(() => {});
    wsHub.close();
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    monitor.close();
    await db.drainStorage();
    db.close();
  };

  return {
    app,
    server,
    port: actualPort,
    db,
    mockManager,
    packetCapture,
    channelPool,
    loadRunner,
    wsHub,
    shutdown,
  };
}

// Start directly when executed as main entrypoint
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  installDaemonSignalGuard();
  createSmsLabApp()
    .then(({ port, mockManager, shutdown }) => {
      installGracefulShutdown(shutdown);
      console.log(`[SMS-Lab · Ant Edition] Server listening on http://127.0.0.1:${port}`);
      const statuses = mockManager.getStatuses();
      const endpoints = statuses
        .filter((m) => m.running)
        .map((m) => `${m.protocol.toUpperCase()}=${m.host}:${m.port}`)
        .join(', ');
      const workerMode = statuses.some((m) => m.workerIsolated) ? 'worker-isolated' : 'in-process';
      if (endpoints) {
        console.log(`[SMS-Lab] Carrier Stubs listening (${workerMode}): ${endpoints}`);
      }
    })
    .catch((err) => {
      console.error('[SMS-Lab] Fatal startup error:', err);
      process.exit(1);
    });
}
