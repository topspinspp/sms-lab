import crypto from 'node:crypto';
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
import { prepareSmsSegments } from '../protocols/codec-helper.js';
import {
  normalizeDestPhone,
  type DeliveryReportEvent,
  type ISmsClient,
} from '../protocols/common.js';
import { createSmsClient } from '../protocols/inspector.js';
import { MetricsCollector } from './metrics.js';
import type { PacketCaptureBuffer } from './packet-capture.js';
import { DynamicRateLimiter } from './rate-limiter.js';
import { sendRunWebhookNotification } from './webhook.js';

export interface LoadRunnerDeps {
  db: SmsLabDatabase;
  mockManager: MockManager;
  packetCapture: PacketCaptureBuffer;
  onMetricsTick?: (snapshot: MetricsSnapshot) => void;
  onRunStateChange?: (run: TestRunRecord) => void;
}

interface ActiveChannelPool {
  config: ChannelConfig;
  clients: ISmsClient[];
  rrIndex: number;
}

export class LoadRunner {
  private readonly deps: LoadRunnerDeps;
  private activeRun: TestRunRecord | null = null;
  private activeMetrics: MetricsCollector | null = null;
  private activeRateLimiter: DynamicRateLimiter | null = null;
  private starting = false;
  private stopRequested = false;
  private activeLoopPromise: Promise<void> | null = null;

  constructor(deps: LoadRunnerDeps) {
    this.deps = deps;
  }

  isRunning(): boolean {
    return this.activeRun !== null || this.starting;
  }

