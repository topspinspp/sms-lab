import crypto from 'node:crypto';
import type {
  AcceptanceCheckItem,
  CategoryMetrics,
  ChannelConfig,
  ChannelMetrics,
  FailedSample,
  LatencyBucket,
  LatencyStats,
  MetricsSnapshot,
  ProtocolType,
  RateLimitUnit,
  ScenarioCategory,
  SlaConfig,
  SlaEvaluation,
  TestRunStatus,
} from '@sms-lab/shared';
import type { ClientSocketStats } from '../protocols/common.js';
import type { WorkerCategoryDelta, WorkerMetricsDelta } from './load-worker.js';

export function parseV3DateTimeToMs(str?: string): number | null {
  if (!str) return null;
  const s = str.trim();
  if (s.length !== 19) return null;
  const iso = `${s.slice(0, 10)}T${s.slice(11, 19)}`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export const SUBMIT_LATENCY_EDGES = [5, 10, 20, 50, 100, 200, 500, 1000] as const;
export const REPORT_LATENCY_EDGES = [50, 100, 200, 500, 1000, 3000, 10000] as const;

export function findLatencyBucketIndex(ms: number, edges: readonly number[]): number {
  for (let i = 0; i < edges.length; i++) {
    if (ms < edges[i]) return i;
  }
  return edges.length;
}

function formatEdgeMs(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export function buildLatencyBucketSpecs(
  edges: readonly number[]
): Array<{ label: string; minMs: number; maxMs: number | null }> {
  const specs: Array<{ label: string; minMs: number; maxMs: number | null }> = [];
  for (let i = 0; i <= edges.length; i++) {
    if (i === 0) {
      specs.push({ label: `<${formatEdgeMs(edges[0])}`, minMs: 0, maxMs: edges[0] });
    } else if (i === edges.length) {
      const prev = edges[i - 1];
      specs.push({ label: `≥${formatEdgeMs(prev)}`, minMs: prev, maxMs: null });
    } else {
      const prev = edges[i - 1];
      const cur = edges[i];
      specs.push({
        label: `${formatEdgeMs(prev)}-${formatEdgeMs(cur)}`,
        minMs: prev,
        maxMs: cur,
      });
    }
  }
  return specs;
}

class BoundedLatencySampler {
  private readonly samples: number[] = [];
  private readonly maxSamples = 4096;
  private readonly edges: readonly number[];
  private readonly bucketSpecs: Array<{ label: string; minMs: number; maxMs: number | null }>;
  private readonly bucketCounts: number[];
  private count = 0;
  private sum = 0;
  private sumSq = 0;
  private min = Number.POSITIVE_INFINITY;
  private max = 0;

  constructor(edges: readonly number[]) {
    this.edges = edges;
    this.bucketSpecs = buildLatencyBucketSpecs(edges);
    this.bucketCounts = new Array<number>(edges.length + 1).fill(0);
  }

  private pushReservoir(val: number, totalSeen: number): void {
    if (this.samples.length < this.maxSamples) {
      this.samples.push(val);
    } else {
      const idx = Math.floor(Math.random() * Math.max(1, totalSeen));
      if (idx < this.maxSamples) {
        this.samples[idx] = val;
      }
    }
  }

  record(ms: number): void {
    const val = Math.max(0, ms);
    this.count++;
    this.sum += val;
    this.sumSq += val * val;
    if (val < this.min) this.min = val;
    if (val > this.max) this.max = val;
    this.bucketCounts[findLatencyBucketIndex(val, this.edges)]++;
    this.pushReservoir(val, this.count);
  }

  mergeWorkerSummary(
    samples: number[],
    exact?: {
      count: number;
      sum: number;
      sumSq: number;
      min: number;
      max: number;
      bucketCounts: number[];
    }
  ): void {
    if (exact && exact.count > 0) {
      this.count += exact.count;
      this.sum += exact.sum;
      this.sumSq += exact.sumSq;
      if (exact.min < this.min) this.min = exact.min;
      if (exact.max > this.max) this.max = exact.max;
      const len = Math.min(this.bucketCounts.length, exact.bucketCounts.length);
      for (let i = 0; i < len; i++) {
        this.bucketCounts[i] += exact.bucketCounts[i] || 0;
      }
      for (const ms of samples) {
        this.pushReservoir(Math.max(0, ms), this.count);
      }
      return;
    }
    for (const ms of samples) {
      this.record(ms);
    }
  }

  stats(): LatencyStats {
    const buckets: LatencyBucket[] = this.bucketSpecs.map((spec, idx) => {
      const cnt = this.bucketCounts[idx] ?? 0;
      return {
        label: spec.label,
        minMs: spec.minMs,
        maxMs: spec.maxMs,
        count: cnt,
        pct: this.count > 0 ? Number(((cnt / this.count) * 100).toFixed(2)) : 0,
      };
    });
    if (this.count === 0) {
      return {
        min: 0,
        avg: 0,
        p50: 0,
        p75: 0,
        p90: 0,
        p95: 0,
        p99: 0,
        max: 0,
        count: 0,
        stdDev: 0,
        buckets,
      };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const pick = (q: number) => {
      if (sorted.length === 0) return 0;
      const idx = Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)));
      return Number(sorted[idx].toFixed(2));
    };
    const mean = this.sum / this.count;
    const variance = Math.max(0, this.sumSq / this.count - mean * mean);
    return {
      min: Number(this.min.toFixed(2)),
      avg: Number(mean.toFixed(2)),
      p50: pick(0.5),
      p75: pick(0.75),
      p90: pick(0.9),
      p95: pick(0.95),
      p99: pick(0.99),
      max: Number(this.max.toFixed(2)),
      count: this.count,
      stdDev: Number(Math.sqrt(variance).toFixed(2)),
      buckets,
    };
  }
}

