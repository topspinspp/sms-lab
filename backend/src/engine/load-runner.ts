import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  RefNumGenerator,
  type ChannelConfig,
  type ConformanceCaseResult,
  type ConformanceSuiteResult,
  type EncodingMode,
  type FailedSample,
  type LoadTestConfig,
  type MetricsSnapshot,
  type ProtocolType,
  type SingleSendRequest,
  type SingleSendResult,
  type SingleSendSegmentResult,
  type SmsTemplate,
  type TestRunRecord,
  type UdhMode,
} from '@sms-lab/shared';
import type { SmsLabDatabase } from '../db/database.js';
import type { MockManager } from '../mock/mock-manager.js';
import type { ChannelPoolManager } from './channel-pool.js';
import {
  materializePreparedSms,
  prepareSmsSegments,
  prepareSmsSegmentsFast,
  type FastPreparedSms,
} from '../protocols/codec-helper.js';
import {
  normalizeDestPhone,
  type ClientSocketStats,
  type DeliveryReportEvent,
  type ISmsClient,
  type MoDeliverEvent,
  type RawPacketEvent,
} from '../protocols/common.js';
import { isLoopbackHost } from '../protocols/http-v3/client.js';
import { createSmsClient } from '../protocols/inspector.js';
import type {
  LoadWorkerChannelShard,
  LoadWorkerInitData,
  LoadWorkerScenarioInput,
  WorkerMetricsDelta,
} from './load-worker.js';
import { MetricsCollector } from './metrics.js';
import type { PacketCaptureBuffer } from './packet-capture.js';
import { DynamicRateLimiter, getStagesTotalDurationSec } from './rate-limiter.js';
import { sendRunWebhookNotification } from './webhook.js';

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/;
const CONNECT_BATCH_SIZE = 20;

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function buildChannelDispatchRing<
  T extends { config: ChannelConfig; clients: ISmsClient[]; targetConnections?: number },
>(pools: T[], config: LoadTestConfig): T[] {
  const live = pools.filter((p) => p.clients.length > 0);
  if (live.length <= 1) return live;
  const mode = config.channelDispatchMode ?? 'equal';
  if (mode === 'equal') return live;

  const rawWeights = live.map((p) => {
    if (mode === 'by_connections') {
      return Math.max(1, p.targetConnections ?? p.clients.length);
    }
    return Math.max(1, Math.min(100, Math.round(config.channelWeights?.[p.config.id] ?? 1)));
  });

  let divisor = rawWeights[0];
  for (let i = 1; i < rawWeights.length; i++) {
    divisor = gcd(divisor, rawWeights[i]);
  }
  const scaled = rawWeights.map((w) => Math.max(1, Math.round(w / divisor)));
  const total = scaled.reduce((a, b) => a + b, 0);
  // Interleave smoothly (weighted round-robin) so bursts don't cluster on one channel
  const ring: T[] = [];
  const current = new Array<number>(live.length).fill(0);
  for (let step = 0; step < total; step++) {
    let bestIdx = 0;
    for (let i = 0; i < live.length; i++) {
      current[i] += scaled[i];
      if (current[i] > current[bestIdx]) {
        bestIdx = i;
      }
    }
    current[bestIdx] -= total;
    ring.push(live[bestIdx]);
  }
  return ring;
}

interface ActiveLoadWorkerHandle {
  workerId: number;
  worker: Worker;
  weight: number;
}

export interface LoadRunnerDeps {
  db: SmsLabDatabase;
  mockManager: MockManager;
  packetCapture: PacketCaptureBuffer;
  channelPool?: ChannelPoolManager;
  onMetricsTick?: (snapshot: MetricsSnapshot) => void;
  onRunStateChange?: (run: TestRunRecord) => void;
}

interface ActiveChannelPool {
  config: ChannelConfig;
  clients: ISmsClient[];
  rrIndex: number;
  targetConnections?: number;
}

function collectPoolRuntimeState(pool: ActiveChannelPool): {
  activeConns: number;
  totalInFlight: number;
  totalCap: number;
  httpStats?: ClientSocketStats;
} {
  let activeConns = pool.clients.filter((c) => c.isConnected()).length;
  const totalInFlight = pool.clients.reduce((s, c) => s + c.getInFlight(), 0);
  const totalCap = pool.clients.reduce((s, c) => s + c.getWindowSize(), 0);
  let httpStats: ClientSocketStats | undefined;
  if (pool.config.protocol === 'http_v3') {
    let a = 0;
    let f = 0;
    let q = 0;
    let m = 0;
    for (const c of pool.clients) {
      const st = c.getSocketStats?.();
      if (st) {
        a += st.activeSockets;
        f += st.freeSockets;
        q += st.queuedRequests;
        m += st.maxSockets;
      }
    }
    if (m > 0) {
      httpStats = { activeSockets: a, freeSockets: f, queuedRequests: q, maxSockets: m };
      activeConns = activeConns > 0 ? Math.max(1, a + f) : 0;
    }
  }
  return { activeConns, totalInFlight, totalCap, httpStats };
}

interface ProbeStatsState {
  total: number;
  passed: number;
  failed: number;
  lastCheckedAt?: string;
  lastError?: string;
}

class SingleLoadRunner {
  private readonly deps: LoadRunnerDeps;
  private readonly runProbeFn: (req: SingleSendRequest) => Promise<SingleSendResult>;
  private readonly onFinished?: (runId: string) => void;
  private activeRun: TestRunRecord | null = null;
  private activeMetrics: MetricsCollector | null = null;
  private activeRateLimiter: DynamicRateLimiter | null = null;
  private activeWorkers: ActiveLoadWorkerHandle[] = [];
  private spawningWorkers: Worker[] = [];
  private activePools: ActiveChannelPool[] = [];
  private activeChannelIds = new Set<string>();
  private activeChannelConnCounts = new Map<string, number>();
  private pendingDisabledChannels = new Set<string>();
  private activeSnapshots: MetricsSnapshot[] = [];
  private probeStats: ProbeStatsState | null = null;
  private starting = false;
  private startPromise: Promise<unknown> | null = null;
  private stopRequested = false;
  private activeLoopPromise: Promise<void> | null = null;

  constructor(
    deps: LoadRunnerDeps,
    runProbeFn: (req: SingleSendRequest) => Promise<SingleSendResult>,
    onFinished?: (runId: string) => void
  ) {
    this.deps = deps;
    this.runProbeFn = runProbeFn;
    this.onFinished = onFinished;
  }

  private attachProbeStats(snap: MetricsSnapshot): MetricsSnapshot {
    if (this.probeStats) {
      snap.probeStats = { ...this.probeStats };
    }
    return snap;
  }

  private startCorrectnessProbe(
    config: LoadTestConfig,
    channels: ChannelConfig[]
  ): () => void {
    const probeCfg = config.probeConfig;
    if (!probeCfg?.enabled || channels.length === 0) {
      this.probeStats = null;
      return () => {};
    }

    this.probeStats = { total: 0, passed: 0, failed: 0 };
    const intervalMs = Math.max(2000, Math.round((probeCfg.intervalSec || 5) * 1000));
    const probePhone = probeCfg.phone?.trim() || '13800138999';
    let stopped = false;
    let inFlight = false;
    let seq = 0;

    const executeProbe = async () => {
      if (stopped || inFlight || this.stopRequested) return;
      inFlight = true;
      seq++;
      const ch = channels[(seq - 1) % channels.length];
      const baseText =
        probeCfg.content?.trim() ||
        `[SMS-Lab Probe #${seq}] 正确性探针校验 ${Date.now().toString(36)} 😀`;
      try {
        const res = await this.runProbeFn({
          channelId: ch.id,
          phone: probePhone,
          content: baseText,
          encodingMode: config.encodingMode,
          udhMode: config.udhMode,
          normalizeCrlf: config.normalizeCrlf,
          waitReportMs: 1500,
        });
        if (!this.probeStats) return;
        const reportsOk = res.segmentResults.every(
          (s) => !s.reportStatus || s.reportStatus === 'DELIVRD'
        );
        const passed = res.success && res.exactMatch !== false && reportsOk;
        this.probeStats.total++;
        if (passed) {
          this.probeStats.passed++;
          this.probeStats.lastError = undefined;
        } else {
          this.probeStats.failed++;
          this.probeStats.lastError =
            res.error ||
            (res.exactMatch === false
              ? '回环还原内容不一致'
              : !reportsOk
                ? '探针回执非 DELIVRD'
                : '探针提交失败');
        }
        this.probeStats.lastCheckedAt = new Date().toISOString();
      } catch (err) {
        if (this.probeStats) {
          this.probeStats.total++;
          this.probeStats.failed++;
          this.probeStats.lastError = err instanceof Error ? err.message : String(err);
          this.probeStats.lastCheckedAt = new Date().toISOString();
        }
      } finally {
        inFlight = false;
      }
    };

    const initialTimer = setTimeout(() => {
      void executeProbe();
    }, Math.min(1000, Math.floor(intervalMs / 2)));
    const intervalTimer = setInterval(() => {
      void executeProbe();
    }, intervalMs);

    return () => {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
    };
  }

  getActiveChannelIds(): string[] {
    return Array.from(this.activeChannelIds);
  }

  private pushActiveSnapshot(snap: MetricsSnapshot): void {
    this.activeSnapshots.push(snap);
    if (this.activeSnapshots.length > 3600) {
      this.activeSnapshots.shift();
    }
  }

  isRunning(): boolean {
    return this.activeRun !== null || this.starting;
  }

