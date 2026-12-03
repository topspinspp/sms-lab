import crypto from 'node:crypto';
import type {
  ChannelConfig,
  ChannelMetrics,
  FailedSample,
  LatencyStats,
  MetricsSnapshot,
  ProtocolType,
  RateLimitUnit,
  SlaConfig,
  SlaEvaluation,
  TestRunStatus,
} from '@sms-lab/shared';
import type { WorkerMetricsDelta } from './load-worker.js';

class BoundedLatencySampler {
  private readonly samples: number[] = [];
  private readonly maxSamples = 4096;
  private count = 0;
  private sum = 0;
  private min = Number.POSITIVE_INFINITY;
  private max = 0;

  record(ms: number): void {
    const val = Math.max(0, ms);
    this.count++;
    this.sum += val;
    if (val < this.min) this.min = val;
    if (val > this.max) this.max = val;

    if (this.samples.length < this.maxSamples) {
      this.samples.push(val);
    } else {
      // Reservoir sampling (Algorithm R) keeps memory bounded at O(1)
      const idx = Math.floor(Math.random() * this.count);
      if (idx < this.maxSamples) {
        this.samples[idx] = val;
      }
    }
  }

  stats(): LatencyStats {
    if (this.count === 0) {
      return { min: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const pick = (q: number) => {
      const idx = Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)));
      return Number(sorted[idx].toFixed(2));
    };
    return {
      min: Number(this.min.toFixed(2)),
      avg: Number((this.sum / this.count).toFixed(2)),
      p50: pick(0.5),
      p90: pick(0.9),
      p95: pick(0.95),
      p99: pick(0.99),
      max: Number(this.max.toFixed(2)),
    };
  }
}

interface PendingReportEntry {
  sentAtMs: number;
  channelId: string;
  protocol: ProtocolType;
  remaining: number;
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
}

export class MetricsCollector {
  private readonly runId: string;
  private readonly startedAtMs: number;
  private readonly sla?: SlaConfig;
  private readonly rateLimitUnit: RateLimitUnit;
  private status: TestRunStatus = 'running';

  private totalLogicalSent = 0;
  private totalPduSent = 0;
  private totalPduSuccess = 0;
  private totalPduFailed = 0;
  private totalSubmitTimeout = 0;
  private totalReportsReceived = 0;
  private totalReportsDelivered = 0;
  private totalReportsFailed = 0;
  private consecutiveFailures = 0;
  private circuitBroken = false;

  private tickPduSent = 0;
  private tickLogicalSent = 0;
  private tickRespCount = 0;
  private tickReportCount = 0;
  private lastTickMs: number;