interface PendingReportEntry {
  sentAtMs: number;
  channelId: string;
  protocol: ProtocolType;
  remaining: number;
  category?: ScenarioCategory;
}

interface CategoryAccumulator {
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
  submitLatency: BoundedLatencySampler;
  reportLatency: BoundedLatencySampler;
}

interface ChannelCounters {
  channelId: string;
  channelName: string;
  protocol: ProtocolType;
  pduSent: number;
  pduSuccess: number;
  pduFailed: number;
  logicalSent: number;
  reportsReceived: number;
  reportsDelivered: number;
  reportsFailed: number;
  tickPduSent: number;
  activeConnections: number;
  inFlight: number;
  windowCapacity: number;
  httpActiveSockets?: number;
  httpFreeSockets?: number;
  httpQueuedRequests?: number;
  httpMaxSockets?: number;
}

export class MetricsCollector {
  private readonly runId: string;
  private readonly startedAtMs: number;
  private readonly sla?: SlaConfig;
  private readonly rateLimitUnit: RateLimitUnit;
  private status: TestRunStatus = 'running';

  private totalLogicalSent = 0;
  private totalPduSent = 0;
  private totalSmsCount = 0;
  private totalSubmittedPhones = 0;
  private totalReturnedSmsIds = 0;
  private totalBilledCost = 0;
  private totalPduSuccess = 0;
  private totalPduFailed = 0;
  private totalSubmitTimeout = 0;
  private totalReportsReceived = 0;
  private totalReportsUnique = 0;
  private totalReportsDuplicate = 0;
  private totalReportsDelivered = 0;
  private totalReportsFailed = 0;
  private consecutiveFailures = 0;
  private circuitBroken = false;

  private tickPduSent = 0;
  private tickLogicalSent = 0;
  private tickSmsCount = 0;
  private tickRespCount = 0;
  private tickReportCount = 0;
  private lastTickMs: number;
  private peakPduTps = 0;
  private peakLogicalTps = 0;
  private peakSmsTps = 0;
  private peakRespTps = 0;
  private peakReportTps = 0;

  private readonly submitLatency = new BoundedLatencySampler(SUBMIT_LATENCY_EDGES);
  private readonly reportLatency = new BoundedLatencySampler(REPORT_LATENCY_EDGES);
  private readonly e2eReportLatency = new BoundedLatencySampler(REPORT_LATENCY_EDGES);
  private readonly categoryMap = new Map<ScenarioCategory, CategoryAccumulator>();
  private readonly errorCodes = new Map<string, number>();
  private readonly pendingReports = new Map<string, PendingReportEntry>();
  private readonly channelMap = new Map<string, ChannelCounters>();
  private readonly failedSamples: FailedSample[] = [];
  private readonly maxFailedSamples = 100;
  private readonly workerPendingMap = new Map<number, number>();
  private readonly workerChannelState = new Map<
    string,
    Map<
      number,
      {
        activeConnections: number;
        inFlight: number;
        windowCapacity: number;
        httpActiveSockets?: number;
        httpFreeSockets?: number;
        httpQueuedRequests?: number;
        httpMaxSockets?: number;
      }
    >
  >();