  getActiveState(options?: { includeSnapshots?: boolean }): {
    running: boolean;
    run: TestRunRecord | null;
    latestSnapshot: MetricsSnapshot | null;
    snapshots?: MetricsSnapshot[];
  } {
    const includeSnapshots = options?.includeSnapshots ?? true;
    return {
      running: this.activeRun !== null,
      run: this.activeRun,
      latestSnapshot:
        this.activeMetrics && this.activeRateLimiter
          ? this.attachProbeStats(
              this.activeMetrics.snapshot(
                this.activeRateLimiter.getTargetQps(
                  this.activeRun
                    ? Date.now() - Date.parse(this.activeRun.startedAt)
                    : 0
                ),
                false
              )
            )
          : null,
      snapshots:
        includeSnapshots && this.activeRun ? [...this.activeSnapshots] : undefined,
    };
  }

  getActiveFailures(): FailedSample[] {
    return this.activeMetrics ? this.activeMetrics.getFailedSamples() : [];
  }

  updateRunningQps(qps: number): { ok: boolean; targetQps: number } {
    if (!this.activeRateLimiter) {
      throw new Error('当前没有正在运行的压测任务');
    }
    this.activeRateLimiter.setTargetQps(qps);
    for (const h of this.activeWorkers) {
      h.worker.postMessage({
        type: 'setQps',
        qps: Math.max(1, Math.round(qps * h.weight)),
      });
    }
    return { ok: true, targetQps: qps };
  }

  async stopRun(): Promise<void> {
    if (!this.activeRun && !this.starting) return;
    this.stopRequested = true;
    for (const h of this.activeWorkers) {
      h.worker.postMessage({ type: 'stop' });
    }
    for (const w of this.spawningWorkers) {
      try {
        w.postMessage({ type: 'stop' });
      } catch {
        // ignore
      }
    }
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    if (this.activeLoopPromise) {
      await this.activeLoopPromise;
    }
  }

  /**
   * Immediately release and disconnect all active TCP connections held for a specific channel.
   * Called when a channel is disabled or deleted.
   */
  async disconnectChannel(
    channelId: string
  ): Promise<{ disconnectedCount: number; stoppedRun: boolean }> {
    let disconnectedCount = 0;
    let stoppedRun = false;

    if (this.starting) {
      this.pendingDisabledChannels.add(channelId);
    }

    // Mark channel removed before disconnecting so run loop won't busy-spin on empty pools
    const wasActiveChannel = this.activeChannelIds.delete(channelId);
    const recordedConns = this.activeChannelConnCounts.get(channelId) ?? 0;
    this.activeChannelConnCounts.delete(channelId);

    const shouldStopRun = this.activeRun !== null && this.activeChannelIds.size === 0;
    if (shouldStopRun) {
      this.stopRequested = true;
    }

    // 1. Single-thread active pools (concurrent disconnect to avoid serial 400ms * 200 stall)
    const clientsToDisconnect: ISmsClient[] = [];
    for (let i = this.activePools.length - 1; i >= 0; i--) {
      const pool = this.activePools[i];
      if (pool.config.id !== channelId) continue;
      const clients = pool.clients.splice(0, pool.clients.length);
      this.activePools.splice(i, 1);
      clientsToDisconnect.push(...clients);
      this.activeMetrics?.updateChannelPoolState(channelId, 0, 0, 0);
    }
    if (clientsToDisconnect.length > 0) {
      disconnectedCount += clientsToDisconnect.length;
      await Promise.allSettled(clientsToDisconnect.map((c) => c.disconnect()));
    }

    // 2. Multi-worker active pools
    if (this.activeWorkers.length > 0 && wasActiveChannel) {
      for (const h of this.activeWorkers) {
        h.worker.postMessage({ type: 'disconnectChannel', channelId });
      }
      disconnectedCount += Math.max(1, recordedConns);
      this.activeMetrics?.updateChannelPoolState(channelId, 0, 0, 0);
    }

    // If all channels in the currently running test have been disabled, wait for run to stop cleanly
    if (shouldStopRun) {
      stoppedRun = true;
      await this.stopRun();
    }

    return { disconnectedCount, stoppedRun };
  }

