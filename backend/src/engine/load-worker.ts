import { parentPort, workerData } from 'node:worker_threads';
import {
  RefNumGenerator,
  type ChannelConfig,
  type FailedSample,
  type LoadTestConfig,
  type ProtocolType,
  type ScenarioCategory,
} from '@sms-lab/shared';
import {
  materializePreparedSms,
  prepareSmsSegmentsFast,
  type FastPreparedSms,
} from '../protocols/codec-helper.js';
import type {
  ClientSocketStats,
  ISmsClient,
  MoDeliverEvent,
  RawPacketEvent,
} from '../protocols/common.js';
import { createSmsClient } from '../protocols/inspector.js';
import {
  findLatencyBucketIndex,
  parseV3DateTimeToMs,
  REPORT_LATENCY_EDGES,
  SUBMIT_LATENCY_EDGES,
} from './metrics.js';
import { DynamicRateLimiter, getStagesTotalDurationSec } from './rate-limiter.js';

export interface LoadWorkerChannelShard {
  channel: ChannelConfig;
  connections: number;
}

export interface LoadWorkerScenarioInput {
  weight: number;
  content: string;
  category?: ScenarioCategory;
  batchSize?: number;
}

export interface LoadWorkerInitData {
  workerId: number;
  totalWorkers?: number;
  config: LoadTestConfig;
  channelShards: LoadWorkerChannelShard[];
  workerChannelWeights?: Record<string, number>;
  scenarios: LoadWorkerScenarioInput[];
  seqStartOffset: number;
}

export interface WorkerChannelDelta {
  channelId: string;
  pduSent: number;
  pduSuccess: number;
  pduFailed: number;
  logicalSent: number;
  reportsReceived: number;
  reportsDelivered: number;
  reportsFailed: number;
  activeConnections: number;
  inFlight: number;
  windowCapacity: number;
  httpActiveSockets?: number;
  httpFreeSockets?: number;
  httpQueuedRequests?: number;
  httpMaxSockets?: number;
}

export interface WorkerLatencyExact {
  count: number;
  sum: number;
  sumSq: number;
  min: number;
  max: number;
  bucketCounts: number[];
}

export interface WorkerCategoryDelta {
  category: ScenarioCategory;
  requestsSent: number;
  requestsSuccess: number;
  requestsFailed: number;
  submittedPhones: number;
  returnedSmsIds: number;
  reportsUnique: number;
  reportsDelivered: number;
  reportsFailed: number;
  reportsDuplicate: number;
  deliveredWithin10s: number;
  deliveredWithin30s: number;
  billedCost: number;
  submitLatencies: number[];
  reportLatencies: number[];
  submitLatencyExact?: WorkerLatencyExact;
  reportLatencyExact?: WorkerLatencyExact;
}

export interface WorkerMetricsDelta {
  workerId: number;
  logicalSent: number;
  pduSent: number;
  smsCount: number;
  submittedPhones: number;
  returnedSmsIds: number;
  billedCost: number;
  pduSuccess: number;
  pduFailed: number;
  submitTimeout: number;
  respCount: number;
  reportCount: number;
  reportsUnique: number;
  reportsDuplicate: number;
  reportsDelivered: number;
  reportsFailed: number;
  pendingReports: number;
  consecutiveFailures: number;
  submitLatencies: number[];
  reportLatencies: number[];
  e2eLatencies?: number[];
  submitLatencyExact?: WorkerLatencyExact;
  reportLatencyExact?: WorkerLatencyExact;
  e2eLatencyExact?: WorkerLatencyExact;
  categoryDeltas?: WorkerCategoryDelta[];
  errorCodes: Record<string, number>;
  channelDeltas: WorkerChannelDelta[];
  failedSamples: Array<Omit<FailedSample, 'id' | 'timestamp'>>;
}

interface PendingReportEntry {
  sentAtMs: number;
  channelId: string;
  remaining: number;
  category?: ScenarioCategory;
}

interface CompiledScenario {
  weight: number;
  pickWeight: number;
  content: string;
  category?: ScenarioCategory;
  batchSize?: number;
  hasPlaceholders: boolean;
  precompiled?: FastPreparedSms;
}