  constructor(
    runId: string,
    channels: ChannelConfig[],
    sla?: SlaConfig,
    rateLimitUnit: RateLimitUnit = 'logical'
  ) {
    this.runId = runId;
    this.startedAtMs = performance.now();
    this.lastTickMs = this.startedAtMs;
    this.sla = sla;
    this.rateLimitUnit = rateLimitUnit;

    for (const ch of channels) {
      this.channelMap.set(ch.id, {
        channelId: ch.id,
        channelName: ch.name,
        protocol: ch.protocol,
        pduSent: 0,
        pduSuccess: 0,
        pduFailed: 0,
        logicalSent: 0,
        reportsReceived: 0,
        reportsDelivered: 0,
        reportsFailed: 0,
        tickPduSent: 0,
        activeConnections: 0,
        inFlight: 0,
        windowCapacity: ch.windowSize,
      });
    }
  }

  setStatus(status: TestRunStatus): void {
    this.status = status;
  }

  updateChannelPoolState(
    channelId: string,
    activeConnections: number,
    inFlight: number,
    windowCapacity: number,
    httpStats?: ClientSocketStats
  ): void {
    const c = this.channelMap.get(channelId);
    if (!c) return;
    if (
      activeConnections === 0 &&
      inFlight === 0 &&
      windowCapacity === 0 &&
      !(httpStats && httpStats.maxSockets > 0)
    ) {
      this.workerChannelState.delete(channelId);
    }
    c.activeConnections = activeConnections;
    c.inFlight = inFlight;
    c.windowCapacity = windowCapacity;
    if (httpStats) {
      c.httpActiveSockets = httpStats.activeSockets;
      c.httpFreeSockets = httpStats.freeSockets;
      c.httpQueuedRequests = httpStats.queuedRequests;
      c.httpMaxSockets = httpStats.maxSockets;
    }
  }

  recordLogicalSent(channelId: string): void {
    this.totalLogicalSent++;
    this.tickLogicalSent++;
    const c = this.channelMap.get(channelId);
    if (c) c.logicalSent++;
  }

  private getOrCreateCategory(category: ScenarioCategory): CategoryAccumulator {
    let acc = this.categoryMap.get(category);
    if (!acc) {
      acc = {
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
        submitLatency: new BoundedLatencySampler(SUBMIT_LATENCY_EDGES),
        reportLatency: new BoundedLatencySampler(REPORT_LATENCY_EDGES),
      };
      this.categoryMap.set(category, acc);
    }
    return acc;
  }

  recordPduDispatched(channelId: string, smsCount = 1, category?: ScenarioCategory): void {
    const sc = Math.max(1, smsCount);
    this.totalPduSent++;
    this.tickPduSent++;
    this.totalSmsCount += sc;
    this.totalSubmittedPhones += sc;
    this.tickSmsCount += sc;
    const c = this.channelMap.get(channelId);
    if (c) {
      c.pduSent++;
      c.tickPduSent++;
    }
    if (category) {
      const cat = this.getOrCreateCategory(category);
      cat.requestsSent++;
      cat.submittedPhones += sc;
    }
  }

  private pushFailedSample(sample: Omit<FailedSample, 'id' | 'timestamp'>): void {
    this.failedSamples.unshift({
      ...sample,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
    });
    if (this.failedSamples.length > this.maxFailedSamples) {
      this.failedSamples.length = this.maxFailedSamples;
    }
  }

  getFailedSamples(): FailedSample[] {
    return [...this.failedSamples];
  }

  markCircuitBroken(): void {
    this.circuitBroken = true;
  }