  async startRun(config: LoadTestConfig): Promise<TestRunRecord> {
    if (this.activeRun || this.starting) {
      throw new Error('已有压测任务正在运行，请先停止后再启动新任务');
    }
    this.starting = true;
    this.stopRequested = false;
    this.pendingDisabledChannels.clear();
    const runPromise = this.startRunInternal(config);
    this.startPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      this.starting = false;
      this.startPromise = null;
      this.spawningWorkers = [];
      this.pendingDisabledChannels.clear();
    }
  }

  private async startRunInternal(config: LoadTestConfig): Promise<TestRunRecord> {
    const allChannels = this.deps.db.listChannels();
    const uniqueChannelIds = Array.from(new Set(config.channelIds));
    const matchedChannels = uniqueChannelIds
      .map((id) => allChannels.find((c) => c.id === id))
      .filter((c): c is ChannelConfig => Boolean(c));

    if (matchedChannels.length === 0) {
      throw new Error('请至少选择一个有效的协议通道');
    }

    const selectedChannels = matchedChannels.filter((c) => c.enabled !== false);
    if (selectedChannels.length === 0) {
      throw new Error('所选通道均已停用，请先在通道管理中启用后再启动压测');
    }

    const allTemplates = this.deps.db.listTemplates();
    const scenarios: LoadWorkerScenarioInput[] = (config.scenarios ?? [])
      .map((s) => ({
        weight: Math.max(1, s.weight || 1),
        content:
          s.customContent ||
          allTemplates.find((t: SmsTemplate) => t.id === s.templateId)?.content ||
          '',
        category: s.category,
        batchSize: s.batchSize,
      }))
      .filter((s) => s.content.length > 0);

    if (scenarios.length === 0) {
      const fallback = allTemplates[0];
      if (!fallback) throw new Error('没有可用的短信场景模板');
      scenarios.push({ weight: 1, content: fallback.content });
    }

    const runId = `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const runRecord: TestRunRecord = {
      id: runId,
      name: config.name || `压测任务 ${new Date().toLocaleTimeString('zh-CN')}`,
      status: 'running',
      config,
      startedAt,
    };

    const metrics = new MetricsCollector(
      runId,
      selectedChannels,
      config.sla,
      config.rateLimitUnit ?? 'logical'
    );
    const rateLimiter = new DynamicRateLimiter(config);
    const selectedChannelIds = selectedChannels.map((c) => c.id);
    this.activeChannelIds = new Set(selectedChannelIds);
    this.activeChannelConnCounts = new Map(
      selectedChannels.map((c) => [c.id, this.resolveChannelConnections(c, config)])
    );
    this.activeSnapshots = [];

    // Decide whether to fan out across multi-core worker_threads (Scheme B)
    const workerPlan = this.planWorkerShards(config, selectedChannels);
    if (workerPlan.length >= 2) {
      // Multi-worker mode runs TCP sockets inside worker threads, so yield idle persistent sockets first.
      await this.deps.channelPool?.suspendChannels(selectedChannelIds);
      try {
        return await this.startMultiWorkerRun({
          runRecord,
          config,
          metrics,
          rateLimiter,
          scenarios,
          workerPlan,
          selectedChannelIds,
          selectedChannels,
        });
      } catch (err) {
        this.activeChannelIds.clear();
        this.activeChannelConnCounts.clear();
        this.activeSnapshots = [];
        void this.deps.channelPool?.resumeChannels(selectedChannelIds);
        throw err;
      }
    }

    // Single-thread fast path (zero-disconnect borrow of compatible persistent idle connections)
    const captureMode = config.packetCaptureMode ?? 'all';
    const sampleRate = Math.max(1, Math.min(10000, config.packetSampleRate ?? 100));
    let clientFrameCounter = 0;
    const clientOnPacket =
      captureMode === 'off'
        ? undefined
        : captureMode === 'sample'
          ? (pkt: RawPacketEvent) => {
              clientFrameCounter++;
              if (clientFrameCounter % sampleRate === 0) {
                this.deps.packetCapture.record(pkt);
              }
            }
          : (pkt: RawPacketEvent) => this.deps.packetCapture.record(pkt);

    const wireClient = (client: ISmsClient, chId: string) => {
      client.onPacket = clientOnPacket;
      client.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);
      client.onReport = config.enableReportTracking
        ? (rpt) => {
            metrics.recordReport(
              rpt.protocol,
              chId,
              rpt.msgId,
              rpt.isDelivered,
              rpt.stat,
              rpt.destPhone,
              {
                isDuplicate: rpt.isDuplicate,
                cost: rpt.cost,
                submitTime: rpt.submitTime,
                doneTime: rpt.doneTime,
              }
            );
          }
        : undefined;
    };

    const pools: ActiveChannelPool[] = [];
    const borrowedByChannel = new Map<string, ISmsClient[]>();
    const borrowedClientSet = new Set<ISmsClient>();
    const suspendedChannelIds: string[] = [];

    const releaseBorrowedAndTemp = async () => {
      const tempDisconnects: ISmsClient[] = [];
      for (const p of pools) {
        for (const c of p.clients) {
          if (!borrowedClientSet.has(c)) {
            tempDisconnects.push(c);
          }
        }
      }
      if (tempDisconnects.length > 0) {
        await Promise.allSettled(tempDisconnects.map((c) => c.disconnect()));
      }
      for (const [chId, list] of borrowedByChannel) {
        if (this.pendingDisabledChannels.has(chId)) {
          await Promise.allSettled(list.map((c) => c.disconnect()));
        } else if (this.deps.channelPool) {
          await this.deps.channelPool.returnClients(chId, list);
        } else {
          await Promise.allSettled(list.map((c) => c.disconnect()));
        }
      }
      if (suspendedChannelIds.length > 0) {
        void this.deps.channelPool?.resumeChannels(suspendedChannelIds);
      }
    };

    try {
      const pendingConnects: ISmsClient[] = [];
      for (const ch of selectedChannels) {
        const chConns = this.resolveChannelConnections(ch, config);
        const effectiveWin = config.windowSize || ch.windowSize || 32;
        const effectiveCfg: ChannelConfig = {
          ...ch,
          windowSize: effectiveWin,
        };
        if (ch.protocol === 'http_v3') {
          suspendedChannelIds.push(ch.id);
          const rampUpMs =
            chConns > 64 && config.durationSec >= 10
              ? Math.min(3000, Math.ceil(chConns / 300) * 1000)
              : 0;
          const client = createSmsClient(effectiveCfg, {
            socketPoolSize: chConns,
            workerCount: 1,
            rampUpMs,
          });
          wireClient(client, ch.id);
          pools.push({
            config: effectiveCfg,
            clients: [client],
            rrIndex: 0,
            targetConnections: chConns,
          });
          pendingConnects.push(client);
          continue;
        }
        const borrowed = this.deps.channelPool
          ? this.deps.channelPool.borrowClients(ch.id, chConns, effectiveWin)
          : [];
        if (borrowed.length > 0) {
          borrowedByChannel.set(ch.id, borrowed);
          for (const b of borrowed) {
            borrowedClientSet.add(b);
            wireClient(b, ch.id);
          }
        } else {
          suspendedChannelIds.push(ch.id);
        }

        const clients: ISmsClient[] = [...borrowed];
        pools.push({ config: effectiveCfg, clients, rrIndex: 0 });
        for (let i = borrowed.length; i < chConns; i++) {
          const client = createSmsClient(effectiveCfg);
          wireClient(client, ch.id);
          clients.push(client);
          pendingConnects.push(client);
        }
      }

      if (suspendedChannelIds.length > 0) {
        await this.deps.channelPool?.suspendChannels(suspendedChannelIds);
      }

      for (let offset = 0; offset < pendingConnects.length; offset += CONNECT_BATCH_SIZE) {
        if (this.stopRequested) break;
        const batch = pendingConnects.slice(offset, offset + CONNECT_BATCH_SIZE);
        await Promise.all(batch.map((c) => c.connect()));
      }
    } catch (err) {
      await releaseBorrowedAndTemp();
      this.activeChannelIds.clear();
      this.activeChannelConnCounts.clear();
      this.activeSnapshots = [];
      throw err;
    }

    // Reconcile channels disabled while connect batches were in flight
    if (this.pendingDisabledChannels.size > 0) {
      const dropClients: ISmsClient[] = [];
      for (let i = pools.length - 1; i >= 0; i--) {
        const chId = pools[i].config.id;
        if (this.pendingDisabledChannels.has(chId)) {
          dropClients.push(...pools[i].clients.splice(0, pools[i].clients.length));
          pools.splice(i, 1);
          borrowedByChannel.delete(chId);
          this.activeChannelIds.delete(chId);
          this.activeChannelConnCounts.delete(chId);
        }
      }
      if (dropClients.length > 0) {
        await Promise.allSettled(dropClients.map((c) => c.disconnect()));
      }
      if (pools.length === 0) {
        await releaseBorrowedAndTemp();
        this.activeChannelIds.clear();
        this.activeChannelConnCounts.clear();
        throw new Error('压测任务启动期间所有目标通道已被停用');
      }
    }

    if (this.stopRequested) {
      await releaseBorrowedAndTemp();
      this.activeChannelIds.clear();
      this.activeChannelConnCounts.clear();
      this.activeSnapshots = [];
      throw new Error('压测任务在启动期间被中止');
    }

    this.deps.db.insertTestRun(runRecord);
    this.activeRun = runRecord;
    this.activeMetrics = metrics;
    this.activeRateLimiter = rateLimiter;
    this.activePools = pools;
    this.stopRequested = false;
    this.deps.onRunStateChange?.(runRecord);

    this.activeLoopPromise = this.executeRunLoop({
      runRecord,
      config,
      pools,
      metrics,
      rateLimiter,
      scenarios,
      selectedChannels,
      borrowedByChannel,
      borrowedClientSet,
      suspendedChannelIds,
    });

    return runRecord;
  }

  private resolveChannelConnections(ch: ChannelConfig, config: LoadTestConfig): number {
    const maxCap = ch.protocol === 'http_v3' ? 2000 : 200;
    if (config.useChannelConnections) {
      return Math.max(1, Math.min(maxCap, Number(ch.connections ?? 2) || 2));
    }
    return Math.max(1, Math.min(maxCap, config.connectionsPerChannel || 1));
  }

  private planWorkerShards(
    config: LoadTestConfig,
    channels: ChannelConfig[]
  ): Array<{
    shards: LoadWorkerChannelShard[];
    weight: number;
    totalConnections: number;
    workerChannelWeights?: Record<string, number>;
  }> {
    const requested = config.loadWorkers ?? 0;
    if (requested === 1) return [];

    const peakQps =
      config.loadMode === 'step'
        ? Math.max(config.stepStartQps || 10, config.stepMaxQps || 200)
        : config.loadMode === 'burst'
          ? Math.max(config.burstBaseQps || 20, config.burstPeakQps || 200)
          : config.loadMode === 'stages'
            ? Math.max(
                1,
                ...(config.stages ?? []).flatMap((s) => [s.startQps || 1, s.endQps || 1])
              )
            : config.targetQps || 50;

    const cpuCount =
      typeof os.availableParallelism === 'function'
        ? os.availableParallelism()
        : os.cpus().length || 2;

    const hasHighConcHttpV3 = channels.some(
      (c) => c.protocol === 'http_v3' && this.resolveChannelConnections(c, config) >= 128
    );
    let desiredWorkers: number;
    if (requested >= 2) {
      desiredWorkers = Math.min(16, requested);
    } else {
      // Auto mode: stay on main thread for low/medium QPS unless HTTP V3 requests high concurrency
      if (peakQps < 2000 && !hasHighConcHttpV3) return [];
      const isWinLoopbackAll =
        process.platform === 'win32' && channels.every((c) => isLoopbackHost(c.host));
      const maxAutoWorkers = isWinLoopbackAll ? 8 : 16;
      desiredWorkers = Math.min(maxAutoWorkers, Math.max(2, cpuCount - 1));
    }

    // Group SGIP channels sharing the same callback bind address into a single shard to avoid EADDRINUSE,
    // while spreading CMPP/SMGP connections evenly across all workers.
    const buckets: Array<Map<string, LoadWorkerChannelShard>> = Array.from(
      { length: desiredWorkers },
      () => new Map()
    );
    const bucketConnCounts = new Array<number>(desiredWorkers).fill(0);

    const sgipPortToBucket = new Map<string, number>();
    let nextRr = 0;

    for (const ch of channels) {
      const chConns = this.resolveChannelConnections(ch, config);
      const hasFixedCallbackPort =
        ch.protocol === 'sgip12' ||
        (ch.protocol === 'http_v3' &&
          Number(ch.httpCallbackPort ?? 0) > 0 &&
          !(ch.httpCallbackUrl && ch.httpCallbackUrl.trim().length > 0));
      if (hasFixedCallbackPort) {
        const cbKey =
          ch.protocol === 'sgip12'
            ? `sgip:${ch.sgipCallbackHost || '0.0.0.0'}:${ch.sgipCallbackPort || 8802}`
            : `v3:${ch.httpCallbackHost || '127.0.0.1'}:${ch.httpCallbackPort}`;
        let targetBucket = sgipPortToBucket.get(cbKey);
        if (targetBucket === undefined) {
          // Pick the lightest bucket so far
          targetBucket = 0;
          for (let i = 1; i < desiredWorkers; i++) {
            if (bucketConnCounts[i] < bucketConnCounts[targetBucket]) {
              targetBucket = i;
            }
          }
          sgipPortToBucket.set(cbKey, targetBucket);
        }
        buckets[targetBucket].set(ch.id, { channel: ch, connections: chConns });
        bucketConnCounts[targetBucket] += chConns;
      } else if (ch.protocol === 'http_v3') {
        // O(W) 均摊 HTTP V3 并发 Socket 配额到所有 Worker，避免 2000 次逐个循环
        const activeBuckets = Math.min(desiredWorkers, chConns);
        const base = Math.floor(chConns / activeBuckets);
        const rem = chConns % activeBuckets;
        for (let k = 0; k < activeBuckets; k++) {
          const b = nextRr % desiredWorkers;
          nextRr++;
          const alloc = base + (k < rem ? 1 : 0);
          const existing = buckets[b].get(ch.id);
          if (existing) {
            existing.connections += alloc;
          } else {
            buckets[b].set(ch.id, { channel: ch, connections: alloc });
          }
          bucketConnCounts[b] += alloc;
        }
      } else {
        for (let c = 0; c < chConns; c++) {
          const b = nextRr % desiredWorkers;
          nextRr++;
          const existing = buckets[b].get(ch.id);
          if (existing) {
            existing.connections++;
          } else {
            buckets[b].set(ch.id, { channel: ch, connections: 1 });
          }
          bucketConnCounts[b]++;
        }
      }
    }

    const nonEmpty = buckets
      .map((m, idx) => ({
        shards: Array.from(m.values()),
        totalConnections: bucketConnCounts[idx],
      }))
      .filter((b) => b.totalConnections > 0);

    if (nonEmpty.length < 2) return [];

    // Compute desired global traffic share per channel according to channelDispatchMode
    const mode = config.channelDispatchMode ?? 'equal';
    const channelTotalConns = new Map<string, number>();
    const channelRawShare = new Map<string, number>();
    let totalRawShare = 0;

    for (const ch of channels) {
      const chConns = this.resolveChannelConnections(ch, config);
      channelTotalConns.set(ch.id, chConns);
      const raw =
        mode === 'by_connections'
          ? chConns
          : mode === 'weighted'
            ? Math.max(1, Math.min(100, Math.round(config.channelWeights?.[ch.id] ?? 1)))
            : 1;
      channelRawShare.set(ch.id, raw);
      totalRawShare += raw;
    }

    // Divide each channel's global share across the workers holding its connections,
    // then set each worker's QPS weight to the sum of its channel shares and pass
    // normalized per-worker integer weights so global traffic ratios match exactly.
    return nonEmpty.map((b) => {
      let workerShare = 0;
      const perChanShare: Array<[string, number]> = [];
      for (const shard of b.shards) {
        const globalShare = (channelRawShare.get(shard.channel.id) ?? 1) / totalRawShare;
        const totConns = Math.max(1, channelTotalConns.get(shard.channel.id) ?? shard.connections);
        const s = globalShare * (shard.connections / totConns);
        workerShare += s;
        perChanShare.push([shard.channel.id, s]);
      }

      const workerChannelWeights: Record<string, number> = {};
      if (workerShare > 0) {
        for (const [chId, s] of perChanShare) {
          workerChannelWeights[chId] = Math.max(1, Math.round((s / workerShare) * 100));
        }
      }

      return {
        shards: b.shards,
        totalConnections: b.totalConnections,
        weight: workerShare,
        workerChannelWeights,
      };
    });
  }

  private spawnLoadWorker(initData: LoadWorkerInitData): Worker {
    const thisFile = fileURLToPath(import.meta.url);
    const isTs = thisFile.endsWith('.ts');
    const workerUrl = new URL(isTs ? './load-worker.ts' : './load-worker.js', import.meta.url);

    if (isTs) {
      const bootstrap = `
        const { workerData } = require('node:worker_threads');
        import('tsx/esm/api').then((m) => {
          m.register();
          return import(workerData.__workerEntry);
        }).catch((err) => {
          console.error('[load-worker bootstrap]', err);
          process.exit(1);
        });
      `;
      return new Worker(bootstrap, {
        eval: true,
        execArgv: [],
        workerData: {
          ...initData,
          __workerEntry: workerUrl.href,
        },
      });
    }

    return new Worker(workerUrl, { workerData: initData });
  }

  private async startMultiWorkerRun(ctx: {
    runRecord: TestRunRecord;
    config: LoadTestConfig;
    metrics: MetricsCollector;
    rateLimiter: DynamicRateLimiter;
    scenarios: LoadWorkerScenarioInput[];
    workerPlan: Array<{
      shards: LoadWorkerChannelShard[];
      weight: number;
      totalConnections: number;
      workerChannelWeights?: Record<string, number>;
    }>;
    selectedChannelIds: string[];
    selectedChannels: ChannelConfig[];
  }): Promise<TestRunRecord> {
    const {
      runRecord,
      config,
      metrics,
      rateLimiter,
      scenarios,
      workerPlan,
      selectedChannelIds,
      selectedChannels,
    } = ctx;
    const handles: ActiveLoadWorkerHandle[] = [];
    const readyPromises: Promise<void>[] = [];
    const donePromises: Promise<void>[] = [];

    let allocatedFixedMsgs = 0;
    const totalFixed = Math.max(1, config.totalMessages || 1000);

    try {
      for (let i = 0; i < workerPlan.length; i++) {
        const plan = workerPlan[i];
        const isLast = i === workerPlan.length - 1;
        const workerFixedMsgs = isLast
          ? Math.max(1, totalFixed - allocatedFixedMsgs)
          : Math.max(1, Math.round(totalFixed * plan.weight));
        allocatedFixedMsgs += workerFixedMsgs;

        const scaleRate = (v: number) => Math.max(1, Math.round((v || 1) * plan.weight));
        const workerCfg: LoadTestConfig = {
          ...config,
          targetQps: scaleRate(config.targetQps),
          stepStartQps: scaleRate(config.stepStartQps),
          stepIncrementQps: Math.max(0, Math.round((config.stepIncrementQps || 0) * plan.weight)),
          stepMaxQps: scaleRate(config.stepMaxQps),
          burstBaseQps: scaleRate(config.burstBaseQps),
          burstPeakQps: scaleRate(config.burstPeakQps),
          stages: config.stages?.map((st) => ({
            ...st,
            startQps: scaleRate(st.startQps),
            endQps: scaleRate(st.endQps),
          })),
          totalMessages: workerFixedMsgs,
        };

        const worker = this.spawnLoadWorker({
          workerId: i,
          totalWorkers: workerPlan.length,
          config: workerCfg,
          channelShards: plan.shards,
          workerChannelWeights: plan.workerChannelWeights,
          scenarios,
          seqStartOffset: i * 10_000_000,
        });
        this.spawningWorkers.push(worker);

        handles.push({ workerId: i, worker, weight: plan.weight });

        let readyResolve!: () => void;
        let readyReject!: (e: Error) => void;
        let doneResolve!: () => void;
        let settledReady = false;
        let settledDone = false;

        readyPromises.push(
          new Promise<void>((res, rej) => {
            readyResolve = () => {
              if (!settledReady) {
                settledReady = true;
                res();
              }
            };
            readyReject = (e) => {
              if (!settledReady) {
                settledReady = true;
                rej(e);
              }
            };
          })
        );

        donePromises.push(
          new Promise<void>((res) => {
            doneResolve = () => {
              if (!settledDone) {
                settledDone = true;
                res();
              }
            };
          })
        );

        worker.on(
          'message',
          (msg: {
            type: string;
            delta?: WorkerMetricsDelta;
            packet?: {
              protocol: ProtocolType;
              channelId?: string;
              channelName?: string;
              direction: 'outbound' | 'inbound';
              source: 'client' | 'mock';
              frame: Uint8Array;
            };
            mo?: MoDeliverEvent;
            error?: string;
          }) => {
            if (msg.type === 'ready') {
              readyResolve();
            } else if (msg.type === 'delta' && msg.delta) {
              metrics.mergeWorkerDelta(msg.delta);
            } else if (msg.type === 'packet' && msg.packet) {
              this.deps.packetCapture.record({
                ...msg.packet,
                frame: Buffer.from(msg.packet.frame),
              });
            } else if (msg.type === 'mo' && msg.mo) {
              this.deps.mockManager.recordMoMessage(msg.mo);
            } else if (msg.type === 'done') {
              doneResolve();
            } else if (msg.type === 'error') {
              const err = new Error(msg.error || `Load worker #${i} error`);
              readyReject(err);
              doneResolve();
            }
          }
        );

        worker.on('error', (err) => {
          readyReject(err instanceof Error ? err : new Error(String(err)));
          doneResolve();
        });

        worker.on('exit', () => {
          readyReject(new Error(`Load worker #${i} exited prematurely`));
          doneResolve();
        });
      }

      await Promise.all(readyPromises);
    } catch (err) {
      await Promise.allSettled(handles.map((h) => h.worker.terminate()));
      throw err;
    }

    if (this.stopRequested) {
      await Promise.allSettled(handles.map((h) => h.worker.terminate()));
      throw new Error('压测任务在启动期间被中止');
    }

    this.deps.db.insertTestRun(runRecord);
    this.activeRun = runRecord;
    this.activeMetrics = metrics;
    this.activeRateLimiter = rateLimiter;
    this.activeWorkers = handles;
    this.spawningWorkers = [];
    this.stopRequested = false;
    this.deps.onRunStateChange?.(runRecord);

    // Apply any channel disable requests that arrived while workers were initializing
    if (this.pendingDisabledChannels.size > 0) {
      for (const chId of this.pendingDisabledChannels) {
        this.activeChannelIds.delete(chId);
        this.activeChannelConnCounts.delete(chId);
        for (const h of handles) {
          h.worker.postMessage({ type: 'disconnectChannel', channelId: chId });
        }
      }
      if (this.activeChannelIds.size === 0) {
        this.stopRequested = true;
        for (const h of handles) {
          h.worker.postMessage({ type: 'stop' });
        }
      }
    }

    const startMs = performance.now();
    for (const h of handles) {
      h.worker.postMessage({ type: 'start' });
    }

    const stopProbe = this.startCorrectnessProbe(config, selectedChannels);

    this.activeLoopPromise = (async () => {
      let lastSlaThrottleAtMs = 0;
      const snapshotTimer = setInterval(() => {
        const elapsed = performance.now() - startMs;
        const curQps = rateLimiter.getTargetQps(elapsed);
        const snap = this.attachProbeStats(metrics.snapshot(curQps, true));
        if (snap.sla?.breached && !this.stopRequested) {
          if (config.sla?.autoThrottleOnBreach && !config.sla?.autoStopOnBreach) {
            const nowMs = Date.now();
            if (nowMs - lastSlaThrottleAtMs >= 5000 && curQps > 10) {
              lastSlaThrottleAtMs = nowMs;
              const nextQps = Math.max(10, Math.floor(curQps * 0.5));
              try {
                this.updateRunningQps(nextQps);
                snap.sla.reasons.push(`触发 SLA 自动降速保护：目标 QPS 已从 ${curQps} 降至 ${nextQps}`);
              } catch {
                // ignore
              }
            }
          } else if (config.sla?.autoStopOnBreach) {
            metrics.markCircuitBroken();
            snap.sla.circuitBroken = true;
            this.stopRequested = true;
            for (const h of handles) {
              h.worker.postMessage({ type: 'stop' });
            }
          }
        }
        this.pushActiveSnapshot(snap);
        this.deps.db.appendRunSnapshot(runRecord.id, snap);
        this.deps.onMetricsTick?.(snap);
      }, 1000);

      try {
        await Promise.allSettled(donePromises);
        clearInterval(snapshotTimer);
        stopProbe();

        const finalStatus = this.stopRequested ? 'stopped' : 'completed';
        metrics.setStatus(finalStatus);
        const finalSnap = this.attachProbeStats(
          metrics.snapshot(rateLimiter.getTargetQps(performance.now() - startMs), true)
        );
        this.deps.db.appendRunSnapshot(runRecord.id, finalSnap);
        this.deps.onMetricsTick?.(finalSnap);

        const finishedAt = new Date().toISOString();
        const failedSamples = metrics.getFailedSamples();
        runRecord.status = finalStatus;
        runRecord.finishedAt = finishedAt;
        runRecord.summary = finalSnap;
        runRecord.failedSamples = failedSamples;
        this.deps.db.updateTestRun(
          runRecord.id,
          finalStatus,
          finalSnap,
          finishedAt,
          failedSamples
        );
        if (config.webhookUrl) {
          void sendRunWebhookNotification(config.webhookUrl, runRecord);
        }
      } catch (err) {
        clearInterval(snapshotTimer);
        stopProbe();
        metrics.setStatus('failed');
        const finalSnap = this.attachProbeStats(metrics.snapshot(0, true));
        const finishedAt = new Date().toISOString();
        const failedSamples = metrics.getFailedSamples();
        runRecord.status = 'failed';
        runRecord.finishedAt = finishedAt;
        runRecord.summary = finalSnap;
        runRecord.failedSamples = failedSamples;
        this.deps.db.updateTestRun(
          runRecord.id,
          'failed',
          finalSnap,
          finishedAt,
          failedSamples
        );
        if (config.webhookUrl) {
          void sendRunWebhookNotification(config.webhookUrl, runRecord);
        }
        console.error('[LoadRunner] Multi-worker run error:', err);
      } finally {
        stopProbe();
        await Promise.allSettled(handles.map((h) => h.worker.terminate()));
        this.activeWorkers = [];
        this.activeRun = null;
        this.activeMetrics = null;
        this.activeRateLimiter = null;
        this.probeStats = null;
        this.activeChannelIds.clear();
        this.activeChannelConnCounts.clear();
        this.activeSnapshots = [];
        this.activeLoopPromise = null;
        this.deps.onRunStateChange?.(runRecord);
        this.onFinished?.(runRecord.id);
        void this.deps.channelPool?.resumeChannels(selectedChannelIds);
      }
    })();

    return runRecord;
  }

  private async executeRunLoop(ctx: {
    runRecord: TestRunRecord;
    config: LoadTestConfig;
    pools: ActiveChannelPool[];
    metrics: MetricsCollector;
    rateLimiter: DynamicRateLimiter;
    scenarios: LoadWorkerScenarioInput[];
    selectedChannels: ChannelConfig[];
    borrowedByChannel: Map<string, ISmsClient[]>;
    borrowedClientSet: Set<ISmsClient>;
    suspendedChannelIds: string[];
  }): Promise<void> {
    const {
      runRecord,
      config,
      pools,
      metrics,
      rateLimiter,
      scenarios,
      selectedChannels,
      borrowedByChannel,
      borrowedClientSet,
      suspendedChannelIds,
    } = ctx;
    const refNumGen = new RefNumGenerator();
    const startMs = performance.now();
    const maxDurationMs =
      config.loadMode === 'fixed_count'
        ? Math.max(60_000, (config.durationSec || 300) * 1000)
        : config.loadMode === 'stages'
          ? Math.max(1000, getStagesTotalDurationSec(config.stages) * 1000)
          : Math.max(1000, (config.durationSec || 30) * 1000);
    const targetTotalMsgs =
      config.loadMode === 'fixed_count'
        ? Math.max(1, config.totalMessages || 1000)
        : Number.POSITIVE_INFINITY;

    const hasHeteroBatch =
      config.rateLimitUnit === 'sms' || scenarios.some((s) => s.batchSize && s.batchSize > 0);
    const compiledScenarios = scenarios.map((s) => {
      const hasPlaceholders = PLACEHOLDER_RE.test(s.content);
      let precompiled: FastPreparedSms | undefined;
      if (!hasPlaceholders) {
        try {
          precompiled = prepareSmsSegmentsFast(s.content, {
            encodingMode: config.encodingMode,
            udhMode: config.udhMode,
            normalizeCrlf: config.normalizeCrlf,
            refNum: 1,
          });
        } catch {
          precompiled = undefined;
        }
      }
      const effBatch = Math.max(1, s.batchSize ?? config.batchPhonesPerSubmit ?? 1);
      return {
        weight: s.weight,
        pickWeight: hasHeteroBatch ? s.weight / effBatch : s.weight,
        content: s.content,
        category: s.category,
        batchSize: s.batchSize,
        hasPlaceholders,
        precompiled,
      };
    });
    const totalScenarioWeight = compiledScenarios.reduce((acc, s) => acc + s.pickWeight, 0);
    const pickScenario = () => {
      if (compiledScenarios.length === 1) return compiledScenarios[0];
      let r = Math.random() * totalScenarioWeight;
      for (const s of compiledScenarios) {
        r -= s.pickWeight;
        if (r <= 0) return s;
      }
      return compiledScenarios[0];
    };

    const allClients: ISmsClient[] = [];
    for (const p of pools) {
      for (const c of p.clients) allClients.push(c);
    }

    let seqCounter = 0;
    let poolRr = 0;
    const inFlightDispatchPromises = new Set<Promise<void>>();

    const phonePrefix =
      (config.phonePrefix || '1380013').replace(/\D/g, '').slice(0, 7) || '1380013';
    const csvRows =
      config.phoneMode === 'csv' && Array.isArray(config.csvDataPool)
        ? config.csvDataPool
        : [];
    const pickCsvRow = (seq: number): Record<string, string> | undefined => {
      if (csvRows.length === 0) return undefined;
      return csvRows[seq % csvRows.length];
    };
    const extractPhoneFromRow = (row: Record<string, string>, seq: number): string => {
      const candidate =
        row.phone ||
        row.mobile ||
        row.msisdn ||
        row.tel ||
        row.Phone ||
        row.Mobile ||
        Object.values(row)[0];
      if (candidate && candidate.trim()) return candidate.trim();
      return `${phonePrefix}${String(seq % 10000).padStart(4, '0')}`;
    };
    const nextPhone = (seq: number, row?: Record<string, string>): string => {
      if (row) {
        return extractPhoneFromRow(row, seq);
      }
      if (config.phoneMode === 'pool' && config.phonePool?.length > 0) {
        return config.phonePool[seq % config.phonePool.length];
      }
      if (config.phoneMode === 'random') {
        const suffix = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
        return `${phonePrefix}${suffix}`;
      }
      const suffix = String(seq % 10000).padStart(4, '0');
      return `${phonePrefix}${suffix}`;
    };

    let cachedTimeSec = 0;
    let cachedTimeStr = '00:00:00';
    const getTimeStr = (): string => {
      const sec = Math.floor(Date.now() / 1000);
      if (sec !== cachedTimeSec) {
        cachedTimeSec = sec;
        cachedTimeStr = new Date(sec * 1000).toISOString().slice(11, 19);
      }
      return cachedTimeStr;
    };

    const expandTemplate = (
      tpl: string,
      seq: number,
      phone: string,
      csvRow?: Record<string, string>
    ): string => {
      const rand6 = String(Math.floor(100000 + Math.random() * 900000));
      return tpl.replace(/(?<!\{)\{([a-zA-Z0-9_]+)\}(?!\})/g, (match, key: string) => {
        if (key === 'seq') return String(seq);
        if (key === 'rand6') return rand6;
        if (key === 'time') return getTimeStr();
        if (key === 'phone') return phone;
        if (csvRow && Object.prototype.hasOwnProperty.call(csvRow, key)) {
          return csvRow[key];
        }
        return match;
      });
    };

    const stopProbe = this.startCorrectnessProbe(config, selectedChannels);

    let lastSlaThrottleAtMs = 0;
    const snapshotTimer = setInterval(() => {
      for (const p of pools) {
        const st = collectPoolRuntimeState(p);
        metrics.updateChannelPoolState(
          p.config.id,
          st.activeConns,
          st.totalInFlight,
          st.totalCap,
          st.httpStats
        );
      }
      const elapsed = performance.now() - startMs;
      const curQps = rateLimiter.getTargetQps(elapsed);
      const snap = this.attachProbeStats(metrics.snapshot(curQps, true));
      if (snap.sla?.breached && !this.stopRequested) {
        if (config.sla?.autoThrottleOnBreach && !config.sla?.autoStopOnBreach) {
          const nowMs = Date.now();
          if (nowMs - lastSlaThrottleAtMs >= 5000 && curQps > 10) {
            lastSlaThrottleAtMs = nowMs;
            const nextQps = Math.max(10, Math.floor(curQps * 0.5));
            try {
              this.updateRunningQps(nextQps);
              snap.sla.reasons.push(`触发 SLA 自动降速保护：目标 QPS 已从 ${curQps} 降至 ${nextQps}`);
            } catch {
              // ignore
            }
          }
        } else if (config.sla?.autoStopOnBreach) {
          metrics.markCircuitBroken();
          snap.sla.circuitBroken = true;
          this.stopRequested = true;
        }
      }
      this.pushActiveSnapshot(snap);
      this.deps.db.appendRunSnapshot(runRecord.id, snap);
      this.deps.onMetricsTick?.(snap);
    }, 1000);

    const yieldTick = (qps: number) =>
      qps >= 500
        ? new Promise<void>((r) => setImmediate(r))
        : new Promise<void>((r) => setTimeout(r, 4));

    let dispatchRing = buildChannelDispatchRing(pools, config);
    let lastPoolCount = pools.length;

    try {
      while (!this.stopRequested) {
        if (pools.length === 0) {
          break;
        }
        const elapsed = performance.now() - startMs;
        if (elapsed >= maxDurationMs || seqCounter >= targetTotalMsgs) {
          break;
        }

        const currentQps = rateLimiter.getTargetQps(elapsed);
        // Prevent runaway promise queue buildup if all windows are full
        const totalCap = pools.reduce(
          (acc, p) => acc + p.clients.reduce((s, c) => s + c.getWindowSize(), 0),
          0
        );
        if (totalCap === 0) {
          break;
        }
        if (inFlightDispatchPromises.size >= totalCap * 3) {
          await yieldTick(currentQps);
          continue;
        }

        const remainingMsgs = targetTotalMsgs - seqCounter;
        const dynamicBatch =
          config.rateLimitUnit === 'sms'
            ? Math.min(4096, Math.max(512, Math.ceil(currentQps / 15)))
            : Math.min(512, Math.max(64, Math.ceil(currentQps / 50)));
        const batchMax =
          config.rateLimitUnit === 'pdu' || config.rateLimitUnit === 'sms'
            ? dynamicBatch
            : Math.min(dynamicBatch, remainingMsgs);
        const granted = rateLimiter.tryAcquire(elapsed, batchMax);

        if (granted <= 0) {
          await yieldTick(currentQps);
          continue;
        }

        if (pools.length !== lastPoolCount) {
          dispatchRing = buildChannelDispatchRing(pools, config);
          lastPoolCount = pools.length;
        }
        for (const c of allClients) c.cork?.();
        try {
          let budget = granted;
          while (budget > 0 && !this.stopRequested && seqCounter < targetTotalMsgs) {
            if (pools.length !== lastPoolCount) {
              dispatchRing = buildChannelDispatchRing(pools, config);
              lastPoolCount = pools.length;
            }
            if (dispatchRing.length === 0) {
              this.stopRequested = true;
              break;
            }
            seqCounter++;

            const pool = dispatchRing[poolRr % dispatchRing.length];
            poolRr++;
            const clientCount = pool?.clients.length ?? 0;
            if (!pool || clientCount === 0) {
              continue;
            }
            // Allocation-free circular scan for next connected client
            let client = pool.clients[pool.rrIndex % clientCount];
            for (let scan = 0; scan < clientCount; scan++) {
              const idx = (pool.rrIndex + scan) % clientCount;
              const cand = pool.clients[idx];
              if (cand.isConnected()) {
                client = cand;
                pool.rrIndex = idx + 1;
                break;
              }
            }
            if (!client.isConnected()) {
              pool.rrIndex = (pool.rrIndex + 1) % clientCount;
            }

            const scenario = pickScenario();
            const maxBatch = pool.config.protocol === 'http_v3' ? 1000 : 100;
            const batchSize = Math.max(
              1,
              Math.min(maxBatch, scenario.batchSize ?? config.batchPhonesPerSubmit ?? 1)
            );
            const primaryCsvRow = pickCsvRow(seqCounter);
            const phones: string[] = [];
            for (let b = 0; b < batchSize; b++) {
              const row = b === 0 ? primaryCsvRow : pickCsvRow(seqCounter * batchSize + b);
              phones.push(nextPhone(seqCounter * batchSize + b, row));
            }
            const primaryPhone = phones[0];
            const refNum = refNumGen.next(primaryPhone, config.udhMode);
            const useV3Unsplit =
              pool.config.protocol === 'http_v3' && Boolean(pool.config.httpV3NoSplitLongSms);

            let chunks: Array<{
              index: number;
              msgFmt: number;
              payloadBytes: Uint8Array;
              rawText?: string;
            }>;
            try {
              if (useV3Unsplit) {
                const rawText = scenario.hasPlaceholders
                  ? expandTemplate(scenario.content, seqCounter, primaryPhone, primaryCsvRow)
                  : scenario.content;
                if (rawText.length <= 1000) {
                  chunks = [{ index: 1, msgFmt: 8, payloadBytes: new Uint8Array(0), rawText }];
                } else {
                  chunks = prepareSmsSegmentsFast(rawText, {
                    encodingMode: config.encodingMode,
                    udhMode: config.udhMode,
                    normalizeCrlf: config.normalizeCrlf,
                    refNum,
                  }).chunks;
                }
              } else if (scenario.precompiled) {
                chunks = materializePreparedSms(scenario.precompiled, refNum);
              } else {
                const rawText = scenario.hasPlaceholders
                  ? expandTemplate(scenario.content, seqCounter, primaryPhone, primaryCsvRow)
                  : scenario.content;
                chunks = prepareSmsSegmentsFast(rawText, {
                  encodingMode: config.encodingMode,
                  udhMode: config.udhMode,
                  normalizeCrlf: config.normalizeCrlf,
                  refNum,
                }).chunks;
              }
            } catch (err) {
              budget -= 1;
              metrics.recordLogicalSent(pool.config.id);
              metrics.recordPduDispatched(pool.config.id, phones.length);
              metrics.recordSubmitFailure(
                pool.config.id,
                pool.config.protocol,
                'ENCODE_ERROR',
                false,
                {
                  phone: primaryPhone,
                  message: err instanceof Error ? err.message : String(err),
                }
              );
              continue;
            }

            const tokenCost =
              config.rateLimitUnit === 'sms'
                ? phones.length
                : config.rateLimitUnit === 'pdu'
                  ? Math.max(1, chunks.length)
                  : 1;
            budget -= tokenCost;
            if (budget < 0) {
              rateLimiter.consumeExtra(-budget, elapsed);
              budget = 0;
            }

            metrics.recordLogicalSent(pool.config.id);
            const scCategory = scenario.category;

            const task = (async () => {
              const pkTotal = chunks.length;
              const tpUdhi = pkTotal > 1 ? 1 : 0;
              for (const chunk of chunks) {
                metrics.recordPduDispatched(pool.config.id, phones.length, scCategory);
                try {
                  const ack = await client.submit({
                    destPhone: primaryPhone,
                    destPhones: phones.length > 1 ? phones : undefined,
                    srcId: pool.config.spId,
                    serviceId: pool.config.serviceId,
                    msgFmt: chunk.msgFmt,
                    tpUdhi,
                    pkTotal,
                    pkNumber: chunk.index,
                    payloadBytes: chunk.payloadBytes,
                    rawText: chunk.rawText,
                  });
                  if (ack.result === 0) {
                    metrics.recordSubmitSuccess(
                      pool.config.id,
                      pool.config.protocol,
                      ack.msgId,
                      ack.latencyMs,
                      config.enableReportTracking,
                      phones.length,
                      ack.returnedSmsCount,
                      scCategory
                    );
                  } else {
                    metrics.recordSubmitFailure(
                      pool.config.id,
                      pool.config.protocol,
                      ack.result,
                      false,
                      {
                        phone: phones.slice(0, 3).join(','),
                        segmentIndex: chunk.index,
                        message: ack.resultMessage,
                        latencyMs: ack.latencyMs,
                        category: scCategory,
                      }
                    );
                  }
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  const isTimeout = msg.toLowerCase().includes('timeout');
                  metrics.recordSubmitFailure(
                    pool.config.id,
                    pool.config.protocol,
                    isTimeout ? 'TIMEOUT' : 'NET_ERR',
                    isTimeout,
                    {
                      phone: phones.slice(0, 3).join(','),
                      segmentIndex: chunk.index,
                      message: msg,
                      category: scCategory,
                    }
                  );
                }
              }
            })();

            inFlightDispatchPromises.add(task);
            task.finally(() => inFlightDispatchPromises.delete(task));
          }
        } finally {
          for (const c of allClients) c.uncork?.();
        }
      }

      // Draining phase: wait for in-flight submits & pending delivery reports
      runRecord.status = 'draining';
      metrics.setStatus('draining');
      this.deps.onRunStateChange?.({ ...runRecord });

      await Promise.allSettled(Array.from(inFlightDispatchPromises));

      const drainMs = Math.max(0, (config.drainTimeoutSec ?? 3) * 1000);
      if (drainMs > 0 && config.enableReportTracking) {
        const drainStart = Date.now();
        while (
          metrics.getPendingReportCount() > 0 &&
          Date.now() - drainStart < drainMs
        ) {
          await new Promise((r) => setTimeout(r, 80));
        }
      }

      clearInterval(snapshotTimer);
      stopProbe();

      const finalStatus = this.stopRequested ? 'stopped' : 'completed';
      metrics.setStatus(finalStatus);
      for (const p of pools) {
        const st = collectPoolRuntimeState(p);
        metrics.updateChannelPoolState(p.config.id, st.activeConns, 0, st.totalCap, st.httpStats);
      }
      const finalSnap = this.attachProbeStats(
        metrics.snapshot(rateLimiter.getTargetQps(performance.now() - startMs), true)
      );
      this.deps.db.appendRunSnapshot(runRecord.id, finalSnap);
      this.deps.onMetricsTick?.(finalSnap);

      const finishedAt = new Date().toISOString();
      const failedSamples = metrics.getFailedSamples();
      runRecord.status = finalStatus;
      runRecord.finishedAt = finishedAt;
      runRecord.summary = finalSnap;
      runRecord.failedSamples = failedSamples;
      this.deps.db.updateTestRun(
        runRecord.id,
        finalStatus,
        finalSnap,
        finishedAt,
        failedSamples
      );
      if (config.webhookUrl) {
        void sendRunWebhookNotification(config.webhookUrl, runRecord);
      }
    } catch (err) {
      clearInterval(snapshotTimer);
      stopProbe();
      metrics.setStatus('failed');
      const finalSnap = this.attachProbeStats(metrics.snapshot(0, true));
      const finishedAt = new Date().toISOString();
      const failedSamples = metrics.getFailedSamples();
      runRecord.status = 'failed';
      runRecord.finishedAt = finishedAt;
      runRecord.summary = finalSnap;
      runRecord.failedSamples = failedSamples;
      this.deps.db.updateTestRun(
        runRecord.id,
        'failed',
        finalSnap,
        finishedAt,
        failedSamples
      );
      if (config.webhookUrl) {
        void sendRunWebhookNotification(config.webhookUrl, runRecord);
      }
      console.error('[LoadRunner] Run error:', err);
    } finally {
      stopProbe();
      const tempDisconnects: ISmsClient[] = [];
      for (const p of pools) {
        for (const c of p.clients) {
          if (!borrowedClientSet.has(c)) {
            tempDisconnects.push(c);
          }
        }
      }
      if (tempDisconnects.length > 0) {
        await Promise.allSettled(tempDisconnects.map((c) => c.disconnect()));
      }
      for (const [chId, list] of borrowedByChannel) {
        if (!this.activeChannelIds.has(chId) || !this.deps.channelPool) {
          await Promise.allSettled(list.map((c) => c.disconnect()));
        } else {
          await this.deps.channelPool.returnClients(chId, list);
        }
      }
      this.activeRun = null;
      this.activeMetrics = null;
      this.activeRateLimiter = null;
      this.probeStats = null;
      this.activePools = [];
      this.activeChannelIds.clear();
      this.activeChannelConnCounts.clear();
      this.activeSnapshots = [];
      this.activeLoopPromise = null;
      this.deps.onRunStateChange?.(runRecord);
      this.onFinished?.(runRecord.id);
      if (suspendedChannelIds.length > 0) {
        void this.deps.channelPool?.resumeChannels(suspendedChannelIds);
      }
    }
  }
}