  private readonly submitLatency = new BoundedLatencySampler();
  private readonly reportLatency = new BoundedLatencySampler();
  private readonly errorCodes = new Map<string, number>();
  private readonly pendingReports = new Map<string, PendingReportEntry>();
  private readonly channelMap = new Map<string, ChannelCounters>();
  private readonly failedSamples: FailedSample[] = [];
  private readonly maxFailedSamples = 100;
  private readonly workerPendingMap = new Map<number, number>();
  private readonly workerChannelState = new Map<
    string,
    Map<number, { activeConnections: number; inFlight: number; windowCapacity: number }>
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
    windowCapacity: number
  ): void {
    const c = this.channelMap.get(channelId);
    if (!c) return;
    if (activeConnections === 0 && inFlight === 0 && windowCapacity === 0) {
      this.workerChannelState.delete(channelId);
    }
    c.activeConnections = activeConnections;
    c.inFlight = inFlight;
    c.windowCapacity = windowCapacity;
  }

  recordLogicalSent(channelId: string): void {
    this.totalLogicalSent++;
    this.tickLogicalSent++;
    const c = this.channelMap.get(channelId);
    if (c) c.logicalSent++;
  }

  recordPduDispatched(channelId: string): void {
    this.totalPduSent++;
    this.tickPduSent++;
    const c = this.channelMap.get(channelId);
    if (c) {
      c.pduSent++;
      c.tickPduSent++;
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
    this.totalLogicalSent += delta.logicalSent;
    this.tickLogicalSent += delta.logicalSent;
    this.totalPduSent += delta.pduSent;
    this.tickPduSent += delta.pduSent;
    this.totalPduSuccess += delta.pduSuccess;
    this.totalPduFailed += delta.pduFailed;
    this.totalSubmitTimeout += delta.submitTimeout;
    this.tickRespCount += delta.respCount;
    this.totalReportsReceived += delta.reportCount;
    this.tickReportCount += delta.reportCount;
    this.totalReportsDelivered += delta.reportsDelivered;
    this.totalReportsFailed += delta.reportsFailed;

    if (delta.pduSuccess > 0 && delta.consecutiveFailures === 0) {
      this.consecutiveFailures = 0;
    } else if (delta.consecutiveFailures > this.consecutiveFailures) {
      this.consecutiveFailures = delta.consecutiveFailures;
    }

    this.workerPendingMap.set(delta.workerId, delta.pendingReports);

    for (const ms of delta.submitLatencies) {
      this.submitLatency.record(ms);
    }
    for (const ms of delta.reportLatencies) {
      this.reportLatency.record(ms);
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
      });

      let sumConns = 0;
      let sumInFlight = 0;
      let sumCap = 0;
      for (const st of perWorker.values()) {
        sumConns += st.activeConnections;
        sumInFlight += st.inFlight;
        sumCap += st.windowCapacity;
      }
      c.activeConnections = sumConns;
      c.inFlight = sumInFlight;
      c.windowCapacity = sumCap;
    }
  }

  recordSubmitSuccess(
    channelId: string,
    protocol: ProtocolType,
    msgId: string,
    latencyMs: number,
    trackReport: boolean,
    expectedReports = 1
  ): void {
    this.consecutiveFailures = 0;
    this.totalPduSuccess++;
    this.tickRespCount++;
    this.submitLatency.record(latencyMs);

    const c = this.channelMap.get(channelId);
    if (c) c.pduSuccess++;

    if (trackReport && msgId) {
      if (this.pendingReports.size > 200_000) {
        this.pruneStalePendingReports(60_000);
      }
      this.pendingReports.set(`${protocol}:${msgId}`, {
        sentAtMs: performance.now(),
        channelId,
        protocol,
        remaining: Math.max(1, expectedReports),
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
    destPhone = ''
  ): void {
    const mapKey = `${protocol}:${msgId}`;
    const entry = this.pendingReports.get(mapKey);
    let rptLatency: number | undefined;
    if (entry) {
      entry.remaining = Math.max(0, entry.remaining - 1);
      if (entry.remaining <= 0) {
        this.pendingReports.delete(mapKey);
      }
      rptLatency = performance.now() - entry.sentAtMs;
      this.reportLatency.record(rptLatency);
    }

    this.totalReportsReceived++;
    this.tickReportCount++;
    const cid = entry?.channelId ?? channelId;
    const c = this.channelMap.get(cid);

    if (isDelivered) {
      this.totalReportsDelivered++;
    } else {
      this.totalReportsFailed++;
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
    const respTps = Number((this.tickRespCount / dtSec).toFixed(1));
    const reportTps = Number((this.tickReportCount / dtSec).toFixed(1));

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
      });
      if (resetTick) c.tickPduSent = 0;
    }

    if (resetTick) {
      this.tickPduSent = 0;
      this.tickLogicalSent = 0;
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

    return {
      runId: this.runId,
      status: this.status,
      elapsedMs: Math.round(now - this.startedAtMs),
      timestamp: new Date().toISOString(),
      rateLimitUnit: this.rateLimitUnit,
      targetQps,
      pduTps,
      logicalTps,
      respTps,
      reportTps,
      totalLogicalSent: this.totalLogicalSent,
      totalPduSent: this.totalPduSent,
      totalPduSuccess: this.totalPduSuccess,
      totalPduFailed: this.totalPduFailed,
      totalSubmitTimeout: this.totalSubmitTimeout,
      totalReportsReceived: this.totalReportsReceived,
      totalReportsDelivered: this.totalReportsDelivered,
      totalReportsFailed: this.totalReportsFailed,
      pendingReports: this.getPendingReportCount(),
      submitSuccessRate,
      reportDeliveryRate,
      submitLatency: this.submitLatency.stats(),
      reportLatency: this.reportLatency.stats(),
      errorCodes: Object.fromEntries(this.errorCodes),
      channelMetrics,
      sla: this.evaluateSla(),
      failedSamplesCount: this.failedSamples.length,
    };
  }
}