  mergeWorkerDelta(delta: WorkerMetricsDelta): void {
    const smsDelta = delta.smsCount ?? delta.pduSent;
    this.totalLogicalSent += delta.logicalSent;
    this.tickLogicalSent += delta.logicalSent;
    this.totalPduSent += delta.pduSent;
    this.tickPduSent += delta.pduSent;
    this.totalSmsCount += smsDelta;
    this.totalSubmittedPhones += delta.submittedPhones ?? smsDelta;
    this.totalReturnedSmsIds += delta.returnedSmsIds ?? delta.pduSuccess;
    this.totalBilledCost += delta.billedCost ?? 0;
    this.tickSmsCount += smsDelta;
    this.totalPduSuccess += delta.pduSuccess;
    this.totalPduFailed += delta.pduFailed;
    this.totalSubmitTimeout += delta.submitTimeout;
    this.tickRespCount += delta.respCount;
    this.totalReportsReceived += delta.reportCount;
    this.totalReportsUnique += delta.reportsUnique ?? delta.reportCount;
    this.totalReportsDuplicate += delta.reportsDuplicate ?? 0;
    this.tickReportCount += delta.reportCount;
    this.totalReportsDelivered += delta.reportsDelivered;
    this.totalReportsFailed += delta.reportsFailed;

    if (delta.pduSuccess > 0 && delta.consecutiveFailures === 0) {
      this.consecutiveFailures = 0;
    } else if (delta.consecutiveFailures > this.consecutiveFailures) {
      this.consecutiveFailures = delta.consecutiveFailures;
    }

    this.workerPendingMap.set(delta.workerId, delta.pendingReports);

    this.submitLatency.mergeWorkerSummary(delta.submitLatencies, delta.submitLatencyExact);
    this.reportLatency.mergeWorkerSummary(delta.reportLatencies, delta.reportLatencyExact);
    if (delta.e2eLatencies || delta.e2eLatencyExact) {
      this.e2eReportLatency.mergeWorkerSummary(delta.e2eLatencies ?? [], delta.e2eLatencyExact);
    }
    if (delta.categoryDeltas) {
      for (const cd of delta.categoryDeltas) {
        const cat = this.getOrCreateCategory(cd.category);
        cat.requestsSent += cd.requestsSent;
        cat.requestsSuccess += cd.requestsSuccess;
        cat.requestsFailed += cd.requestsFailed;
        cat.submittedPhones += cd.submittedPhones;
        cat.returnedSmsIds += cd.returnedSmsIds;
        cat.reportsUnique += cd.reportsUnique;
        cat.reportsDelivered += cd.reportsDelivered;
        cat.reportsFailed += cd.reportsFailed;
        cat.reportsDuplicate += cd.reportsDuplicate;
        cat.deliveredWithin10s += cd.deliveredWithin10s;
        cat.deliveredWithin30s += cd.deliveredWithin30s;
        cat.billedCost += cd.billedCost;
        cat.submitLatency.mergeWorkerSummary(cd.submitLatencies, cd.submitLatencyExact);
        cat.reportLatency.mergeWorkerSummary(cd.reportLatencies, cd.reportLatencyExact);
      }
    }
    for (const [code, cnt] of Object.entries(delta.errorCodes)) {
      this.errorCodes.set(code, (this.errorCodes.get(code) ?? 0) + cnt);
    }
    for (const sample of delta.failedSamples) {
      this.pushFailedSample(sample);
    }
    for (const cd of delta.channelDeltas) {
      const c = this.channelMap.get(cd.channelId);
      if (!c) continue;
      c.pduSent += cd.pduSent;
      c.tickPduSent += cd.pduSent;
      c.pduSuccess += cd.pduSuccess;
      c.pduFailed += cd.pduFailed;
      c.logicalSent += cd.logicalSent;
      c.reportsReceived += cd.reportsReceived;
      c.reportsDelivered += cd.reportsDelivered;
      c.reportsFailed += cd.reportsFailed;

      let perWorker = this.workerChannelState.get(cd.channelId);
      if (!perWorker) {
        perWorker = new Map();
        this.workerChannelState.set(cd.channelId, perWorker);
      }
      perWorker.set(delta.workerId, {
        activeConnections: cd.activeConnections,
        inFlight: cd.inFlight,
        windowCapacity: cd.windowCapacity,
        httpActiveSockets: cd.httpActiveSockets,
        httpFreeSockets: cd.httpFreeSockets,
        httpQueuedRequests: cd.httpQueuedRequests,
        httpMaxSockets: cd.httpMaxSockets,
      });

      let sumConns = 0;
      let sumInFlight = 0;
      let sumCap = 0;
      let hasHttpStats = false;
      let sumHttpActive = 0;
      let sumHttpFree = 0;
      let sumHttpQueued = 0;
      let sumHttpMax = 0;
      for (const st of perWorker.values()) {
        sumConns += st.activeConnections;
        sumInFlight += st.inFlight;
        sumCap += st.windowCapacity;
        if (st.httpMaxSockets !== undefined) {
          hasHttpStats = true;
          sumHttpActive += st.httpActiveSockets ?? 0;
          sumHttpFree += st.httpFreeSockets ?? 0;
          sumHttpQueued += st.httpQueuedRequests ?? 0;
          sumHttpMax += st.httpMaxSockets;
        }
      }
      c.activeConnections = sumConns;
      c.inFlight = sumInFlight;
      c.windowCapacity = sumCap;
      if (hasHttpStats) {
        c.httpActiveSockets = sumHttpActive;
        c.httpFreeSockets = sumHttpFree;
        c.httpQueuedRequests = sumHttpQueued;
        c.httpMaxSockets = sumHttpMax;
      }
    }
  }