export class LoadRunner {
  private readonly deps: LoadRunnerDeps;
  private readonly runners = new Map<string, SingleLoadRunner>();
  private readonly channelLocks = new Map<string, string>();
  private readonly pendingRunners = new Set<SingleLoadRunner>();

  constructor(deps: LoadRunnerDeps) {
    this.deps = deps;
  }

  isRunning(): boolean {
    return this.runners.size > 0 || this.pendingRunners.size > 0;
  }

  getActiveState(options?: { includeSnapshots?: boolean; runId?: string }): {
    running: boolean;
    run: TestRunRecord | null;
    runs: Array<{ run: TestRunRecord; latestSnapshot: MetricsSnapshot | null }>;
    latestSnapshot: MetricsSnapshot | null;
    snapshots?: MetricsSnapshot[];
  } {
    const includeSnapshots = options?.includeSnapshots ?? true;
    const allStates: Array<{
      run: TestRunRecord;
      latestSnapshot: MetricsSnapshot | null;
      snapshots?: MetricsSnapshot[];
    }> = [];
    for (const runner of this.runners.values()) {
      const st = runner.getActiveState({ includeSnapshots });
      if (st.running && st.run) {
        allStates.push({
          run: st.run,
          latestSnapshot: st.latestSnapshot,
          snapshots: st.snapshots,
        });
      }
    }
    const primary = options?.runId
      ? allStates.find((s) => s.run.id === options.runId) ?? allStates[0] ?? null
      : allStates[0] ?? null;

    return {
      running: allStates.length > 0,
      run: primary?.run ?? null,
      runs: allStates.map((s) => ({ run: s.run, latestSnapshot: s.latestSnapshot })),
      latestSnapshot: primary?.latestSnapshot ?? null,
      snapshots: includeSnapshots ? primary?.snapshots : undefined,
    };
  }