  getActiveState(): {
    running: boolean;
    run: TestRunRecord | null;
    latestSnapshot: MetricsSnapshot | null;
  } {
    return {
      running: this.activeRun !== null,
      run: this.activeRun,
      latestSnapshot:
        this.activeMetrics && this.activeRateLimiter
          ? this.activeMetrics.snapshot(
              this.activeRateLimiter.getTargetQps(
                this.activeRun
                  ? Date.now() - Date.parse(this.activeRun.startedAt)
                  : 0
              ),
              false
            )
          : null,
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
    return { ok: true, targetQps: qps };
  }

  async stopRun(): Promise<void> {
    if (!this.activeRun && !this.starting) return;
    this.stopRequested = true;
    if (this.activeLoopPromise) {
      await this.activeLoopPromise;
    }
  }

  async startRun(config: LoadTestConfig): Promise<TestRunRecord> {
    if (this.activeRun || this.starting) {
      throw new Error('已有压测任务正在运行，请先停止后再启动新任务');
    }
    this.starting = true;
    this.stopRequested = false;
    try {

    const allChannels = this.deps.db.listChannels();
    const selectedChannels = config.channelIds
      .map((id) => allChannels.find((c) => c.id === id))
      .filter((c): c is ChannelConfig => Boolean(c));

    if (selectedChannels.length === 0) {
      throw new Error('请至少选择一个有效的协议通道');
    }

    const allTemplates = this.deps.db.listTemplates();
    const scenarios = (config.scenarios ?? [])
      .map((s) => ({
        weight: Math.max(1, s.weight || 1),
        content:
          s.customContent ||
          allTemplates.find((t: SmsTemplate) => t.id === s.templateId)?.content ||
          '',
      }))
      .filter((s) => s.content.length > 0);

    if (scenarios.length === 0) {
      const fallback = allTemplates[0];
      if (!fallback) throw new Error('没有可用的短信场景模板');
      scenarios.push({ weight: 1, content: fallback.content });
    }

    const totalWeight = scenarios.reduce((acc, s) => acc + s.weight, 0);
    const pickContent = (): string => {
      let r = Math.random() * totalWeight;
      for (const s of scenarios) {
        r -= s.weight;
        if (r <= 0) return s.content;
      }
      return scenarios[0].content;
    };

    const runId = `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const runRecord: TestRunRecord = {
      id: runId,
      name: config.name || `压测任务 ${new Date().toLocaleTimeString('zh-CN')}`,
      status: 'running',
      config,
      startedAt,
    };

    const metrics = new MetricsCollector(runId, selectedChannels, config.sla);
    const rateLimiter = new DynamicRateLimiter(config);

    // Connect all channel client pools
    const pools: ActiveChannelPool[] = [];
    const connsPerChannel = Math.max(1, Math.min(32, config.connectionsPerChannel || 1));

    try {
      for (const ch of selectedChannels) {
        const effectiveCfg: ChannelConfig = {
          ...ch,
          windowSize: config.windowSize || ch.windowSize || 32,
        };
        const clients: ISmsClient[] = [];
        pools.push({ config: effectiveCfg, clients, rrIndex: 0 });
        for (let i = 0; i < connsPerChannel; i++) {
          const client = createSmsClient(effectiveCfg);
          client.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
          client.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);
          client.onReport = (rpt) => {
            metrics.recordReport(
              rpt.protocol,
              ch.id,
              rpt.msgId,
              rpt.isDelivered,
              rpt.stat,
              rpt.destPhone
            );
          };
          clients.push(client);
          await client.connect();
        }
      }
    } catch (err) {
      for (const p of pools) {
        for (const c of p.clients) {
          await c.disconnect().catch(() => {});
        }
      }
      throw err;
    }

    if (this.stopRequested) {
      for (const p of pools) {
        for (const c of p.clients) {
          await c.disconnect().catch(() => {});
        }
      }
      throw new Error('压测任务在启动期间被中止');
    }

    this.deps.db.insertTestRun(runRecord);
    this.activeRun = runRecord;
    this.activeMetrics = metrics;
    this.activeRateLimiter = rateLimiter;
    this.stopRequested = false;
    this.deps.onRunStateChange?.(runRecord);

    this.activeLoopPromise = this.executeRunLoop({
      runRecord,
      config,
      pools,
      metrics,
      rateLimiter,
      pickContent,
    });

    return runRecord;
    } finally {
      this.starting = false;
    }
  }

  private async executeRunLoop(ctx: {
    runRecord: TestRunRecord;
    config: LoadTestConfig;
    pools: ActiveChannelPool[];
    metrics: MetricsCollector;
    rateLimiter: DynamicRateLimiter;
    pickContent: () => string;
  }): Promise<void> {
    const { runRecord, config, pools, metrics, rateLimiter, pickContent } = ctx;
    const refNumGen = new RefNumGenerator();
    const startMs = performance.now();
    const maxDurationMs =
      config.loadMode === 'fixed_count'
        ? Math.max(60_000, (config.durationSec || 300) * 1000)
        : Math.max(1000, (config.durationSec || 30) * 1000);
    const targetTotalMsgs =
      config.loadMode === 'fixed_count'
        ? Math.max(1, config.totalMessages || 1000)
        : Number.POSITIVE_INFINITY;

    let seqCounter = 0;
    let poolRr = 0;
    let inFlightDispatchPromises = new Set<Promise<void>>();

    const nextPhone = (seq: number): string => {
      const prefix = (config.phonePrefix || '1380013').replace(/\D/g, '').slice(0, 7) || '1380013';
      if (config.phoneMode === 'pool' && config.phonePool?.length > 0) {
        return config.phonePool[seq % config.phonePool.length];
      }
      if (config.phoneMode === 'random') {
        const suffix = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
        return `${prefix}${suffix}`;
      }
      const suffix = String(seq % 10000).padStart(4, '0');
      return `${prefix}${suffix}`;
    };

    const expandTemplate = (tpl: string, seq: number, phone: string): string => {
      const rand6 = String(Math.floor(100000 + Math.random() * 900000));
      const timeStr = new Date().toISOString().slice(11, 19);
      return tpl
        .replace(/\{seq\}/g, String(seq))
        .replace(/\{rand6\}/g, rand6)
        .replace(/\{time\}/g, timeStr)
        .replace(/\{phone\}/g, phone);
    };

    const snapshotTimer = setInterval(() => {
      for (const p of pools) {
        const activeConns = p.clients.filter((c) => c.isConnected()).length;
        const totalInFlight = p.clients.reduce((s, c) => s + c.getInFlight(), 0);
        const totalCap = p.clients.reduce((s, c) => s + c.getWindowSize(), 0);
        metrics.updateChannelPoolState(p.config.id, activeConns, totalInFlight, totalCap);
      }
      const elapsed = performance.now() - startMs;
      const snap = metrics.snapshot(rateLimiter.getTargetQps(elapsed), true);
      if (snap.sla?.breached && config.sla?.autoStopOnBreach && !this.stopRequested) {
        metrics.markCircuitBroken();
        snap.sla.circuitBroken = true;
        this.stopRequested = true;
      }
      this.deps.db.appendRunSnapshot(runRecord.id, snap);
      this.deps.onMetricsTick?.(snap);
    }, 1000);

    try {
      while (!this.stopRequested) {
        const elapsed = performance.now() - startMs;
        if (elapsed >= maxDurationMs || seqCounter >= targetTotalMsgs) {
          break;
        }

        // Prevent runaway promise queue buildup if all windows are full
        const totalCap = pools.reduce(
          (acc, p) => acc + p.clients.reduce((s, c) => s + c.getWindowSize(), 0),
          0
        );
        if (inFlightDispatchPromises.size >= totalCap * 3) {
          await new Promise((r) => setTimeout(r, 8));
          continue;
        }

        const remainingMsgs = targetTotalMsgs - seqCounter;
        const batchMax = Math.min(64, remainingMsgs);
        const granted = rateLimiter.tryAcquire(elapsed, batchMax);

        if (granted <= 0) {
          await new Promise((r) => setTimeout(r, 8));
          continue;
        }

        let phoneCursor = 0;
        for (let i = 0; i < granted; i++) {
          if (this.stopRequested || seqCounter >= targetTotalMsgs) break;
          seqCounter++;

          const pool = pools[poolRr % pools.length];
          poolRr++;
          const connectedClients = pool.clients.filter((c) => c.isConnected());
          const client =
            connectedClients.length > 0
              ? connectedClients[pool.rrIndex++ % connectedClients.length]
              : pool.clients[0];

          const batchSize = Math.max(1, Math.min(100, config.batchPhonesPerSubmit ?? 1));
          const phones: string[] = [];
          for (let b = 0; b < batchSize; b++) {
            phoneCursor++;
            phones.push(nextPhone(seqCounter * batchSize + b));
          }
          const primaryPhone = phones[0];
          const rawText = expandTemplate(pickContent(), seqCounter, primaryPhone);
          const refNum = refNumGen.next(primaryPhone, config.udhMode);
          let split: ReturnType<typeof prepareSmsSegments>;
          try {
            split = prepareSmsSegments(rawText, {
              encodingMode: config.encodingMode,
              udhMode: config.udhMode,
              normalizeCrlf: config.normalizeCrlf,
              refNum,
            });
          } catch (err) {
            metrics.recordLogicalSent(pool.config.id);
            metrics.recordPduDispatched(pool.config.id);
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

          let stopBatchForPduBudget = false;
          if (config.rateLimitUnit === 'pdu' && split.chunks.length > 1) {
            const hasMore = rateLimiter.consumeExtra(split.chunks.length - 1, elapsed);
            if (!hasMore) {
              stopBatchForPduBudget = true;
            }
          }

          metrics.recordLogicalSent(pool.config.id);

          const task = (async () => {
            const pkTotal = split.chunks.length;
            const tpUdhi = pkTotal > 1 ? 1 : 0;
            for (const chunk of split.chunks) {
              metrics.recordPduDispatched(pool.config.id);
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
                });
                if (ack.result === 0) {
                  metrics.recordSubmitSuccess(
                    pool.config.id,
                    pool.config.protocol,
                    ack.msgId,
                    ack.latencyMs,
                    config.enableReportTracking,
                    phones.length
                  );
                } else {
                  metrics.recordSubmitFailure(
                    pool.config.id,
                    pool.config.protocol,
                    ack.result,
                    false,
                    {
                      phone: phones.join(','),
                      segmentIndex: chunk.index,
                      message: ack.resultMessage,
                      latencyMs: ack.latencyMs,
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
                    phone: phones.join(','),
                    segmentIndex: chunk.index,
                    message: msg,
                  }
                );
              }
            }
          })();

          inFlightDispatchPromises.add(task);
          task.finally(() => inFlightDispatchPromises.delete(task));
          if (stopBatchForPduBudget) break;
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

      const finalStatus = this.stopRequested ? 'stopped' : 'completed';
      metrics.setStatus(finalStatus);
      for (const p of pools) {
        const activeConns = p.clients.filter((c) => c.isConnected()).length;
        metrics.updateChannelPoolState(p.config.id, activeConns, 0, p.config.windowSize);
      }
      const finalSnap = metrics.snapshot(
        rateLimiter.getTargetQps(performance.now() - startMs),
        true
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
      metrics.setStatus('failed');
      const finalSnap = metrics.snapshot(0, true);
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
      for (const p of pools) {
        for (const c of p.clients) {
          await c.disconnect().catch(() => {});
        }
      }
      this.activeRun = null;
      this.activeMetrics = null;
      this.activeRateLimiter = null;
      this.activeLoopPromise = null;
      this.deps.onRunStateChange?.(runRecord);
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
    try {
      await client.connect();
      const pkTotal = split.chunks.length;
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
    }
  ): Promise<{ pushedSegments: number }> {
    if (this.deps.mockManager.hasActiveSession(protocol)) {
      const pushedSegments = await this.deps.mockManager.pushMockMo(protocol, payload);
      return { pushedSegments };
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
      const pushedSegments = await this.deps.mockManager.pushMockMo(protocol, payload);
      await new Promise((r) => setTimeout(r, 150));
      return { pushedSegments };
    } finally {
      await client.disconnect().catch(() => {});
    }
  }
}