  recordSubmitSuccess(
    channelId: string,
    protocol: ProtocolType,
    msgId: string,
    latencyMs: number,
    trackReport: boolean,
    expectedReports = 1,
    returnedSmsCount?: number,
    category?: ScenarioCategory
  ): void {
    this.consecutiveFailures = 0;
    this.totalPduSuccess++;
    this.tickRespCount++;
    const returned = returnedSmsCount !== undefined ? returnedSmsCount : expectedReports;
    this.totalReturnedSmsIds += returned;
    this.submitLatency.record(latencyMs);

    const c = this.channelMap.get(channelId);
    if (c) c.pduSuccess++;

    if (category) {
      const cat = this.getOrCreateCategory(category);
      cat.requestsSuccess++;
      cat.returnedSmsIds += returned;
      cat.submitLatency.record(latencyMs);
    }

    if (trackReport && msgId) {
      if (this.pendingReports.size > 200_000) {
        this.pruneStalePendingReports(60_000);
      }
      this.pendingReports.set(`${protocol}:${msgId}`, {
        sentAtMs: performance.now(),
        channelId,
        protocol,
        remaining: Math.max(1, returned || expectedReports),
        category,
      });
    }
  }

  recordSubmitFailure(
    channelId: string,
    protocol: ProtocolType,
    code: number | string,
    isTimeout = false,
    detail?: {
      phone?: string;
      segmentIndex?: number;
      message?: string;
      latencyMs?: number;
      category?: ScenarioCategory;
    }
  ): void {
    this.consecutiveFailures++;
    this.totalPduFailed++;
    if (isTimeout) {
      this.totalSubmitTimeout++;
    } else {
      this.tickRespCount++;
    }
    const c = this.channelMap.get(channelId);
    if (c) c.pduFailed++;
    if (detail?.category) {
      const cat = this.getOrCreateCategory(detail.category);
      cat.requestsFailed++;
    }

    const key = `${protocol}:${code}`;
    this.errorCodes.set(key, (this.errorCodes.get(key) ?? 0) + 1);

    this.pushFailedSample({
      channelId,
      channelName: c?.channelName ?? channelId,
      protocol,
      kind: isTimeout ? 'timeout' : code === 'NET_ERR' ? 'net_error' : 'submit_error',
      phone: detail?.phone ?? '',
      segmentIndex: detail?.segmentIndex,
      code: String(code),
      message: detail?.message ?? `错误码 ${code}`,
      latencyMs: detail?.latencyMs,
    });
  }

  recordReport(
    protocol: ProtocolType,
    channelId: string,
    msgId: string,
    isDelivered: boolean,
    stat: string,
    destPhone = '',
    opts?: {
      isDuplicate?: boolean;
      cost?: number;
      submitTime?: string;
      doneTime?: string;
    }
  ): void {
    const mapKey = `${protocol}:${msgId}`;
    const entry = this.pendingReports.get(mapKey);
    const isDuplicate = Boolean(opts?.isDuplicate);
    let rptLatency: number | undefined;
    if (entry && !isDuplicate) {
      entry.remaining = Math.max(0, entry.remaining - 1);
      if (entry.remaining <= 0) {
        this.pendingReports.delete(mapKey);
      }
      rptLatency = performance.now() - entry.sentAtMs;
      this.reportLatency.record(rptLatency);
    }

    const submitMs = parseV3DateTimeToMs(opts?.submitTime);
    const doneMs = parseV3DateTimeToMs(opts?.doneTime);
    if (submitMs !== null && doneMs !== null && !isDuplicate) {
      this.e2eReportLatency.record(Math.max(0, doneMs - submitMs));
    }

    this.totalReportsReceived++;
    this.tickReportCount++;
    const cid = entry?.channelId ?? channelId;
    const c = this.channelMap.get(cid);
    const cat = entry?.category ? this.getOrCreateCategory(entry.category) : undefined;

    if (isDuplicate) {
      this.totalReportsDuplicate++;
      if (cat) cat.reportsDuplicate++;
      return;
    }

    this.totalReportsUnique++;
    const costUnits = opts?.cost && opts.cost > 0 ? opts.cost : 1;
    this.totalBilledCost += costUnits;
    if (cat) {
      cat.reportsUnique++;
      cat.billedCost += costUnits;
      if (rptLatency !== undefined) cat.reportLatency.record(rptLatency);
    }

    if (isDelivered) {
      this.totalReportsDelivered++;
      if (cat) {
        cat.reportsDelivered++;
        const lat = rptLatency ?? 0;
        if (lat <= 10_000) cat.deliveredWithin10s++;
        if (lat <= 30_000) cat.deliveredWithin30s++;
      }
    } else {
      this.totalReportsFailed++;
      if (cat) cat.reportsFailed++;
      const errKey = `${protocol}:RPT_${stat}`;
      this.errorCodes.set(errKey, (this.errorCodes.get(errKey) ?? 0) + 1);
      this.pushFailedSample({
        channelId: cid,
        channelName: c?.channelName ?? cid,
        protocol,
        kind: 'report_failed',
        phone: destPhone,
        msgId,
        code: stat,
        message: `状态回执异常 (${stat})`,
        latencyMs: rptLatency !== undefined ? Number(rptLatency.toFixed(2)) : undefined,
      });
    }

    if (c) {
      c.reportsReceived++;
      if (isDelivered) c.reportsDelivered++;
      else c.reportsFailed++;
    }
  }