  getActiveFailures(runId?: string): FailedSample[] {
    if (runId) {
      return this.runners.get(runId)?.getActiveFailures() ?? [];
    }
    const merged: FailedSample[] = [];
    for (const runner of this.runners.values()) {
      merged.push(...runner.getActiveFailures());
    }
    return merged;
  }

  updateRunningQps(qps: number, runId?: string): { ok: boolean; targetQps: number } {
    if (runId) {
      const runner = this.runners.get(runId);
      if (!runner) throw new Error(`未找到正在运行的压测任务: ${runId}`);
      return runner.updateRunningQps(qps);
    }
    const first = this.runners.values().next().value;
    if (!first) {
      throw new Error('当前没有正在运行的压测任务');
    }
    return first.updateRunningQps(qps);
  }

  async stopRun(runId?: string): Promise<void> {
    if (runId) {
      const runner = this.runners.get(runId);
      if (runner) {
        await runner.stopRun();
      }
      return;
    }
    const targets = new Set<SingleLoadRunner>([
      ...this.runners.values(),
      ...this.pendingRunners.values(),
    ]);
    await Promise.allSettled(Array.from(targets).map((r) => r.stopRun()));
  }

  async disconnectChannel(
    channelId: string
  ): Promise<{ disconnectedCount: number; stoppedRun: boolean }> {
    let disconnectedCount = 0;
    let stoppedRun = false;
    const targets = new Set<SingleLoadRunner>([
      ...this.runners.values(),
      ...this.pendingRunners.values(),
    ]);
    for (const r of targets) {
      const res = await r.disconnectChannel(channelId);
      disconnectedCount += res.disconnectedCount;
      if (res.stoppedRun) stoppedRun = true;
    }
    return { disconnectedCount, stoppedRun };
  }