interface ActivePool {
  config: ChannelConfig;
  clients: ISmsClient[];
  rrIndex: number;
  targetConnections?: number;
}

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/;
const WORKER_CONNECT_BATCH_SIZE = 20;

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

function buildWorkerDispatchRing(
  pools: ActivePool[],
  config: LoadTestConfig,
  workerChannelWeights?: Record<string, number>
): ActivePool[] {
  const live = pools.filter((p) => p.clients.length > 0);
  if (live.length <= 1) return live;
  const mode = config.channelDispatchMode ?? 'equal';
  if (!workerChannelWeights && mode === 'equal') return live;

  const rawWeights = live.map((p) => {
    if (workerChannelWeights && workerChannelWeights[p.config.id] !== undefined) {
      return Math.max(1, Math.round(workerChannelWeights[p.config.id]));
    }
    return mode === 'by_connections'
      ? Math.max(1, p.targetConnections ?? p.clients.length)
      : Math.max(1, Math.min(100, Math.round(config.channelWeights?.[p.config.id] ?? 1)));
  });
  let divisor = rawWeights[0];
  for (let i = 1; i < rawWeights.length; i++) {
    divisor = gcd(divisor, rawWeights[i]);
  }
  const scaled = rawWeights.map((w) => Math.max(1, Math.round(w / divisor)));
  const total = scaled.reduce((a, b) => a + b, 0);
  const ring: ActivePool[] = [];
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

async function main() {
  const port = parentPort;
  if (!port) return;

  const init = workerData as LoadWorkerInitData;
  const { workerId, config, channelShards, workerChannelWeights, scenarios, seqStartOffset } = init;

  const hasHeteroBatch =
    config.rateLimitUnit === 'sms' || scenarios.some((s) => s.batchSize && s.batchSize > 0);
  const compiledScenarios: CompiledScenario[] = scenarios.map((s) => {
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

  const totalWeight = compiledScenarios.reduce((acc, s) => acc + s.pickWeight, 0);
  const pickScenario = (): CompiledScenario => {
    if (compiledScenarios.length === 1) return compiledScenarios[0];
    let r = Math.random() * totalWeight;
    for (const s of compiledScenarios) {
      r -= s.pickWeight;
      if (r <= 0) return s;
    }
    return compiledScenarios[0];
  };

  const captureMode = config.packetCaptureMode ?? 'all';
  const sampleRate = Math.max(1, Math.min(10000, config.packetSampleRate ?? 100));
  let frameCounter = 0;
  let pktSecEpoch = 0;
  let pktSecSent = 0;
  const maxIpcPacketsPerSec = captureMode === 'sample' ? 40 : 200;

  const maybeForwardPacket = (pkt: RawPacketEvent): void => {
    if (captureMode === 'off') return;
    frameCounter++;
    if (captureMode === 'sample' && frameCounter % sampleRate !== 0) return;
    const sec = Math.floor(Date.now() / 1000);
    if (sec !== pktSecEpoch) {
      pktSecEpoch = sec;
      pktSecSent = 0;
    }
    if (pktSecSent >= maxIpcPacketsPerSec) return;
    pktSecSent++;
    port.postMessage({
      type: 'packet',
      packet: {
        protocol: pkt.protocol,
        channelId: pkt.channelId,
        channelName: pkt.channelName,
        direction: pkt.direction,
        source: pkt.source,
        frame: new Uint8Array(pkt.frame),
      },
    });
  };

  // Delta accumulators flushed to main thread every 500ms
  let dLogicalSent = 0;
  let dPduSent = 0;
  let dSmsCount = 0;
  let dSubmittedPhones = 0;
  let dReturnedSmsIds = 0;
  let dBilledCost = 0;
  let dPduSuccess = 0;
  let dPduFailed = 0;
  let dSubmitTimeout = 0;
  let dRespCount = 0;
  let dReportCount = 0;
  let dReportsUnique = 0;
  let dReportsDuplicate = 0;
  let dReportsDelivered = 0;
  let dReportsFailed = 0;
  let consecutiveFailures = 0;
  let submitLatencies: number[] = [];
  let reportLatencies: number[] = [];
  let e2eLatencies: number[] = [];
  const createExactAcc = (len: number): WorkerLatencyExact => ({
    count: 0,
    sum: 0,
    sumSq: 0,
    min: Number.POSITIVE_INFINITY,
    max: 0,
    bucketCounts: new Array<number>(len).fill(0),
  });
  let submitExact = createExactAcc(SUBMIT_LATENCY_EDGES.length + 1);
  let reportExact = createExactAcc(REPORT_LATENCY_EDGES.length + 1);
  let e2eExact = createExactAcc(REPORT_LATENCY_EDGES.length + 1);
  const recordExactLatency = (acc: WorkerLatencyExact, val: number, edges: readonly number[]) => {
    const v = Math.max(0, val);
    acc.count++;
    acc.sum += v;
    acc.sumSq += v * v;
    if (v < acc.min) acc.min = v;
    if (v > acc.max) acc.max = v;
    acc.bucketCounts[findLatencyBucketIndex(v, edges)]++;
  };
  let categoryDeltaMap = new Map<ScenarioCategory, WorkerCategoryDelta>();
  const getCatDelta = (category: ScenarioCategory): WorkerCategoryDelta => {
    let cd = categoryDeltaMap.get(category);
    if (!cd) {
      cd = {
        category,
        requestsSent: 0,
        requestsSuccess: 0,
        requestsFailed: 0,
        submittedPhones: 0,
        returnedSmsIds: 0,
        reportsUnique: 0,
        reportsDelivered: 0,
        reportsFailed: 0,
        reportsDuplicate: 0,
        deliveredWithin10s: 0,
        deliveredWithin30s: 0,
        billedCost: 0,
        submitLatencies: [],
        reportLatencies: [],
        submitLatencyExact: createExactAcc(SUBMIT_LATENCY_EDGES.length + 1),
        reportLatencyExact: createExactAcc(REPORT_LATENCY_EDGES.length + 1),
      };
      categoryDeltaMap.set(category, cd);
    }
    return cd;
  };
  let errorCodes: Record<string, number> = {};
  let failedSamples: Array<Omit<FailedSample, 'id' | 'timestamp'>> = [];

  const pendingReports = new Map<string, PendingReportEntry>();
  const channelDeltaMap = new Map<
    string,
    {
      channelId: string;
      channelName: string;
      pduSent: number;
      pduSuccess: number;
      pduFailed: number;
      logicalSent: number;
      reportsReceived: number;
      reportsDelivered: number;
      reportsFailed: number;
    }
  >();

  for (const shard of channelShards) {
    channelDeltaMap.set(shard.channel.id, {
      channelId: shard.channel.id,
      channelName: shard.channel.name,
      pduSent: 0,
      pduSuccess: 0,
      pduFailed: 0,
      logicalSent: 0,
      reportsReceived: 0,
      reportsDelivered: 0,
      reportsFailed: 0,
    });
  }

  const recordFailure = (
    channelId: string,
    protocol: ProtocolType,
    code: number | string,
    isTimeout: boolean,
    detail?: { phone?: string; segmentIndex?: number; message?: string; latencyMs?: number }
  ) => {
    consecutiveFailures++;
    dPduFailed++;
    if (isTimeout) dSubmitTimeout++;
    else dRespCount++;
    const cd = channelDeltaMap.get(channelId);
    if (cd) cd.pduFailed++;
    const key = `${protocol}:${code}`;
    errorCodes[key] = (errorCodes[key] ?? 0) + 1;
    if (failedSamples.length < 25) {
      failedSamples.push({
        channelId,
        channelName: cd?.channelName ?? channelId,
        protocol,
        kind: isTimeout ? 'timeout' : code === 'NET_ERR' ? 'net_error' : 'submit_error',
        phone: detail?.phone ?? '',
        segmentIndex: detail?.segmentIndex,
        code: String(code),
        message: detail?.message ?? `错误码 ${code}`,
        latencyMs: detail?.latencyMs,
      });
    }
  };

  const pools: ActivePool[] = [];
  const pendingConnects: ISmsClient[] = [];

  try {
    for (const shard of channelShards) {
      const effectiveCfg: ChannelConfig = {
        ...shard.channel,
        windowSize: config.windowSize || shard.channel.windowSize || 32,
      };
      const clients: ISmsClient[] = [];
      pools.push({
        config: effectiveCfg,
        clients,
        rrIndex: 0,
        targetConnections: shard.connections,
      });

      const wireAndPushClient = (client: ISmsClient) => {
        if (captureMode !== 'off') {
          client.onPacket = maybeForwardPacket;
        }
        client.onDeliver = (mo: MoDeliverEvent) => {
          port.postMessage({ type: 'mo', mo });
        };
        if (config.enableReportTracking) {
          client.onReport = (rpt) => {
            const mapKey = `${rpt.protocol}:${rpt.msgId}`;
            const entry = pendingReports.get(mapKey);
            const isDup = Boolean(rpt.isDuplicate);
            let rptLatency: number | undefined;
            if (entry && !isDup) {
              entry.remaining = Math.max(0, entry.remaining - 1);
              if (entry.remaining <= 0) pendingReports.delete(mapKey);
              rptLatency = performance.now() - entry.sentAtMs;
              recordExactLatency(reportExact, rptLatency, REPORT_LATENCY_EDGES);
              if (reportLatencies.length < 256) {
                reportLatencies.push(rptLatency);
              } else {
                const idx = Math.floor(Math.random() * 256);
                reportLatencies[idx] = rptLatency;
              }
            }
            if (!isDup && rpt.submitTime && rpt.doneTime) {
              const sMs = parseV3DateTimeToMs(rpt.submitTime);
              const dMs = parseV3DateTimeToMs(rpt.doneTime);
              if (sMs !== null && dMs !== null) {
                const e2eMs = Math.max(0, dMs - sMs);
                recordExactLatency(e2eExact, e2eMs, REPORT_LATENCY_EDGES);
                if (e2eLatencies.length < 256) {
                  e2eLatencies.push(e2eMs);
                } else {
                  e2eLatencies[Math.floor(Math.random() * 256)] = e2eMs;
                }
              }
            }
            dReportCount++;
            const cid = entry?.channelId ?? shard.channel.id;
            const cd = channelDeltaMap.get(cid);
            const cat = entry?.category ? getCatDelta(entry.category) : undefined;
            if (isDup) {
              dReportsDuplicate++;
              if (cat) cat.reportsDuplicate++;
              return;
            }
            dReportsUnique++;
            const costUnits = rpt.cost && rpt.cost > 0 ? rpt.cost : 1;
            dBilledCost += costUnits;
            if (cat) {
              cat.reportsUnique++;
              cat.billedCost += costUnits;
              if (rptLatency !== undefined) {
                recordExactLatency(cat.reportLatencyExact!, rptLatency, REPORT_LATENCY_EDGES);
                if (cat.reportLatencies.length < 128) cat.reportLatencies.push(rptLatency);
                else cat.reportLatencies[Math.floor(Math.random() * 128)] = rptLatency;
              }
            }
            if (cd) cd.reportsReceived++;
            if (rpt.isDelivered) {
              dReportsDelivered++;
              if (cd) cd.reportsDelivered++;
              if (cat) {
                cat.reportsDelivered++;
                const lat = rptLatency ?? 0;
                if (lat <= 10_000) cat.deliveredWithin10s++;
                if (lat <= 30_000) cat.deliveredWithin30s++;
              }
            } else {
              dReportsFailed++;
              if (cd) cd.reportsFailed++;
              if (cat) cat.reportsFailed++;
              const errKey = `${rpt.protocol}:RPT_${rpt.stat}`;
              errorCodes[errKey] = (errorCodes[errKey] ?? 0) + 1;
              if (failedSamples.length < 25) {
                failedSamples.push({
                  channelId: cid,
                  channelName: cd?.channelName ?? cid,
                  protocol: rpt.protocol,
                  kind: 'report_failed',
                  phone: rpt.destPhone,
                  msgId: rpt.msgId,
                  code: rpt.stat,
                  message: `状态回执异常 (${rpt.stat})`,
                  latencyMs:
                    rptLatency !== undefined ? Number(rptLatency.toFixed(2)) : undefined,
                });
              }
            }
          };
        }
        clients.push(client);
        pendingConnects.push(client);
      };

      if (shard.channel.protocol === 'http_v3') {
        const rampUpMs =
          shard.connections > 64 && config.durationSec >= 10
            ? Math.min(3000, Math.ceil(shard.connections / 300) * 1000)
            : 0;
        const client = createSmsClient(effectiveCfg, {
          socketPoolSize: shard.connections,
          workerCount: Math.max(1, init.totalWorkers ?? 1),
          rampUpMs,
        });
        wireAndPushClient(client);
      } else {
        for (let i = 0; i < shard.connections; i++) {
          wireAndPushClient(createSmsClient(effectiveCfg));
        }
      }
    }

    for (let offset = 0; offset < pendingConnects.length; offset += WORKER_CONNECT_BATCH_SIZE) {
      const batch = pendingConnects.slice(offset, offset + WORKER_CONNECT_BATCH_SIZE);
      await Promise.all(batch.map((c) => c.connect()));
    }
  } catch (err) {
    await Promise.allSettled(
      pools.flatMap((p) => p.clients.map((c) => c.disconnect()))
    );
    port.postMessage({
      type: 'error',
      workerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  let stopRequested = false;
  const rateLimiter = new DynamicRateLimiter(config);

  let startResolve: (() => void) | null = null;
  const startBarrier = new Promise<void>((resolve) => {
    startResolve = resolve;
  });

  port.on('message', (msg: { type: string; qps?: number; channelId?: string }) => {
    if (msg.type === 'start') {
      startResolve?.();
    } else if (msg.type === 'stop') {
      stopRequested = true;
      startResolve?.();
    } else if (msg.type === 'setQps' && typeof msg.qps === 'number') {
      rateLimiter.setTargetQps(msg.qps);
    } else if (msg.type === 'disconnectChannel' && typeof msg.channelId === 'string') {
      const targetId = msg.channelId;
      for (let i = pools.length - 1; i >= 0; i--) {
        if (pools[i].config.id !== targetId) continue;
        const removed = pools.splice(i, 1)[0];
        const clients = removed.clients.splice(0, removed.clients.length);
        for (const c of clients) {
          void c.disconnect().catch(() => {});
        }
      }
      if (pools.length === 0) {
        stopRequested = true;
        startResolve?.();
      }
    }
  });

  port.postMessage({ type: 'ready', workerId });
  await startBarrier;

  const flushDelta = () => {
    const channelDeltas: WorkerChannelDelta[] = [];
    const poolById = new Map<string, ActivePool>();
    for (const p of pools) {
      poolById.set(p.config.id, p);
    }
    for (const cd of channelDeltaMap.values()) {
      const p = poolById.get(cd.channelId);
      let activeConns = p ? p.clients.filter((c) => c.isConnected()).length : 0;
      const inFlight = p ? p.clients.reduce((acc, c) => acc + c.getInFlight(), 0) : 0;
      const windowCap = p ? p.clients.reduce((acc, c) => acc + c.getWindowSize(), 0) : 0;
      let httpStats: ClientSocketStats | undefined;
      if (p?.config.protocol === 'http_v3') {
        let a = 0;
        let f = 0;
        let q = 0;
        let m = 0;
        for (const c of p.clients) {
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
      const hasCounts =
        cd.pduSent > 0 ||
        cd.pduSuccess > 0 ||
        cd.pduFailed > 0 ||
        cd.logicalSent > 0 ||
        cd.reportsReceived > 0 ||
        cd.reportsDelivered > 0 ||
        cd.reportsFailed > 0;
      if (!p && !hasCounts) continue;
      channelDeltas.push({
        channelId: cd.channelId,
        pduSent: cd.pduSent,
        pduSuccess: cd.pduSuccess,
        pduFailed: cd.pduFailed,
        logicalSent: cd.logicalSent,
        reportsReceived: cd.reportsReceived,
        reportsDelivered: cd.reportsDelivered,
        reportsFailed: cd.reportsFailed,
        activeConnections: activeConns,
        inFlight,
        windowCapacity: windowCap,
        ...(httpStats
          ? {
              httpActiveSockets: httpStats.activeSockets,
              httpFreeSockets: httpStats.freeSockets,
              httpQueuedRequests: httpStats.queuedRequests,
              httpMaxSockets: httpStats.maxSockets,
            }
          : {}),
      });
      cd.pduSent = 0;
      cd.pduSuccess = 0;
      cd.pduFailed = 0;
      cd.logicalSent = 0;
      cd.reportsReceived = 0;
      cd.reportsDelivered = 0;
      cd.reportsFailed = 0;
    }

    const catDeltas = Array.from(categoryDeltaMap.values());
    const delta: WorkerMetricsDelta = {
      workerId,
      logicalSent: dLogicalSent,
      pduSent: dPduSent,
      smsCount: dSmsCount,
      submittedPhones: dSubmittedPhones,
      returnedSmsIds: dReturnedSmsIds,
      billedCost: dBilledCost,
      pduSuccess: dPduSuccess,
      pduFailed: dPduFailed,
      submitTimeout: dSubmitTimeout,
      respCount: dRespCount,
      reportCount: dReportCount,
      reportsUnique: dReportsUnique,
      reportsDuplicate: dReportsDuplicate,
      reportsDelivered: dReportsDelivered,
      reportsFailed: dReportsFailed,
      pendingReports: pendingReports.size,
      consecutiveFailures,
      submitLatencies,
      reportLatencies,
      e2eLatencies: e2eLatencies.length > 0 ? e2eLatencies : undefined,
      submitLatencyExact: submitExact.count > 0 ? submitExact : undefined,
      reportLatencyExact: reportExact.count > 0 ? reportExact : undefined,
      e2eLatencyExact: e2eExact.count > 0 ? e2eExact : undefined,
      categoryDeltas: catDeltas.length > 0 ? catDeltas : undefined,
      errorCodes,
      channelDeltas,
      failedSamples,
    };

    dLogicalSent = 0;
    dPduSent = 0;
    dSmsCount = 0;
    dSubmittedPhones = 0;
    dReturnedSmsIds = 0;
    dBilledCost = 0;
    dPduSuccess = 0;
    dPduFailed = 0;
    dSubmitTimeout = 0;
    dRespCount = 0;
    dReportCount = 0;
    dReportsUnique = 0;
    dReportsDuplicate = 0;
    dReportsDelivered = 0;
    dReportsFailed = 0;
    submitLatencies = [];
    reportLatencies = [];
    e2eLatencies = [];
    submitExact = createExactAcc(SUBMIT_LATENCY_EDGES.length + 1);
    reportExact = createExactAcc(REPORT_LATENCY_EDGES.length + 1);
    e2eExact = createExactAcc(REPORT_LATENCY_EDGES.length + 1);
    categoryDeltaMap = new Map();
    errorCodes = {};
    failedSamples = [];

    port.postMessage({ type: 'delta', delta });
  };

  const flushTimer = setInterval(flushDelta, 500);

  const refNumGen = new RefNumGenerator();
  const startMs = performance.now();
  const stagesTotalSec =
    config.loadMode === 'stages' ? getStagesTotalDurationSec(config.stages) : 0;
  const maxDurationMs =
    config.loadMode === 'fixed_count'
      ? Math.max(60_000, (config.durationSec || 300) * 1000)
      : config.loadMode === 'stages' && stagesTotalSec > 0
        ? stagesTotalSec * 1000
        : Math.max(1000, (config.durationSec || 30) * 1000);
  const targetTotalMsgs =
    config.loadMode === 'fixed_count'
      ? Math.max(1, config.totalMessages || 1000)
      : Number.POSITIVE_INFINITY;

  const phonePrefix =
    (config.phonePrefix || '1380013').replace(/\D/g, '').slice(0, 7) || '1380013';
  const phonePool = config.phonePool ?? [];
  const csvDataPool = config.csvDataPool ?? [];
  const getCsvRow = (seq: number): Record<string, string> | undefined => {
    if (csvDataPool.length === 0) return undefined;
    return csvDataPool[seq % csvDataPool.length];
  };
  const nextPhone = (seq: number, row?: Record<string, string>): string => {
    if (config.phoneMode === 'csv' && row) {
      const candidate = row.phone || row.mobile || row.tel || Object.values(row)[0];
      if (candidate) return candidate.trim();
    }
    if (config.phoneMode === 'pool' && phonePool.length > 0) {
      return phonePool[seq % phonePool.length];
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
    return tpl.replace(/(?<!\{)\{([a-zA-Z0-9_]+)\}(?!\})/g, (full, key: string) => {
      if (key === 'seq') return String(seq);
      if (key === 'rand6') return rand6;
      if (key === 'time') return getTimeStr();
      if (key === 'phone') return phone;
      if (csvRow && csvRow[key] !== undefined) return csvRow[key];
      return full;
    });
  };

  const allClients: ISmsClient[] = [];
  let totalCap = 0;
  for (const p of pools) {
    for (const c of p.clients) {
      allClients.push(c);
      totalCap += c.getWindowSize();
    }
  }

  let seqCounter = 0;
  let poolRr = 0;
  let dispatchRing = buildWorkerDispatchRing(pools, config, workerChannelWeights);
  let lastPoolCount = pools.length;
  const inFlightDispatchPromises = new Set<Promise<void>>();
  const yieldTick = (qps: number) =>
    qps >= 500
      ? new Promise<void>((r) => setImmediate(r))
      : new Promise<void>((r) => setTimeout(r, 4));

  try {
    while (!stopRequested) {
      const elapsed = performance.now() - startMs;
      if (elapsed >= maxDurationMs || seqCounter >= targetTotalMsgs) {
        break;
      }

      const currentQps = rateLimiter.getTargetQps(elapsed);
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
        dispatchRing = buildWorkerDispatchRing(pools, config, workerChannelWeights);
        lastPoolCount = pools.length;
      }
      for (const c of allClients) c.cork?.();
      try {
        let budget = granted;
        while (budget > 0 && !stopRequested && seqCounter < targetTotalMsgs) {
          if (pools.length !== lastPoolCount) {
            dispatchRing = buildWorkerDispatchRing(pools, config, workerChannelWeights);
            lastPoolCount = pools.length;
          }
          if (dispatchRing.length === 0) {
            stopRequested = true;
            break;
          }
          seqCounter++;
          const globalSeq = seqStartOffset + seqCounter;

          const pool = dispatchRing[poolRr % dispatchRing.length];
          poolRr++;
          if (!pool || pool.clients.length === 0) {
            continue;
          }
          const client = pool.clients[pool.rrIndex++ % pool.clients.length];

          const scenario = pickScenario();
          const maxBatch = pool.config.protocol === 'http_v3' ? 1000 : 100;
          const batchSize = Math.max(
            1,
            Math.min(maxBatch, scenario.batchSize ?? config.batchPhonesPerSubmit ?? 1)
          );
          const csvRow = config.phoneMode === 'csv' ? getCsvRow(globalSeq) : undefined;
          const primaryPhone = nextPhone(globalSeq * batchSize, csvRow);
          let phones: string[] | undefined;
          if (batchSize > 1) {
            phones = [primaryPhone];
            for (let b = 1; b < batchSize; b++) {
              phones.push(nextPhone(globalSeq * batchSize + b));
            }
          }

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
                ? expandTemplate(scenario.content, globalSeq, primaryPhone, csvRow)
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
                ? expandTemplate(scenario.content, globalSeq, primaryPhone, csvRow)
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
            dLogicalSent++;
            dPduSent++;
            dSmsCount += phones ? phones.length : 1;
            const cd = channelDeltaMap.get(pool.config.id);
            if (cd) {
              cd.logicalSent++;
              cd.pduSent++;
            }
            recordFailure(pool.config.id, pool.config.protocol, 'ENCODE_ERROR', false, {
              phone: primaryPhone,
              message: err instanceof Error ? err.message : String(err),
            });
            continue;
          }

          const expectedRecipients = phones ? phones.length : 1;
          const tokenCost =
            config.rateLimitUnit === 'sms'
              ? expectedRecipients
              : config.rateLimitUnit === 'pdu'
                ? Math.max(1, chunks.length)
                : 1;
          budget -= tokenCost;
          if (budget < 0) {
            rateLimiter.consumeExtra(-budget, elapsed);
            budget = 0;
          }

          dLogicalSent++;
          const cd = channelDeltaMap.get(pool.config.id);
          if (cd) cd.logicalSent++;

          const pkTotal = chunks.length;
          const tpUdhi = pkTotal > 1 ? 1 : 0;
          const scCategory = scenario.category;

          const task = (async () => {
            for (let ci = 0; ci < pkTotal; ci++) {
              const chunk = chunks[ci];
              dPduSent++;
              dSmsCount += expectedRecipients;
              dSubmittedPhones += expectedRecipients;
              if (cd) cd.pduSent++;
              const catBefore = scCategory ? getCatDelta(scCategory) : undefined;
              if (catBefore) {
                catBefore.requestsSent++;
                catBefore.submittedPhones += expectedRecipients;
              }
              try {
                const ack = await client.submit({
                  destPhone: primaryPhone,
                  destPhones: phones,
                  srcId: pool.config.spId,
                  serviceId: pool.config.serviceId,
                  msgFmt: chunk.msgFmt,
                  tpUdhi,
                  pkTotal,
                  pkNumber: chunk.index,
                  payloadBytes: chunk.payloadBytes,
                  rawText: chunk.rawText,
                });
                const catAfter = scCategory ? getCatDelta(scCategory) : undefined;
                if (ack.result === 0) {
                  consecutiveFailures = 0;
                  dPduSuccess++;
                  dRespCount++;
                  const returned =
                    ack.returnedSmsCount !== undefined ? ack.returnedSmsCount : expectedRecipients;
                  dReturnedSmsIds += returned;
                  if (cd) cd.pduSuccess++;
                  if (catAfter) {
                    catAfter.requestsSuccess++;
                    catAfter.returnedSmsIds += returned;
                    recordExactLatency(catAfter.submitLatencyExact!, ack.latencyMs, SUBMIT_LATENCY_EDGES);
                    if (catAfter.submitLatencies.length < 128) catAfter.submitLatencies.push(ack.latencyMs);
                    else catAfter.submitLatencies[Math.floor(Math.random() * 128)] = ack.latencyMs;
                  }
                  recordExactLatency(submitExact, ack.latencyMs, SUBMIT_LATENCY_EDGES);
                  if (submitLatencies.length < 256) {
                    submitLatencies.push(ack.latencyMs);
                  } else {
                    submitLatencies[Math.floor(Math.random() * 256)] = ack.latencyMs;
                  }
                  if (config.enableReportTracking && ack.msgId) {
                    if (pendingReports.size > 100_000) {
                      const cutoff = performance.now() - 60_000;
                      for (const [k, v] of pendingReports) {
                        if (v.sentAtMs < cutoff) pendingReports.delete(k);
                      }
                    }
                    pendingReports.set(`${pool.config.protocol}:${ack.msgId}`, {
                      sentAtMs: performance.now(),
                      channelId: pool.config.id,
                      remaining: Math.max(1, returned || expectedRecipients),
                      category: scCategory,
                    });
                  }
                } else {
                  if (catAfter) catAfter.requestsFailed++;
                  recordFailure(pool.config.id, pool.config.protocol, ack.result, false, {
                    phone: phones ? phones.slice(0, 3).join(',') : primaryPhone,
                    segmentIndex: chunk.index,
                    message: ack.resultMessage,
                    latencyMs: ack.latencyMs,
                  });
                }
              } catch (err) {
                const catErr = scCategory ? getCatDelta(scCategory) : undefined;
                if (catErr) catErr.requestsFailed++;
                const msg = err instanceof Error ? err.message : String(err);
                const isTimeout = msg.toLowerCase().includes('timeout');
                recordFailure(
                  pool.config.id,
                  pool.config.protocol,
                  isTimeout ? 'TIMEOUT' : 'NET_ERR',
                  isTimeout,
                  {
                    phone: phones ? phones.slice(0, 3).join(',') : primaryPhone,
                    segmentIndex: chunk.index,
                    message: msg,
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

    await Promise.allSettled(Array.from(inFlightDispatchPromises));

    const drainMs = Math.max(0, (config.drainTimeoutSec ?? 3) * 1000);
    if (drainMs > 0 && config.enableReportTracking) {
      const drainStart = Date.now();
      while (pendingReports.size > 0 && Date.now() - drainStart < drainMs) {
        await new Promise((r) => setTimeout(r, 60));
      }
    }
  } finally {
    clearInterval(flushTimer);
    flushDelta();
    await Promise.allSettled(
      pools.flatMap((p) => p.clients.map((c) => c.disconnect()))
    );
    port.postMessage({ type: 'done', workerId });
  }
}

main().catch((err) => {
  parentPort?.postMessage({
    type: 'error',
    workerId: (workerData as LoadWorkerInitData | undefined)?.workerId ?? 0,
    error: err instanceof Error ? err.message : String(err),
  });
});