  evaluateSla(): SlaEvaluation | undefined {
    if (!this.sla || !this.sla.enabled) return undefined;
    const reasons: string[] = [];
    const completed = this.totalPduSuccess + this.totalPduFailed;
    const submitSuccessRate =
      completed > 0
        ? (this.totalPduSuccess / completed) * 100
        : 100;
    const lat = this.submitLatency.stats();

    if (
      completed >= 10 &&
      submitSuccessRate < this.sla.minSuccessRatePct
    ) {
      reasons.push(
        `提交成功率 ${submitSuccessRate.toFixed(2)}% 低于阈值 ${this.sla.minSuccessRatePct}%`
      );
    }
    if (this.sla.maxP99LatencyMs > 0 && lat.p99 > this.sla.maxP99LatencyMs) {
      reasons.push(
        `Submit P99 延迟 ${lat.p99}ms 超过阈值 ${this.sla.maxP99LatencyMs}ms`
      );
    }
    if (
      this.sla.maxConsecutiveFailures > 0 &&
      this.consecutiveFailures >= this.sla.maxConsecutiveFailures
    ) {
      reasons.push(
        `连续失败次数 ${this.consecutiveFailures} 达到熔断上限 ${this.sla.maxConsecutiveFailures}`
      );
    }
    const pendingCnt = this.getPendingReportCount();
    if (
      this.sla.maxPendingReports &&
      this.sla.maxPendingReports > 0 &&
      pendingCnt > this.sla.maxPendingReports
    ) {
      reasons.push(
        `在途未回收回执积压 ${pendingCnt} 超过上限 ${this.sla.maxPendingReports}`
      );
    }

    const breached = reasons.length > 0 || this.circuitBroken;
    return {
      enabled: true,
      passed: !breached,
      breached,
      circuitBroken: this.circuitBroken,
      reasons,
    };
  }

  pruneStalePendingReports(maxAgeMs = 120_000): void {
    const now = performance.now();
    for (const [k, v] of this.pendingReports) {
      if (now - v.sentAtMs > maxAgeMs) {
        this.pendingReports.delete(k);
      }
    }
  }

  getPendingReportCount(): number {
    if (this.workerPendingMap.size > 0) {
      let total = 0;
      for (const n of this.workerPendingMap.values()) total += n;
      return total;
    }
    return this.pendingReports.size;
  }