  async startRun(config: LoadTestConfig): Promise<TestRunRecord> {
    const uniqueChannelIds = Array.from(new Set(config.channelIds ?? []));
    if (uniqueChannelIds.length === 0) {
      throw new Error('请至少选择一个有效的协议通道');
    }

    // Synchronous atomic channel lock reservation: disjoint channels can run concurrently,
    // while overlapping channels are immediately rejected (HTTP 400).
    const overlapping = uniqueChannelIds.filter((id) => this.channelLocks.has(id));
    if (overlapping.length > 0) {
      throw new Error(
        `通道 ${overlapping.join(', ')} 正在被其他压测任务占用，请选择不重叠的通道或先停止当前任务`
      );
    }

    const lockToken = `lock-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    for (const chId of uniqueChannelIds) {
      this.channelLocks.set(chId, lockToken);
    }

    const releaseLocks = (tokenOrRunId: string) => {
      for (const [chId, owner] of this.channelLocks) {
        if (owner === tokenOrRunId || owner === lockToken) {
          this.channelLocks.delete(chId);
        }
      }
    };

    const runner = new SingleLoadRunner(
      this.deps,
      (req) => this.sendSingle(req),
      (finishedRunId) => {
        this.runners.delete(finishedRunId);
        releaseLocks(finishedRunId);
      }
    );
    this.pendingRunners.add(runner);

    try {
      const record = await runner.startRun(config);
      this.runners.set(record.id, runner);
      for (const chId of uniqueChannelIds) {
        if (this.channelLocks.get(chId) === lockToken) {
          this.channelLocks.set(chId, record.id);
        }
      }
      return record;
    } catch (err) {
      releaseLocks(lockToken);
      throw err;
    } finally {
      this.pendingRunners.delete(runner);
    }
  }

  /**
   * Send a single SMS (possibly multi-segment) on demand in Scenario Lab and verify
   * submit ack, async delivery report, and Mock Gateway reassembled content.
   */
  async sendSingle(req: SingleSendRequest): Promise<SingleSendResult> {
    const channel = this.deps.db.getChannel(req.channelId);
    if (!channel) {
      throw new Error(`未找到通道: ${req.channelId}`);
    }

    const refNum = Math.floor(1 + Math.random() * (req.udhMode === '7byte' ? 65000 : 250));
    const split = prepareSmsSegments(req.content, {
      encodingMode: req.encodingMode,
      udhMode: req.udhMode,
      normalizeCrlf: req.normalizeCrlf ?? false,
      refNum,
    });

    const client = createSmsClient(channel);
    client.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
    client.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);

    const reportMap = new Map<string, { event: DeliveryReportEvent; receivedAtMs: number }>();
    const sentTimes = new Map<string, number>();

    client.onReport = (rpt) => {
      reportMap.set(rpt.msgId, { event: rpt, receivedAtMs: performance.now() });
    };

    const segmentResults: SingleSendSegmentResult[] = [];
    const useV3Unsplit =
      channel.protocol === 'http_v3' && Boolean(channel.httpV3NoSplitLongSms) && req.content.length <= 1000;
    const pkTotal = useV3Unsplit ? 1 : split.chunks.length;
    try {
      await client.connect();
      if (useV3Unsplit) {
        const t0 = performance.now();
        const ack = await client.submit({
          destPhone: req.phone,
          srcId: channel.spId,
          serviceId: channel.serviceId,
          msgFmt: 8,
          tpUdhi: 0,
          pkTotal: 1,
          pkNumber: 1,
          payloadBytes: new Uint8Array(0),
          rawText: req.content,
        });
        sentTimes.set(ack.msgId, t0);
        segmentResults.push({
          index: 1,
          total: 1,
          sequenceId: ack.sequenceId,
          msgId: ack.msgId,
          resultCode: ack.result,
          resultMessage: ack.resultMessage,
          latencyMs: Number(ack.latencyMs.toFixed(2)),
        });
      } else {
        const tpUdhi = pkTotal > 1 ? 1 : 0;

        for (const chunk of split.chunks) {
          const t0 = performance.now();
          const ack = await client.submit({
            destPhone: req.phone,
            srcId: channel.spId,
            serviceId: channel.serviceId,
            msgFmt: chunk.msgFmt,
            tpUdhi,
            pkTotal,
            pkNumber: chunk.index,
            payloadBytes: chunk.payloadBytes,
          });
          sentTimes.set(ack.msgId, t0);
          segmentResults.push({
            index: chunk.index,
            total: chunk.total,
            sequenceId: ack.sequenceId,
            msgId: ack.msgId,
            resultCode: ack.result,
            resultMessage: ack.resultMessage,
            latencyMs: Number(ack.latencyMs.toFixed(2)),
          });
        }
      }

      const waitMs = Math.min(10_000, Math.max(100, req.waitReportMs ?? 1500));
      const expectedMsgIds = segmentResults
        .filter((s) => s.resultCode === 0 && s.msgId)
        .map((s) => s.msgId);

      const waitStart = Date.now();
      while (
        expectedMsgIds.some((id) => !reportMap.has(id)) &&
        Date.now() - waitStart < waitMs
      ) {
        await new Promise((r) => setTimeout(r, 40));
      }

      for (const seg of segmentResults) {
        const rpt = reportMap.get(seg.msgId);
        if (rpt) {
          seg.reportStatus = rpt.event.stat;
          seg.reportErrorCode = rpt.event.errCode;
          const sentAt = sentTimes.get(seg.msgId) ?? performance.now();
          seg.reportLatencyMs = Number((rpt.receivedAtMs - sentAt).toFixed(2));
        }
      }

      // Check Mock Gateway inbox for reassembled text match
      const inboxItems = this.deps.mockManager.getInbox(channel.protocol);
      const normalizedPhone = normalizeDestPhone(req.phone, channel.autoPrefix86);
      const lastMsgId = expectedMsgIds[expectedMsgIds.length - 1];
      const mockItem = inboxItems.find(
        (item) =>
          (item.phone === normalizedPhone || item.phone === req.phone) &&
          ((pkTotal > 1 && item.isLongSms && item.refNum === refNum) ||
            (lastMsgId && item.msgId === lastMsgId))
      );

      const allOk = segmentResults.every((s) => s.resultCode === 0);
      const exactMatch = mockItem
        ? mockItem.text === split.preview.normalizedText
        : undefined;

      return {
        success: allOk,
        protocol: channel.protocol,
        channelId: channel.id,
        phone: req.phone,
        preview: split.preview,
        segmentResults,
        mockInboxItem: mockItem,
        exactMatch,
      };
    } catch (err) {
      return {
        success: false,
        protocol: channel.protocol,
        channelId: channel.id,
        phone: req.phone,
        preview: split.preview,
        segmentResults,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  async testChannelHandshake(
    channel: ChannelConfig
  ): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const client = createSmsClient(channel);
    client.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
    const t0 = performance.now();
    try {
      await client.connect();
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      return {
        ok: true,
        latencyMs,
        message: `${channel.protocol.toUpperCase()} 握手鉴权成功 (${latencyMs}ms)`,
      };
    } catch (err) {
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      return {
        ok: false,
        latencyMs,
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  /**
   * Run all templates in the database sequentially over a single connected session
   * and produce a full-scenario conformance pass/fail verdict table.
   */
  async runConformanceSuite(opts: {
    channelId: string;
    phone?: string;
    waitReportMs?: number;
  }): Promise<ConformanceSuiteResult> {
    const channel = this.deps.db.getChannel(opts.channelId);
    if (!channel) {
      throw new Error(`未找到通道: ${opts.channelId}`);
    }

    const suiteStartMs = performance.now();
    const templates = this.deps.db.listTemplates();
    const basePhone = opts.phone?.trim() || '13800138000';
    const waitMs = Math.min(5000, Math.max(150, opts.waitReportMs ?? 900));

    const client = createSmsClient(channel);
    client.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
    client.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);

    const reportMap = new Map<string, { event: DeliveryReportEvent; receivedAtMs: number }>();
    client.onReport = (rpt) => {
      reportMap.set(rpt.msgId, { event: rpt, receivedAtMs: performance.now() });
    };

    const cases: ConformanceCaseResult[] = [];
    try {
      await client.connect();

      for (let idx = 0; idx < templates.length; idx++) {
        const tpl = templates[idx];
        const caseStartMs = performance.now();
        const refNum = ((idx + 1) * 17) % (tpl.udhMode === '7byte' ? 65000 : 250) + 1;
        const phone = basePhone;
        const split = prepareSmsSegments(tpl.content, {
          encodingMode: tpl.encodingMode,
          udhMode: tpl.udhMode,
          normalizeCrlf: false,
          refNum,
        });

        try {
          const expectedMsgIds: string[] = [];
          const errors: string[] = [];
          let submitOk = true;
          let maxSubmitLatency = 0;

          const pkTotal = split.chunks.length;
          const tpUdhi = pkTotal > 1 ? 1 : 0;

          for (const chunk of split.chunks) {
            const ack = await client.submit({
              destPhone: phone,
              srcId: channel.spId,
              serviceId: channel.serviceId,
              msgFmt: chunk.msgFmt,
              tpUdhi,
              pkTotal,
              pkNumber: chunk.index,
              payloadBytes: chunk.payloadBytes,
            });
            maxSubmitLatency = Math.max(maxSubmitLatency, ack.latencyMs);
            if (ack.result !== 0) {
              submitOk = false;
              errors.push(`Seg ${chunk.index}: ${ack.resultMessage}`);
            } else if (ack.msgId) {
              expectedMsgIds.push(ack.msgId);
            }
          }

          const waitStart = Date.now();
          while (
            expectedMsgIds.some((id) => !reportMap.has(id)) &&
            Date.now() - waitStart < waitMs
          ) {
            await new Promise((r) => setTimeout(r, 25));
          }

          const reports = expectedMsgIds
            .map((id) => reportMap.get(id)?.event)
            .filter((e): e is DeliveryReportEvent => Boolean(e));
          const allDelivered =
            expectedMsgIds.length > 0 &&
            reports.length === expectedMsgIds.length &&
            reports.every((r) => r.isDelivered);

          const normalizedPhone = normalizeDestPhone(phone, channel.autoPrefix86);
          const lastMsgId = expectedMsgIds[expectedMsgIds.length - 1];
          const mockItem = this.deps.mockManager
            .getInbox(channel.protocol)
            .find(
              (item) =>
                (item.phone === normalizedPhone || item.phone === phone) &&
                ((pkTotal > 1 && item.isLongSms && item.refNum === refNum) ||
                  (lastMsgId && item.msgId === lastMsgId))
            );
          const exactMatch = mockItem
            ? mockItem.text === split.preview.normalizedText
            : undefined;

          if (!allDelivered) {
            errors.push(
              `回执 ${reports.length}/${expectedMsgIds.length} (delivered=${reports.filter((r) => r.isDelivered).length})`
            );
          }
          if (channel.isBuiltinMock && exactMatch !== true) {
            errors.push('Mock 网关还原内容不一致或未收到');
          }

          const passed =
            submitOk &&
            allDelivered &&
            (channel.isBuiltinMock ? exactMatch === true : exactMatch !== false);

          cases.push({
            templateId: tpl.id,
            templateName: tpl.name,
            category: tpl.category,
            encodingMode: tpl.encodingMode,
            udhMode: tpl.udhMode,
            totalSegments: split.chunks.length,
            billingUnits: split.preview.billingUnits,
            submitLatencyMs: Number(maxSubmitLatency.toFixed(2)),
            reportStatus: reports[reports.length - 1]?.stat,
            exactMatch,
            passed,
            error: errors.length > 0 ? errors.join('; ') : undefined,
          });
        } catch (err) {
          cases.push({
            templateId: tpl.id,
            templateName: tpl.name,
            category: tpl.category,
            encodingMode: tpl.encodingMode,
            udhMode: tpl.udhMode,
            totalSegments: split.chunks.length,
            billingUnits: split.preview.billingUnits,
            submitLatencyMs: Number((performance.now() - caseStartMs).toFixed(2)),
            passed: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      await client.disconnect().catch(() => {});
    }

    const passedCases = cases.filter((c) => c.passed).length;
    return {
      channelId: channel.id,
      channelName: channel.name,
      protocol: channel.protocol,
      phone: basePhone,
      totalCases: cases.length,
      passedCases,
      durationMs: Number((performance.now() - suiteStartMs).toFixed(2)),
      cases,
    };
  }

  /**
   * Trigger a simulated Mobile-Originated (MO) uplink message from the Mock Gateway.
   * If no client session is currently connected, temporarily connects a matching channel client.
   */
  async triggerMockMo(
    protocol: ProtocolType,
    payload: {
      srcPhone: string;
      destId: string;
      content: string;
      encodingMode?: EncodingMode;
      udhMode?: UdhMode;
      targetAccount?: string;
      targetSessionId?: string;
      instanceId?: string;
    }
  ): Promise<{ pushedSegments: number }> {
    const targetKey = payload.instanceId || protocol;
    if (this.deps.mockManager.hasActiveSession(targetKey)) {
      try {
        const pushedSegments = await this.deps.mockManager.pushMockMo(targetKey, payload);
        if (pushedSegments > 0) {
          return { pushedSegments };
        }
      } catch {
        // Cached worker session may have just disconnected; fall through to temporary receiver
      }
    }

    const allChannels = this.deps.db.listChannels();
    const channel =
      allChannels.find((c) => c.protocol === protocol && c.isBuiltinMock) ??
      allChannels.find((c) => c.protocol === protocol);

    if (!channel) {
      throw new Error(`未找到协议 ${protocol.toUpperCase()} 的可用通道来接收上行 MO`);
    }

    const client = createSmsClient(channel);
    client.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
    client.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);

    try {
      await client.connect();
      const pushedSegments = await this.deps.mockManager.pushMockMo(targetKey, payload);
      await new Promise((r) => setTimeout(r, 150));
      return { pushedSegments };
    } finally {
      await client.disconnect().catch(() => {});
    }
  }
}