  snapshot(targetQps: number, resetTick = true): MetricsSnapshot {
    const now = performance.now();
    const dtSec = Math.max(0.05, (now - this.lastTickMs) / 1000);

    const pduTps = Number((this.tickPduSent / dtSec).toFixed(1));
    const logicalTps = Number((this.tickLogicalSent / dtSec).toFixed(1));
    const smsTps = Number((this.tickSmsCount / dtSec).toFixed(1));
    const respTps = Number((this.tickRespCount / dtSec).toFixed(1));
    const reportTps = Number((this.tickReportCount / dtSec).toFixed(1));
    if (pduTps > this.peakPduTps) this.peakPduTps = pduTps;
    if (logicalTps > this.peakLogicalTps) this.peakLogicalTps = logicalTps;
    if (smsTps > this.peakSmsTps) this.peakSmsTps = smsTps;
    if (respTps > this.peakRespTps) this.peakRespTps = respTps;
    if (reportTps > this.peakReportTps) this.peakReportTps = reportTps;

    const totalElapsedSec = Math.max(0.05, (now - this.startedAtMs) / 1000);
    const avgPduTps = Number((this.totalPduSent / totalElapsedSec).toFixed(1));
    const avgLogicalTps = Number((this.totalLogicalSent / totalElapsedSec).toFixed(1));
    const avgSmsTps = Number((this.totalSmsCount / totalElapsedSec).toFixed(1));

    const channelMetrics: ChannelMetrics[] = [];
    for (const c of this.channelMap.values()) {
      channelMetrics.push({
        channelId: c.channelId,
        channelName: c.channelName,
        protocol: c.protocol,
        pduSent: c.pduSent,
        pduSuccess: c.pduSuccess,
        pduFailed: c.pduFailed,
        logicalSent: c.logicalSent,
        reportsReceived: c.reportsReceived,
        reportsDelivered: c.reportsDelivered,
        reportsFailed: c.reportsFailed,
        currentPduTps: Number((c.tickPduSent / dtSec).toFixed(1)),
        activeConnections: c.activeConnections,
        inFlight: c.inFlight,
        windowCapacity: c.windowCapacity,
        ...(c.httpMaxSockets !== undefined
          ? {
              httpActiveSockets: c.httpActiveSockets ?? 0,
              httpFreeSockets: c.httpFreeSockets ?? 0,
              httpQueuedRequests: c.httpQueuedRequests ?? 0,
              httpMaxSockets: c.httpMaxSockets,
            }
          : {}),
      });
      if (resetTick) c.tickPduSent = 0;
    }

    if (resetTick) {
      this.tickPduSent = 0;
      this.tickLogicalSent = 0;
      this.tickSmsCount = 0;
      this.tickRespCount = 0;
      this.tickReportCount = 0;
      this.lastTickMs = now;
    }

    const completed = this.totalPduSuccess + this.totalPduFailed;
    const submitSuccessRate =
      completed > 0
        ? Number(((this.totalPduSuccess / completed) * 100).toFixed(2))
        : 100;
    const reportDeliveryRate =
      this.totalReportsReceived > 0
        ? Number(
            ((this.totalReportsDelivered / this.totalReportsReceived) * 100).toFixed(2)
          )
        : 100;

    const submitLatencyStats = this.submitLatency.stats();
    const reportLatencyStats = this.reportLatency.stats();
    const e2eLatencyStats = this.e2eReportLatency.stats();
    const phoneReturnRate =
      this.totalSubmittedPhones > 0
        ? Number(((this.totalReturnedSmsIds / this.totalSubmittedPhones) * 100).toFixed(2))
        : 100;
    const duplicateReportRate =
      this.totalReportsReceived > 0
        ? Number(((this.totalReportsDuplicate / this.totalReportsReceived) * 100).toFixed(2))
        : 0;
    const reportRecoveryRate =
      this.totalReturnedSmsIds > 0
        ? Number(
            Math.min(100, (this.totalReportsUnique / this.totalReturnedSmsIds) * 100).toFixed(2)
          )
        : 100;

    const categoryMetrics: CategoryMetrics[] = [];
    for (const acc of this.categoryMap.values()) {
      const sLat = acc.submitLatency.stats();
      const rLat = acc.reportLatency.stats();
      const reqDone = acc.requestsSuccess + acc.requestsFailed;
      const totalRpt = acc.reportsUnique + acc.reportsDuplicate;
      const denom = Math.max(1, acc.returnedSmsIds);
      categoryMetrics.push({
        category: acc.category,
        requestsSent: acc.requestsSent,
        requestsSuccess: acc.requestsSuccess,
        requestsFailed: acc.requestsFailed,
        submittedPhones: acc.submittedPhones,
        returnedSmsIds: acc.returnedSmsIds,
        phoneReturnRate:
          acc.submittedPhones > 0
            ? Number(((acc.returnedSmsIds / acc.submittedPhones) * 100).toFixed(2))
            : 100,
        submitSuccessRate:
          reqDone > 0 ? Number(((acc.requestsSuccess / reqDone) * 100).toFixed(2)) : 100,
        submitAvgMs: sLat.avg,
        submitP95Ms: sLat.p95,
        submitP99Ms: sLat.p99,
        reportsUnique: acc.reportsUnique,
        reportsDelivered: acc.reportsDelivered,
        reportsFailed: acc.reportsFailed,
        reportsDuplicate: acc.reportsDuplicate,
        reportRecoveryRate:
          acc.returnedSmsIds > 0
            ? Number(Math.min(100, (acc.reportsUnique / denom) * 100).toFixed(2))
            : 100,
        deliveryRate:
          acc.returnedSmsIds > 0
            ? Number(((acc.reportsDelivered / denom) * 100).toFixed(2))
            : 100,
        duplicateRate:
          totalRpt > 0 ? Number(((acc.reportsDuplicate / totalRpt) * 100).toFixed(2)) : 0,
        within10sRate:
          acc.returnedSmsIds > 0
            ? Number(((acc.deliveredWithin10s / denom) * 100).toFixed(2))
            : 100,
        within30sRate:
          acc.returnedSmsIds > 0
            ? Number(((acc.deliveredWithin30s / denom) * 100).toFixed(2))
            : 100,
        reportAvgMs: rLat.avg,
        reportP95Ms: rLat.p95,
        reportP99Ms: rLat.p99,
        billedCost: acc.billedCost,
      });
    }

    const acceptanceChecks: AcceptanceCheckItem[] = [
      {
        key: 'submitSuccessRate',
        name: '接口成功率',
        target: '≥ 99.9%',
        actual: `${submitSuccessRate}%`,
        passed: submitSuccessRate >= 99.9,
      },
      {
        key: 'submitAvgMs',
        name: '接口响应平均耗时',
        target: '< 300ms',
        actual: `${submitLatencyStats.avg}ms`,
        passed: submitLatencyStats.avg < 300,
      },
      {
        key: 'submitP95Ms',
        name: '接口响应 P95',
        target: '< 500ms',
        actual: `${submitLatencyStats.p95}ms`,
        passed: submitLatencyStats.p95 < 500,
      },
      {
        key: 'submitP99Ms',
        name: '接口响应 P99',
        target: '< 800ms',
        actual: `${submitLatencyStats.p99}ms`,
        passed: submitLatencyStats.p99 < 800,
      },
      {
        key: 'phoneReturnRate',
        name: '号码全量返回率',
        target: '100%',
        actual: `${phoneReturnRate}% (${this.totalReturnedSmsIds}/${this.totalSubmittedPhones})`,
        passed: phoneReturnRate >= 100,
      },
      {
        key: 'reportRecoveryRate',
        name: '回执回收率',
        target: '≥ 99%',
        actual: `${reportRecoveryRate}%`,
        passed: reportRecoveryRate >= 99,
      },
      {
        key: 'duplicateReportRate',
        name: '重复推送率',
        target: '≤ 1%',
        actual: `${duplicateReportRate}%`,
        passed: duplicateReportRate <= 1,
      },
    ];
    for (const cm of categoryMetrics) {
      if (cm.category === 'otp') {
        acceptanceChecks.push({
          key: 'cat_otp',
          name: '验证码状态率 & 10s到达率',
          target: '状态≥95% / 10s≥85%',
          actual: `状态 ${cm.deliveryRate}% / 10s ${cm.within10sRate}%`,
          passed: cm.deliveryRate >= 95 && cm.within10sRate >= 85,
        });
      } else if (cm.category === 'notify') {
        acceptanceChecks.push({
          key: 'cat_notify',
          name: '动参通知状态率 & 10s到达率',
          target: '状态≥95% / 10s≥85%',
          actual: `状态 ${cm.deliveryRate}% / 10s ${cm.within10sRate}%`,
          passed: cm.deliveryRate >= 95 && cm.within10sRate >= 85,
        });
      } else if (cm.category === 'batch') {
        acceptanceChecks.push({
          key: 'cat_batch',
          name: '批量状态率 & 30s到达率',
          target: '状态≥85% / 30s≥90%',
          actual: `状态 ${cm.deliveryRate}% / 30s ${cm.within30sRate}%`,
          passed: cm.deliveryRate >= 85 && cm.within30sRate >= 90,
        });
      }
    }

    return {
      runId: this.runId,
      status: this.status,
      elapsedMs: Math.round(now - this.startedAtMs),
      timestamp: new Date().toISOString(),
      rateLimitUnit: this.rateLimitUnit,
      targetQps,
      pduTps,
      logicalTps,
      smsTps,
      respTps,
      reportTps,
      avgPduTps,
      avgLogicalTps,
      avgSmsTps,
      peakPduTps: this.peakPduTps,
      peakLogicalTps: this.peakLogicalTps,
      peakSmsTps: this.peakSmsTps,
      peakRespTps: this.peakRespTps,
      peakReportTps: this.peakReportTps,
      totalLogicalSent: this.totalLogicalSent,
      totalPduSent: this.totalPduSent,
      totalSmsCount: this.totalSmsCount,
      totalSubmittedPhones: this.totalSubmittedPhones,
      totalReturnedSmsIds: this.totalReturnedSmsIds,
      phoneReturnRate,
      totalBilledCost: this.totalBilledCost,
      totalPduSuccess: this.totalPduSuccess,
      totalPduFailed: this.totalPduFailed,
      totalSubmitTimeout: this.totalSubmitTimeout,
      totalReportsReceived: this.totalReportsReceived,
      totalReportsUnique: this.totalReportsUnique,
      totalReportsDuplicate: this.totalReportsDuplicate,
      duplicateReportRate,
      reportRecoveryRate,
      totalReportsDelivered: this.totalReportsDelivered,
      totalReportsFailed: this.totalReportsFailed,
      pendingReports: this.getPendingReportCount(),
      submitSuccessRate,
      reportDeliveryRate,
      submitLatency: submitLatencyStats,
      reportLatency: reportLatencyStats,
      e2eReportLatency: (e2eLatencyStats.count ?? 0) > 0 ? e2eLatencyStats : undefined,
      categoryMetrics: categoryMetrics.length > 0 ? categoryMetrics : undefined,
      acceptanceChecks,
      errorCodes: Object.fromEntries(this.errorCodes),
      channelMetrics,
      sla: this.evaluateSla(),
      failedSamplesCount: this.failedSamples.length,
    };
  }
}
