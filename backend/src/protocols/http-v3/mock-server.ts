import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import {
  LongSmsReassembler,
  type EncodingMode,
  type HttpV3SignFormat,
  type MockGatewayConfig,
  type MockInboxItem,
  type StubAccountRuntimeStats,
  type StubSessionInfo,
  type UdhMode,
} from '@sms-lab/shared';
import { DelayWheel } from '../../mock/delay-wheel.js';
import { ReportRespLatencyTracker } from '../../mock/report-resp-tracker.js';
import { normalizeRemoteIp, type StubEngine } from '../../mock/stub-engine.js';
import { buildMockInboxItem } from '../codec-helper.js';
import {
  buildHttpV3AuthHeaders,
  encodeHttpV3Packet,
  formatHttpV3DateTime,
  HTTP_V3_CMD,
  HTTP_V3_ERROR_CODES,
  HTTP_V3_PATHS,
  isValidHttpV3Phone,
  numericToHttpV3Error,
  parseHttpV3Timestamp,
  validateHttpV3Timer,
  verifyHttpV3Sign,
  type HttpV3ErrorCode,
} from './codec.js';

interface HttpV3VirtualSession extends StubSessionInfo {
  reportCallbackUrl?: string;
  moCallbackUrl?: string;
  appSecret: string;
  signFormat: HttpV3SignFormat;
  lastActiveMs: number;
  blackhole: boolean;
}

interface AccountCounter {
  received: number;
  accepted: number;
  failed: number;
  throttled: number;
  reportsSent: number;
  prevReceived: number;
  inboundTps: number;
  dailyUsed: number;
  errorCodeCounts: Record<string, number>;
}

export interface HttpV3TemplateRecord {
  templateCode: string;
  templateName: string;
  templateType: string;
  templateContent: string;
  createTime: string;
}

const DEFAULT_V3_TEMPLATES: HttpV3TemplateRecord[] = [
  {
    templateCode: 'SMS_test',
    templateName: '测试模板',
    templateType: 'MARKETING',
    templateContent: '测试模板{{custmized}}，拒收请回复R',
    createTime: '2025-10-10 20:13:15',
  },
  {
    templateCode: 'SMS_123',
    templateName: '客户通知模板',
    templateType: 'NOTICE',
    templateContent: '尊敬的{{name}}，您的年龄登记为{{age}}，感谢支持！',
    createTime: '2025-10-10 20:15:00',
  },
  {
    templateCode: 'SMS_OTP',
    templateName: '验证码模板',
    templateType: 'VERIFY',
    templateContent: '【SMS-Lab】您的验证码为{{code}}，5分钟内有效，请勿泄露。',
    createTime: '2025-10-10 20:16:00',
  },
];

export interface HttpV3MockServerOptions {
  initialConfig: MockGatewayConfig;
  stubEngine: StubEngine;
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (direction: 'inbound' | 'outbound', frame: Buffer) => void;
}

function renderTemplateContent(templateContent: string, paramRaw: string): string {
  if (!paramRaw) return templateContent;
  try {
    const obj = JSON.parse(paramRaw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return templateContent;
    let out = templateContent;
    for (const [k, v] of Object.entries(obj)) {
      const val = String(v ?? '');
      out = out.split(`{{${k}}}`).join(val).split(`\${${k}}`).join(val);
    }
    return out;
  } catch {
    return templateContent;
  }
}

function calcSmsBillingUnits(content: string): number {
  const len = content.length;
  if (len === 0) return 1;
  for (let i = 0; i < len; i++) {
    if (content.charCodeAt(i) > 127) {
      return len <= 70 ? 1 : Math.ceil(len / 67);
    }
  }
  return len <= 140 ? 1 : Math.ceil(len / 134);
}

interface PendingReportBatch {
  url: string;
  appKey: string;
  appSecret: string;
  signFormat: HttpV3SignFormat;
  items: Array<Record<string, unknown>>;
}

const REPORT_BATCH_MAX_ITEMS = 500;
const REPORT_BATCH_HIGH_LOAD_MS = 8;
const PACKET_CAPTURE_MAX_PER_SEC = 200;
const INBOX_RECORD_MAX_PER_SEC = 300;

export class HttpV3MockServer {
  private readonly stubEngine: StubEngine;
  private config: MockGatewayConfig;
  private server: http.Server | null = null;
  private httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 128,
    maxFreeSockets: 128,
    scheduling: 'lifo',
  });
  private httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 128,
    maxFreeSockets: 128,
    scheduling: 'lifo',
  });
  private readonly parsedUrlCache = new Map<string, URL>();
  private readonly socketPeerCache = new WeakMap<net.Socket, { ip: string; port: number }>();
  private readonly pendingReportBatches = new Map<string, PendingReportBatch>();
  private reportBatchMicrotaskScheduled = false;
  private reportBatchTimer: NodeJS.Timeout | null = null;
  private callbackInFlight = 0;
  private reportEnqSecWindow = 0;
  private reportEnqSecCount = 0;
  private cbSuccessCount = 0;
  private cbNonSuccessCount = 0;
  private cbRetryCount = 0;
  private packetSecWindow = 0;
  private packetSecCount = 0;
  private inboxSecWindow = 0;
  private inboxSecCount = 0;
  private readonly sessions = new Map<string, HttpV3VirtualSession>();
  private readonly activeSockets = new Set<net.Socket>();
  private readonly socketToSessionKey = new Map<net.Socket, string>();
  private inFlightRequests = 0;
  private readonly templates = new Map<string, HttpV3TemplateRecord>();
  private readonly onInboxItem: (item: MockInboxItem) => void;
  private readonly onPacket?: (direction: 'inbound' | 'outbound', frame: Buffer) => void;
  private readonly reassembler = new LongSmsReassembler();
  private readonly wheel = new DelayWheel();
  private readonly reportRespTracker = new ReportRespLatencyTracker();
  private readonly errorCounts = new Map<string, number>();
  private readonly accountCounters = new Map<string, AccountCounter>();
  private tpsWindowSec = 0;
  private tpsWindowCount = 0;
  private prevReceived = 0;
  private prevReports = 0;
  private tpsTimer: NodeJS.Timeout | null = null;
  private idSeq = 1n;

  constructor(options: HttpV3MockServerOptions) {
    this.stubEngine = options.stubEngine;
    this.config = {
      ...options.initialConfig,
      id: options.initialConfig.id ?? 'mock-http-v3',
      authMode: options.initialConfig.authMode ?? 'permissive',
      defaultSecret: options.initialConfig.defaultSecret ?? 'mock-secret',
      performanceMode: options.initialConfig.performanceMode ?? false,
      httpV3SignFormat: options.initialConfig.httpV3SignFormat ?? 'hex',
      httpV3StrictTimestamp: options.initialConfig.httpV3StrictTimestamp ?? true,
      totalThrottled: options.initialConfig.totalThrottled ?? 0,
      totalDropped: options.initialConfig.totalDropped ?? 0,
      totalBackpressureDropped: options.initialConfig.totalBackpressureDropped ?? 0,
      inboundSubmitTps: 0,
      outboundReportTps: 0,
    };
    this.onInboxItem = options.onInboxItem;
    this.onPacket = options.onPacket;
    for (const tpl of DEFAULT_V3_TEMPLATES) {
      this.templates.set(tpl.templateCode, { ...tpl });
    }
  }

  private nextNumericId(): string {
    const seq = this.idSeq++;
    if (this.idSeq > 99999n) this.idSeq = 1n;
    return `${Date.now()}${seq.toString().padStart(5, '0')}`;
  }

  private getOrCreateAccCounter(account: string): AccountCounter {
    const key = account || 'anonymous';
    let c = this.accountCounters.get(key);
    if (!c) {
      c = {
        received: 0,
        accepted: 0,
        failed: 0,
        throttled: 0,
        reportsSent: 0,
        prevReceived: 0,
        inboundTps: 0,
        dailyUsed: 0,
        errorCodeCounts: {},
      };
      this.accountCounters.set(key, c);
    }
    return c;
  }

  private countAgentDict(dict: Record<string, unknown[] | undefined> | undefined): number {
    if (!dict) return 0;
    let total = 0;
    for (const arr of Object.values(dict)) {
      if (Array.isArray(arr)) total += arr.length;
    }
    return total;
  }

  private getCallbackSocketStats(): { active: number; free: number } {
    const httpSocks = this.countAgentDict(
      this.httpAgent.sockets as unknown as Record<string, unknown[] | undefined>
    );
    const httpsSocks = this.countAgentDict(
      this.httpsAgent.sockets as unknown as Record<string, unknown[] | undefined>
    );
    const httpFree = this.countAgentDict(
      this.httpAgent.freeSockets as unknown as Record<string, unknown[] | undefined>
    );
    const httpsFree = this.countAgentDict(
      this.httpsAgent.freeSockets as unknown as Record<string, unknown[] | undefined>
    );
    return { active: httpSocks + httpsSocks, free: httpFree + httpsFree };
  }

  private disconnectSocket(sock: net.Socket, mode: 'graceful' | 'rst' = 'graceful'): void {
    this.activeSockets.delete(sock);
    this.socketToSessionKey.delete(sock);
    try {
      if (mode === 'rst' && typeof sock.resetAndDestroy === 'function') {
        sock.resetAndDestroy();
      } else if (mode === 'rst') {
        sock.destroy();
      } else {
        sock.end();
        sock.destroy();
      }
    } catch {
      // ignore
    }
  }

  getConfig(): MockGatewayConfig {
    const nowMs = Date.now();
    const accountStats: Record<string, StubAccountRuntimeStats> = {};
    const liveByKey = new Map<string, number>();
    const liveByAcc = new Map<string, number>();
    for (const sKey of this.socketToSessionKey.values()) {
      liveByKey.set(sKey, (liveByKey.get(sKey) ?? 0) + 1);
      const sess = this.sessions.get(sKey);
      const acc = sess?.account || sKey.split('@')[0] || 'anonymous';
      liveByAcc.set(acc, (liveByAcc.get(acc) ?? 0) + 1);
    }
    for (const [key, sess] of this.sessions) {
      if ((liveByKey.get(key) ?? 0) === 0 && nowMs - sess.lastActiveMs > 60_000) {
        this.sessions.delete(key);
      }
    }
    for (const [acc, c] of this.accountCounters) {
      accountStats[acc] = {
        account: acc,
        received: c.received,
        accepted: c.accepted,
        failed: c.failed,
        throttled: c.throttled,
        reportsSent: c.reportsSent,
        activeSessions: liveByAcc.get(acc) ?? 0,
        inboundTps: c.inboundTps,
        dailyUsed: c.dailyUsed,
        errorCodeCounts: { ...c.errorCodeCounts },
      };
    }
    for (const [acc, cnt] of liveByAcc) {
      if (!accountStats[acc]) {
        accountStats[acc] = {
          account: acc,
          received: 0,
          accepted: 0,
          failed: 0,
          throttled: 0,
          reportsSent: 0,
          activeSessions: cnt,
          inboundTps: 0,
          dailyUsed: 0,
          errorCodeCounts: {},
        };
      }
    }
    const cbTotal = this.cbSuccessCount + this.cbNonSuccessCount;
    const cbSockets = this.getCallbackSocketStats();
    const liveTcpCount = this.activeSockets.size;
    return {
      ...this.config,
      activeSessions: liveTcpCount,
      activeTcpConnections: liveTcpCount,
      inFlightRequests: this.inFlightRequests,
      callbackActiveSockets: cbSockets.active,
      callbackFreeSockets: cbSockets.free,
      reportRespLatency: this.reportRespTracker.getLatestSecond(),
      reportRespLatencyOverall: this.reportRespTracker.getOverall(),
      reportRespPending: this.reportRespTracker.getPendingCount(),
      httpV3CallbackStats: {
        successCount: this.cbSuccessCount,
        nonSuccessCount: this.cbNonSuccessCount,
        retryCount: this.cbRetryCount,
        successRatePct: cbTotal > 0 ? Number(((this.cbSuccessCount / cbTotal) * 100).toFixed(2)) : 100,
      },
      errorCodeCounts: Object.fromEntries(this.errorCounts),
      accountStats,
      sessions: Array.from(this.sessions.entries()).map(
        ([
          sKey,
          {
            reportCallbackUrl: _rcb,
            moCallbackUrl: _mcb,
            appSecret: _sec,
            signFormat: _sf,
            lastActiveMs,
            ...rest
          },
        ]) => ({
          ...rest,
          tcpConnections: liveByKey.get(sKey) ?? 0,
          lastActiveAt: new Date(lastActiveMs).toISOString(),
        })
      ),
    };
  }

  updateConfig(patch: Partial<MockGatewayConfig>): MockGatewayConfig {
    this.config = { ...this.config, ...patch };
    return this.getConfig();
  }

  resetStats(): void {
    this.config.totalReceived = 0;
    this.config.totalFailed = 0;
    this.config.totalReportsSent = 0;
    this.config.totalThrottled = 0;
    this.config.totalDropped = 0;
    this.config.totalBackpressureDropped = 0;
    this.config.inboundSubmitTps = 0;
    this.config.outboundReportTps = 0;
    this.reportRespTracker.reset();
    this.cbSuccessCount = 0;
    this.cbNonSuccessCount = 0;
    this.cbRetryCount = 0;
    this.prevReceived = 0;
    this.prevReports = 0;
    this.errorCounts.clear();
    this.accountCounters.clear();
    for (const s of this.sessions.values()) {
      s.receivedCount = 0;
      s.failedCount = 0;
      s.throttledCount = 0;
      s.reportsSentCount = 0;
    }
  }

  kickSession(sessionId: string, mode: 'graceful' | 'rst' = 'graceful'): boolean {
    for (const [key, sess] of this.sessions) {
      if (sess.sessionId === sessionId) {
        this.sessions.delete(key);
        for (const [sock, sKey] of Array.from(this.socketToSessionKey.entries())) {
          if (sKey === key) this.disconnectSocket(sock, mode);
        }
        return true;
      }
    }
    return false;
  }

  kickAccount(account: string, mode: 'graceful' | 'rst' = 'graceful'): number {
    let count = 0;
    const matchedKeys = new Set<string>();
    for (const [key, sess] of Array.from(this.sessions.entries())) {
      if (sess.account === account) {
        this.sessions.delete(key);
        matchedKeys.add(key);
        count++;
      }
    }
    if (matchedKeys.size > 0) {
      for (const [sock, sKey] of Array.from(this.socketToSessionKey.entries())) {
        if (matchedKeys.has(sKey)) this.disconnectSocket(sock, mode);
      }
    }
    return count;
  }

  setSessionBlackhole(sessionId: string, enabled: boolean): boolean {
    for (const sess of this.sessions.values()) {
      if (sess.sessionId === sessionId) {
        sess.blackhole = enabled;
        return true;
      }
    }
    return false;
  }

  private recordErrorCode(code: number | string, account?: string): void {
    const k = String(code);
    this.errorCounts.set(k, (this.errorCounts.get(k) ?? 0) + 1);
    if (account) {
      const c = this.getOrCreateAccCounter(account);
      c.errorCodeCounts[k] = (c.errorCodeCounts[k] ?? 0) + 1;
    }
  }

  private checkInstanceThrottle(): boolean {
    if (!this.config.maxTps || this.config.maxTps <= 0) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec !== this.tpsWindowSec) {
      this.tpsWindowSec = nowSec;
      this.tpsWindowCount = 0;
    }
    this.tpsWindowCount++;
    return this.tpsWindowCount > this.config.maxTps;
  }

  private emitPacketSafe(direction: 'inbound' | 'outbound', buildFrame: () => Buffer): void {
    if (this.config.performanceMode || !this.onPacket) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec !== this.packetSecWindow) {
      this.packetSecWindow = nowSec;
      this.packetSecCount = 0;
    }
    if (this.packetSecCount >= PACKET_CAPTURE_MAX_PER_SEC) return;
    this.packetSecCount++;
    this.onPacket(direction, buildFrame());
  }

  private writeJsonResponse(res: http.ServerResponse, statusCode: number, body: unknown): void {
    if (res.writableEnded) return;
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=UTF-8',
      'Content-Length': buf.length,
    });
    res.end(buf);
  }

  private getParsedUrl(urlStr: string): URL | null {
    let parsed = this.parsedUrlCache.get(urlStr);
    if (parsed) return parsed;
    try {
      parsed = new URL(urlStr);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (this.parsedUrlCache.size > 256) {
        this.parsedUrlCache.clear();
      }
      this.parsedUrlCache.set(urlStr, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  private enqueueReportBatch(
    url: string,
    appKey: string,
    appSecret: string,
    signFormat: HttpV3SignFormat,
    items: Array<Record<string, unknown>>
  ): void {
    const key = `${url}\0${appKey}\0${signFormat}`;
    let batch = this.pendingReportBatches.get(key);
    if (!batch) {
      batch = { url, appKey, appSecret, signFormat, items: [] };
      this.pendingReportBatches.set(key, batch);
    } else {
      batch.appSecret = appSecret;
    }
    for (let i = 0; i < items.length; i++) {
      batch.items.push(items[i]);
    }
    while (batch.items.length >= REPORT_BATCH_MAX_ITEMS) {
      const chunk = batch.items.splice(0, REPORT_BATCH_MAX_ITEMS);
      this.postV3Callback(batch.url, chunk, {
        appKey: batch.appKey,
        appSecret: batch.appSecret,
        signFormat: batch.signFormat,
        kind: 'report',
        trackLatency: true,
      });
    }
    if (batch.items.length === 0) {
      this.pendingReportBatches.delete(key);
      return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec !== this.reportEnqSecWindow) {
      this.reportEnqSecWindow = nowSec;
      this.reportEnqSecCount = 0;
    }
    this.reportEnqSecCount += items.length;
    // 低频/单发 (<=10条/秒且无在途回调) 用 queueMicrotask 零额外延迟直出；高频自动切 8ms/200条微批聚合
    if (this.reportEnqSecCount <= 10 && this.callbackInFlight === 0) {
      if (!this.reportBatchMicrotaskScheduled) {
        this.reportBatchMicrotaskScheduled = true;
        queueMicrotask(() => {
          this.reportBatchMicrotaskScheduled = false;
          this.flushReportBatches();
        });
      }
    } else if (!this.reportBatchTimer) {
      this.reportBatchTimer = setTimeout(() => {
        this.reportBatchTimer = null;
        this.flushReportBatches();
      }, REPORT_BATCH_HIGH_LOAD_MS);
      this.reportBatchTimer.unref?.();
    }
  }

  private flushReportBatches(): void {
    if (!this.config.running) {
      this.pendingReportBatches.clear();
      return;
    }
    for (const [key, batch] of this.pendingReportBatches) {
      this.pendingReportBatches.delete(key);
      if (batch.items.length === 0) continue;
      for (let i = 0; i < batch.items.length; i += REPORT_BATCH_MAX_ITEMS) {
        const chunk =
          i === 0 && batch.items.length <= REPORT_BATCH_MAX_ITEMS
            ? batch.items
            : batch.items.slice(i, i + REPORT_BATCH_MAX_ITEMS);
        this.postV3Callback(batch.url, chunk, {
          appKey: batch.appKey,
          appSecret: batch.appSecret,
          signFormat: batch.signFormat,
          kind: 'report',
          trackLatency: true,
        });
      }
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handleHttpRequest(req, res));
      srv.keepAliveTimeout = 60_000;
      srv.headersTimeout = 65_000;
      srv.maxRequestsPerSocket = 0;
      srv.on('connection', (sock) => {
        sock.setNoDelay(true);
        this.activeSockets.add(sock);
        this.socketPeerCache.set(sock, {
          ip: normalizeRemoteIp(sock.remoteAddress),
          port: sock.remotePort ?? 0,
        });
        sock.once('close', () => {
          this.activeSockets.delete(sock);
          this.socketToSessionKey.delete(sock);
        });
      });
      const onStartError = (err: Error) => {
        this.config.running = false;
        this.config.lastError = err.message;
        reject(err);
      };
      srv.once('error', onStartError);
      srv.listen({ port: this.config.port, host: this.config.host, backlog: 4096 }, () => {
        srv.off('error', onStartError);
        srv.on('error', (err) => {
          this.config.lastError = err.message;
        });
        this.server = srv;
        this.config.running = true;
        this.config.lastError = undefined;
        this.tpsTimer = setInterval(() => {
          this.config.inboundSubmitTps = Math.max(0, this.config.totalReceived - this.prevReceived);
          this.config.outboundReportTps = Math.max(
            0,
            this.config.totalReportsSent - this.prevReports
          );
          this.prevReceived = this.config.totalReceived;
          this.prevReports = this.config.totalReportsSent;
          this.reportRespTracker.rotateSecond();
          for (const c of this.accountCounters.values()) {
            c.inboundTps = Math.max(0, c.received - c.prevReceived);
            c.prevReceived = c.received;
          }
        }, 1000);
        this.tpsTimer.unref?.();
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.config.running = false;
    if (this.tpsTimer) {
      clearInterval(this.tpsTimer);
      this.tpsTimer = null;
    }
    if (this.reportBatchTimer) {
      clearTimeout(this.reportBatchTimer);
      this.reportBatchTimer = null;
    }
    this.pendingReportBatches.clear();
    this.config.inboundSubmitTps = 0;
    this.config.outboundReportTps = 0;
    this.wheel.clear();
    this.reportRespTracker.reset();
    this.sessions.clear();
    this.activeSockets.clear();
    this.socketToSessionKey.clear();
    this.inFlightRequests = 0;
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: 128,
      maxFreeSockets: 128,
      scheduling: 'lifo',
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: 128,
      maxFreeSockets: 128,
      scheduling: 'lifo',
    });
    if (this.server) {
      const srv = this.server;
      this.server = null;
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  /**
   * 异步推送状态报告或上行短信（JSONArray + 1.3 鉴权头），校验响应为 "SUCCESS"，否则按文档最多推送三次
   */
  private postV3Callback(
    urlStr: string,
    items: Array<Record<string, unknown>>,
    opts: {
      appKey: string;
      appSecret: string;
      signFormat: HttpV3SignFormat;
      kind: 'report' | 'mo';
      trackLatency: boolean;
      attempt?: number;
    }
  ): void {
    const attempt = opts.attempt ?? 1;
    const maxAttempts = this.config.performanceMode ? 1 : 3;
    const url = this.getParsedUrl(urlStr);
    if (!url) return;
    try {
      const bodyBuf = Buffer.from(JSON.stringify(items), 'utf8');
      const authHeaders = buildHttpV3AuthHeaders(opts.appKey, opts.appSecret, opts.signFormat);
      const isHttps = url.protocol === 'https:';
      const mod = isHttps ? https : http;
      const startMs = opts.trackLatency ? performance.now() : 0;

      if (attempt === 1) {
        this.emitPacketSafe('outbound', () =>
          encodeHttpV3Packet({
            cmd: opts.kind === 'mo' ? HTTP_V3_CMD.MO_CALLBACK_REQ : HTTP_V3_CMD.REPORT_CALLBACK_REQ,
            commandName:
              opts.kind === 'mo' ? 'HTTP_V3_MO_CALLBACK' : 'HTTP_V3_REPORT_CALLBACK',
            seq: 0,
            method: 'POST',
            path: url.pathname + url.search,
            headers: authHeaders,
            body: items,
          })
        );
      }

      const scheduleRetry = () => {
        if (attempt < maxAttempts && this.config.running) {
          this.cbRetryCount++;
          this.wheel.schedule(
            () => this.postV3Callback(urlStr, items, { ...opts, attempt: attempt + 1 }),
            200 * attempt
          );
        }
      };

      this.callbackInFlight++;
      let settled = false;
      const releaseInFlight = () => {
        if (!settled) {
          settled = true;
          this.callbackInFlight = Math.max(0, this.callbackInFlight - 1);
        }
      };

      const req = mod.request(
        {
          hostname: url.hostname,
          port: Number(url.port) || (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method: 'POST',
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          timeout: 5000,
          headers: {
            ...authHeaders,
            'content-length': bodyBuf.length,
          },
        },
        (res) => {
          let singleChunk: Buffer | null = null;
          let chunks: Buffer[] | null = null;
          res.on('data', (c: Buffer) => {
            if (chunks) {
              chunks.push(c);
            } else if (singleChunk) {
              chunks = [singleChunk, c];
              singleChunk = null;
            } else {
              singleChunk = c;
            }
          });
          res.on('end', () => {
            releaseInFlight();
            if (opts.trackLatency) {
              this.reportRespTracker.recordDirect(Math.max(0, performance.now() - startMs));
            }
            const respText = (
              chunks ? Buffer.concat(chunks).toString('utf8') : singleChunk ? singleChunk.toString('utf8') : ''
            ).trim();
            if (attempt === 1) {
              this.emitPacketSafe('inbound', () =>
                encodeHttpV3Packet({
                  cmd:
                    opts.kind === 'mo'
                      ? HTTP_V3_CMD.MO_CALLBACK_RESP
                      : HTTP_V3_CMD.REPORT_CALLBACK_RESP,
                  commandName:
                    opts.kind === 'mo'
                      ? 'HTTP_V3_MO_CALLBACK_RESP'
                      : 'HTTP_V3_REPORT_CALLBACK_RESP',
                  seq: 0,
                  statusCode: res.statusCode ?? 0,
                  body: respText,
                })
              );
            }
            if ((res.statusCode ?? 500) >= 400 || respText !== 'SUCCESS') {
              this.cbNonSuccessCount++;
              scheduleRetry();
            } else {
              this.cbSuccessCount++;
            }
          });
        }
      );
      req.on('socket', (sock) => {
        sock.setNoDelay(true);
      });
      req.on('timeout', () => {
        req.destroy(new Error('HTTP V3 callback timeout'));
      });
      req.on('error', () => {
        releaseInFlight();
        this.cbNonSuccessCount++;
        scheduleRetry();
      });
      req.end(bodyBuf);
    } catch {
      // ignore invalid callback URL
    }
  }

  private getOrCreateSession(
    account: string,
    remoteIp: string,
    remotePort: number,
    appSecret: string,
    signFormat: HttpV3SignFormat,
    reportCallbackUrl?: string,
    moCallbackUrl?: string
  ): HttpV3VirtualSession {
    const key = `${account || 'anonymous'}@${remoteIp}`;
    let sess = this.sessions.get(key);
    const nowMs = Date.now();
    if (!sess) {
      sess = {
        sessionId: `v3-${crypto.randomBytes(3).toString('hex')}`,
        remoteIp,
        remotePort,
        account: account || 'anonymous',
        authenticated: true,
        connectedAt: new Date(nowMs).toISOString(),
        lastActiveAt: new Date(nowMs).toISOString(),
        lastActiveMs: nowMs,
        receivedCount: 0,
        failedCount: 0,
        throttledCount: 0,
        reportsSentCount: 0,
        blackhole: false,
        appSecret,
        signFormat,
        reportCallbackUrl,
        moCallbackUrl,
      };
      this.sessions.set(key, sess);
    } else {
      sess.lastActiveMs = nowMs;
      sess.appSecret = appSecret;
      sess.signFormat = signFormat;
      if (reportCallbackUrl) sess.reportCallbackUrl = reportCallbackUrl;
      if (moCallbackUrl) sess.moCallbackUrl = moCallbackUrl;
    }
    return sess;
  }

  private sendErrorJson(
    res: http.ServerResponse,
    code: HttpV3ErrorCode,
    customMessage?: string,
    cmd?: number,
    cmdName?: string
  ): void {
    if (res.writableEnded) return;
    const respBody = {
      success: false,
      code,
      message: customMessage ?? HTTP_V3_ERROR_CODES[code].message,
      result: null,
    };
    if (cmd && cmdName) {
      this.emitPacketSafe('outbound', () =>
        encodeHttpV3Packet({
          cmd,
          commandName: cmdName,
          seq: 0,
          statusCode: 200,
          body: respBody,
        })
      );
    }
    this.writeJsonResponse(res, 200, respBody);
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.inFlightRequests++;
    let decDone = false;
    const decInFlight = () => {
      if (decDone) return;
      decDone = true;
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
    };
    res.once('finish', decInFlight);
    res.once('close', decInFlight);

    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const urlPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    let peer = this.socketPeerCache.get(req.socket);
    if (!peer) {
      peer = {
        ip: normalizeRemoteIp(req.socket.remoteAddress),
        port: req.socket.remotePort ?? 0,
      };
      this.socketPeerCache.set(req.socket, peer);
    }
    const remoteIp = peer.ip;
    const remotePort = peer.port;

    if (req.method === 'GET' && urlPath === '/health') {
      this.writeJsonResponse(res, 200, {
        ok: true,
        protocol: 'http_v3',
        id: this.config.id,
        endpoints: Object.values(HTTP_V3_PATHS),
      });
      return;
    }

    if (req.method !== 'POST') {
      this.writeJsonResponse(res, 405, {
        success: false,
        code: 'OTHER_ERROR',
        message: '仅支持 POST 方法提交 JSON 数据',
        result: null,
      });
      return;
    }

    let singleChunk: Buffer | null = null;
    let chunks: Buffer[] | null = null;
    req.on('data', (c: Buffer) => {
      if (chunks) {
        chunks.push(c);
      } else if (singleChunk) {
        chunks = [singleChunk, c];
        singleChunk = null;
      } else {
        singleChunk = c;
      }
    });
    req.on('end', () => {
      const appKey = String(req.headers.appkey ?? '').trim();
      const timestamp = String(req.headers.timestamp ?? '').trim();
      const providedSign = String(req.headers.sign ?? '').trim();

      if (!appKey) {
        this.recordErrorCode('APP_KEY_ERROR');
        this.sendErrorJson(res, 'APP_KEY_ERROR');
        return;
      }

      const tsMs = parseHttpV3Timestamp(timestamp);
      const strictTs = this.config.httpV3StrictTimestamp !== false;
      if (tsMs === null || (strictTs && Math.abs(Date.now() - tsMs) > 30_000)) {
        this.recordErrorCode('TIMESTAMP_ERROR', appKey);
        this.sendErrorJson(res, 'TIMESTAMP_ERROR', '时间戳格式错误或已超过30秒有效期');
        return;
      }

      let matchedFormat: HttpV3SignFormat = this.config.httpV3SignFormat ?? 'hex';
      let matchedSecret = this.config.defaultSecret ?? 'mock-secret';

      const authRes = this.stubEngine.authenticate({
        instanceId: this.config.id ?? 'mock-http-v3',
        protocol: 'http_v3',
        authMode: this.config.authMode ?? 'permissive',
        defaultSecret: this.config.defaultSecret ?? 'mock-secret',
        account: appKey,
        remoteIp,
        activeAccountConnections: 0,
        verifyCredentials: (secret) => {
          const v = verifyHttpV3Sign(appKey, timestamp, providedSign, secret);
          if (v.valid) {
            matchedSecret = secret;
            if (v.matchedFormat) matchedFormat = v.matchedFormat;
            return true;
          }
          return false;
        },
      });

      if (!authRes.ok) {
        let errCode: HttpV3ErrorCode = 'SIGN_ERROR';
        if (authRes.reason?.includes('IP')) errCode = 'IP_ERROR';
        else if (authRes.reason?.includes('账号') || authRes.reason?.includes('SP')) errCode = 'APP_KEY_ERROR';
        this.recordErrorCode(errCode, appKey);
        this.sendErrorJson(res, errCode, authRes.reason ?? HTTP_V3_ERROR_CODES[errCode].message);
        return;
      }

      const hdrReportUrl =
        typeof req.headers['x-callback-report-url'] === 'string'
          ? req.headers['x-callback-report-url'].trim()
          : undefined;
      const hdrMoUrl =
        typeof req.headers['x-callback-mo-url'] === 'string'
          ? req.headers['x-callback-mo-url'].trim()
          : undefined;

      const session = this.getOrCreateSession(
        appKey,
        remoteIp,
        remotePort,
        matchedSecret,
        matchedFormat,
        hdrReportUrl,
        hdrMoUrl
      );
      this.socketToSessionKey.set(req.socket, `${session.account || 'anonymous'}@${session.remoteIp}`);

      if (this.config.blackholeMode || session.blackhole) {
        this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
        return; // 黑洞静音模式：故意不回包
      }

      let body: Record<string, unknown>;
      try {
        const raw = (
          chunks ? Buffer.concat(chunks).toString('utf8') : singleChunk ? singleChunk.toString('utf8') : ''
        ).trim();
        const parsed = JSON.parse(raw || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Body must be JSON object');
        }
        body = parsed as Record<string, unknown>;
      } catch {
        this.recordErrorCode('JSON_FORMAT_ERROR', appKey);
        this.sendErrorJson(res, 'JSON_FORMAT_ERROR');
        return;
      }

      const authHeadersSummary = { appKey, timestamp, sign: providedSign };

      // 路由分发：4 个 PDF 规范接口（同时兼容前缀代理路径如 /sms-gw/inter/sms/V3/send）
      if (urlPath === HTTP_V3_PATHS.QUERY_TEMPLATE || urlPath.endsWith(HTTP_V3_PATHS.QUERY_TEMPLATE)) {
        this.handleQueryTemplates(res, body, authHeadersSummary);
        return;
      }
      if (
        urlPath === HTTP_V3_PATHS.QUERY_TEMPLATE_BY_CODE ||
        urlPath.endsWith(HTTP_V3_PATHS.QUERY_TEMPLATE_BY_CODE)
      ) {
        this.handleQueryTemplateByCode(res, body, authHeadersSummary);
        return;
      }
      if (urlPath === HTTP_V3_PATHS.SEND_TEMPLATE || urlPath.endsWith(HTTP_V3_PATHS.SEND_TEMPLATE)) {
        this.handleSendSms(req, res, body, session, appKey, 'template', authHeadersSummary, hdrReportUrl);
        return;
      }
      if (
        urlPath === HTTP_V3_PATHS.SEND_PERSONALITY ||
        urlPath.endsWith(HTTP_V3_PATHS.SEND_PERSONALITY)
      ) {
        this.handleSendSms(req, res, body, session, appKey, 'personality', authHeadersSummary, hdrReportUrl);
        return;
      }

      this.writeJsonResponse(res, 404, {
        success: false,
        code: 'OTHER_ERROR',
        message: `未知接口路径: ${urlPath}`,
        result: null,
      });
    });
  }

  private handleQueryTemplates(
    res: http.ServerResponse,
    body: Record<string, unknown>,
    authHeaders: Record<string, string>
  ): void {
    const pageNum = Math.max(1, Number(body.pageNum ?? 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(body.pageSize ?? 10) || 10));
    const all = Array.from(this.templates.values());
    const start = (pageNum - 1) * pageSize;
    const dataList = all.slice(start, start + pageSize);
    const respBody = {
      success: true,
      code: '0',
      message: 'success',
      result: {
        dataList,
        total: all.length,
        current: pageNum,
        pageSize,
      },
    };
    this.emitPacketSafe('inbound', () =>
      encodeHttpV3Packet({
        cmd: HTTP_V3_CMD.QUERY_TEMPLATE_REQ,
        commandName: 'HTTP_V3_QUERY_TEMPLATE',
        seq: 0,
        method: 'POST',
        path: HTTP_V3_PATHS.QUERY_TEMPLATE,
        headers: authHeaders,
        body,
      })
    );
    this.emitPacketSafe('outbound', () =>
      encodeHttpV3Packet({
        cmd: HTTP_V3_CMD.QUERY_TEMPLATE_RESP,
        commandName: 'HTTP_V3_QUERY_TEMPLATE_RESP',
        seq: 0,
        statusCode: 200,
        body: respBody,
      })
    );
    this.writeJsonResponse(res, 200, respBody);
  }

  private handleQueryTemplateByCode(
    res: http.ServerResponse,
    body: Record<string, unknown>,
    authHeaders: Record<string, string>
  ): void {
    const templateCode = String(body.templateCode ?? '').trim();
    this.emitPacketSafe('inbound', () =>
      encodeHttpV3Packet({
        cmd: HTTP_V3_CMD.QUERY_TEMPLATE_DETAIL_REQ,
        commandName: 'HTTP_V3_QUERY_TEMPLATE_DETAIL',
        seq: 0,
        method: 'POST',
        path: HTTP_V3_PATHS.QUERY_TEMPLATE_BY_CODE,
        headers: authHeaders,
        body,
      })
    );
    const tpl = templateCode ? this.templates.get(templateCode) : undefined;
    if (!tpl) {
      this.sendErrorJson(
        res,
        'PNY_TEMPLE_ERROR',
        `未找到短信模板: ${templateCode || '(empty)'}`,
        HTTP_V3_CMD.QUERY_TEMPLATE_DETAIL_RESP,
        'HTTP_V3_QUERY_TEMPLATE_DETAIL_RESP'
      );
      return;
    }
    const respBody = {
      success: true,
      code: '0',
      message: 'success',
      result: {
        templateCode: tpl.templateCode,
        templateName: tpl.templateName,
        templateContent: tpl.templateContent,
      },
    };
    this.emitPacketSafe('outbound', () =>
      encodeHttpV3Packet({
        cmd: HTTP_V3_CMD.QUERY_TEMPLATE_DETAIL_RESP,
        commandName: 'HTTP_V3_QUERY_TEMPLATE_DETAIL_RESP',
        seq: 0,
        statusCode: 200,
        body: respBody,
      })
    );
    this.writeJsonResponse(res, 200, respBody);
  }

  private handleSendSms(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
    session: HttpV3VirtualSession,
    appKey: string,
    mode: 'template' | 'personality',
    authHeaders: Record<string, string>,
    hdrReportUrl?: string
  ): void {
    const reqCmd =
      mode === 'template' ? HTTP_V3_CMD.SEND_TEMPLATE_REQ : HTTP_V3_CMD.SEND_PERSONALITY_REQ;
    const respCmd =
      mode === 'template' ? HTTP_V3_CMD.SEND_TEMPLATE_RESP : HTTP_V3_CMD.SEND_PERSONALITY_RESP;
    const reqName = mode === 'template' ? 'HTTP_V3_SEND_TEMPLATE' : 'HTTP_V3_SEND_PERSONALITY';
    const respName =
      mode === 'template' ? 'HTTP_V3_SEND_TEMPLATE_RESP' : 'HTTP_V3_SEND_PERSONALITY_RESP';
    const reqPath =
      mode === 'template' ? HTTP_V3_PATHS.SEND_TEMPLATE : HTTP_V3_PATHS.SEND_PERSONALITY;

    this.emitPacketSafe('inbound', () =>
      encodeHttpV3Packet({
        cmd: reqCmd,
        commandName: reqName,
        seq: 0,
        method: 'POST',
        path: reqPath,
        headers: authHeaders,
        body,
      })
    );

    const nowMs = Date.now();
    this.config.totalReceived++;
    session.receivedCount++;
    const accCounter = this.getOrCreateAccCounter(appKey);
    accCounter.received++;

    const failRequest = (errCode: HttpV3ErrorCode, msg?: string) => {
      this.config.totalFailed++;
      session.failedCount++;
      accCounter.failed++;
      this.recordErrorCode(errCode, appKey);
      this.sendErrorJson(res, errCode, msg, respCmd, respName);
    };

    // 1. 基础参数规范校验
    const requestId = String(body.requestId ?? '').trim();
    if (!requestId || requestId.length > 64) {
      failRequest('CUSTOM_ID_ERROR', 'requestId 必填且最长 64 位');
      return;
    }

    if (body.timer !== undefined && body.timer !== null && String(body.timer).trim() !== '') {
      const timerCheck = validateHttpV3Timer(String(body.timer), nowMs);
      if (timerCheck !== 'ok') {
        failRequest(timerCheck);
        return;
      }
    }

    const customerInfos = body.customerInfos;
    if (!Array.isArray(customerInfos) || customerInfos.length === 0) {
      failRequest('PNY_SEND_EMTPTY_ERROR');
      return;
    }
    if (customerInfos.length > 1000) {
      failRequest('PNY_SEND_MORE_ERROR');
      return;
    }

    let templateRecord: HttpV3TemplateRecord | undefined;
    if (mode === 'template') {
      const templateCode = String(body.templateCode ?? '').trim();
      if (!templateCode) {
        failRequest('PNY_TEMPLE_ERROR', 'templateCode 不能为空');
        return;
      }
      templateRecord = this.templates.get(templateCode) ?? {
        templateCode,
        templateName: templateCode,
        templateType: 'NOTICE',
        templateContent: `模板[${templateCode}] {{custmized}}`,
        createTime: formatHttpV3DateTime(),
      };
    }

    const topSignName = typeof body.signName === 'string' ? body.signName.trim() : '';
    const topExtendCode =
      typeof body.smsUpExtendCode === 'string' ? body.smsUpExtendCode.trim() : '';

    const normalizedItems: Array<{
      phoneNumber: string;
      content: string;
      smsUpExtendCode: string | null;
      bizProperties?: string;
    }> = [];

    for (const rawItem of customerInfos) {
      if (!rawItem || typeof rawItem !== 'object') {
        failRequest('PNY_DATA_ERROR');
        return;
      }
      const item = rawItem as Record<string, unknown>;
      const phoneNumber = String(item.phoneNumber ?? '').trim();
      if (!isValidHttpV3Phone(phoneNumber)) {
        failRequest('MOBILE_ERROR', `非法手机号: ${phoneNumber}`);
        return;
      }
      if (mode === 'template') {
        const paramRaw =
          typeof item.templateParam === 'string'
            ? item.templateParam
            : item.templateParam && typeof item.templateParam === 'object'
              ? JSON.stringify(item.templateParam)
              : '';
        if (!paramRaw) {
          failRequest('PNY_SEND_DEFECT_ERROR');
          return;
        }
        const rendered = renderTemplateContent(templateRecord!.templateContent, paramRaw);
        const finalContent = topSignName && !rendered.startsWith('【') ? `【${topSignName}】${rendered}` : rendered;
        normalizedItems.push({
          phoneNumber,
          content: finalContent,
          smsUpExtendCode: topExtendCode || null,
        });
      } else {
        const content = String(item.content ?? '');
        if (!content) {
          failRequest('CONTENT_EMPTY_ERROR');
          return;
        }
        if (content.length > 1000) {
          failRequest('CONTENT_LARGER_ERROR');
          return;
        }
        const ext =
          typeof item.smsUpExtendCode === 'string' && item.smsUpExtendCode.trim()
            ? item.smsUpExtendCode.trim()
            : topExtendCode || null;
        const bizProperties =
          typeof item.bizProperties === 'string' ? item.bizProperties : undefined;
        normalizedItems.push({
          phoneNumber,
          content,
          smsUpExtendCode: ext,
          bizProperties,
        });
      }
    }

    // 2. 实例流控 & SP 账号配额检查
    const instanceThrottled = this.checkInstanceThrottle();
    const quotaRes = this.stubEngine.checkAccountRateAndQuota(
      this.config.id ?? 'mock-http-v3',
      'http_v3',
      appKey,
      nowMs
    );
    accCounter.dailyUsed = quotaRes.dailyUsed;
    const throttled = instanceThrottled || !quotaRes.allowed;
    if (throttled) {
      this.config.totalThrottled = (this.config.totalThrottled ?? 0) + 1;
      session.throttledCount = (session.throttledCount ?? 0) + 1;
      accCounter.throttled++;
    }

    // 3. 解析可选分片辅助头（仅自测长短信重组使用）
    const segHdr =
      typeof req.headers['x-sms-lab-seg'] === 'string' ? req.headers['x-sms-lab-seg'] : '';
    const segParts = segHdr ? segHdr.split('/').map(Number) : [];
    const pkNumber = segParts.length >= 2 && Number.isFinite(segParts[0]) ? segParts[0] : 1;
    const pkTotal = segParts.length >= 2 && Number.isFinite(segParts[1]) ? segParts[1] : 1;
    const msgFmt = segParts.length >= 3 && Number.isFinite(segParts[2]) ? segParts[2] : 8;
    const payloadHex =
      typeof req.headers['x-sms-lab-payload-hex'] === 'string'
        ? req.headers['x-sms-lab-payload-hex']
        : '';
    const spIdHdr =
      typeof req.headers['x-sms-lab-spid'] === 'string' ? req.headers['x-sms-lab-spid'] : appKey;

    const phones = normalizedItems.map((i) => i.phoneNumber);
    const firstContent = normalizedItems[0]?.content ?? '';

    const decision = this.stubEngine.evaluateSubmit({
      instanceId: this.config.id ?? 'mock-http-v3',
      protocol: 'http_v3',
      config: this.config,
      phones,
      account: appKey,
      throttled,
      defaultThrottleCode: 1012, // BALANCE_ERROR / 限流
      defaultReportErrorCode: 1,
      segmentIndex: pkNumber,
      totalSegments: pkTotal,
      getContent: () => firstContent,
    });

    if (decision.submitAction === 'timeout') {
      this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
      this.config.totalFailed++;
      session.failedCount++;
      accCounter.failed++;
      this.recordErrorCode('SUBMIT_TIMEOUT', appKey);
      return;
    }

    if (decision.submitAction === 'reject') {
      const mapped =
        quotaRes.reason === 'account_quota'
          ? { code: 'BALANCE_ERROR' as HttpV3ErrorCode, message: 'SP 账号日配额已达上限' }
          : numericToHttpV3Error(decision.submitErrorCode);
      const sendReject = () => failRequest(mapped.code, mapped.message);
      if (decision.submitDelayMs > 0) {
        this.wheel.schedule(sendReject, decision.submitDelayMs);
      } else {
        sendReject();
      }
      return;
    }

    // 4. 受理成功：生成 bizId 与每条 customerResults[{ phoneNumber, smsId }]
    accCounter.accepted++;
    const bizId = this.nextNumericId();
    const submitTimeStr = formatHttpV3DateTime();
    const customerResults = normalizedItems.map((item) => ({
      phoneNumber: item.phoneNumber,
      smsId: this.nextNumericId(),
      item,
    }));

    const respBody = {
      success: true,
      code: 'SUCCESS',
      message: '成功',
      result: {
        bizId,
        customerResults: customerResults.map(({ phoneNumber, smsId }) => ({
          phoneNumber,
          smsId,
        })),
      },
    };

    const sendAccept = () => {
      if (res.writableEnded) return;
      this.emitPacketSafe('outbound', () =>
        encodeHttpV3Packet({
          cmd: respCmd,
          commandName: respName,
          seq: 0,
          statusCode: 200,
          body: respBody,
        })
      );
      this.writeJsonResponse(res, 200, respBody);
    };

    if (decision.submitDelayMs > 0) {
      this.wheel.schedule(sendAccept, decision.submitDelayMs);
    } else {
      sendAccept();
    }

    // 5. 非高速模式下记录 MT 收件箱（支持长短信分片重组与数据留存追溯，高压 >300/s 时自动抽样限流防阻塞）
    if (!this.config.performanceMode) {
      const inboxSec = Math.floor(nowMs / 1000);
      if (inboxSec !== this.inboxSecWindow) {
        this.inboxSecWindow = inboxSec;
        this.inboxSecCount = 0;
      }
      if (this.inboxSecCount < INBOX_RECORD_MAX_PER_SEC) {
        for (const { phoneNumber, smsId, item } of customerResults) {
          if (this.inboxSecCount >= INBOX_RECORD_MAX_PER_SEC) break;
          this.inboxSecCount++;
          const isSeg = pkTotal > 1 && payloadHex.length > 0;
          const rawPayload = isSeg
            ? new Uint8Array(Buffer.from(payloadHex, 'hex'))
            : new Uint8Array(Buffer.from(item.content, 'utf8'));
          const inboxItem = buildMockInboxItem({
            protocol: 'http_v3',
            phone: phoneNumber,
            spId: item.smsUpExtendCode || spIdHdr,
            msgId: smsId,
            msgFmt: isSeg ? msgFmt : 8,
            tpUdhi: isSeg ? 1 : 0,
            rawPayload,
            reassembler: this.reassembler,
            pkTotalHint: pkTotal,
            pkNumberHint: pkNumber,
          });
          if (!isSeg) {
            inboxItem.text = item.content;
          }
          this.onInboxItem(inboxItem);
        }
      }
    }

    // 6. 异步状态报告推送（优先按请求头路由回发起该请求的 Worker 回调地址，自动按 JSONArray 微批聚合）
    const targetReportUrl =
      hdrReportUrl || session.reportCallbackUrl || this.config.httpReportCallbackUrl || '';
    if (targetReportUrl) {
      if (decision.reportAction === 'drop') {
        this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
        this.recordErrorCode('REPORT_DROP', appKey);
      } else {
        const sendReports = () => {
          const reportTimeStr = formatHttpV3DateTime();
          const dist = this.config.reportStatDistribution;
          const hasDist = Array.isArray(dist) && dist.length > 0 && customerResults.length > 1;
          let distTotalW = 0;
          if (hasDist) {
            for (let i = 0; i < dist.length; i++) {
              if (dist[i].weight > 0) distTotalW += dist[i].weight;
            }
          }
          const pickPerItemStat = (): { code: string; operCode: string; drop: boolean } => {
            if (!hasDist || distTotalW <= 0) {
              const statUpper = (decision.reportStat || 'DELIVRD').toUpperCase();
              const normCode =
                statUpper === 'DELIVRD'
                  ? 'DELIVRD'
                  : statUpper === 'UNKNOW' || statUpper === 'UNKNOWN'
                    ? 'UNKNOWN'
                    : 'UNDELIV';
              return { code: normCode, operCode: statUpper, drop: false };
            }
            let r = Math.random() * distTotalW;
            for (let i = 0; i < dist.length; i++) {
              const entry = dist[i];
              if (entry.weight <= 0) continue;
              r -= entry.weight;
              if (r <= 0) {
                const s = (entry.stat || 'DELIVRD').toUpperCase();
                if (s === 'DROP') return { code: 'DROP', operCode: 'DROP', drop: true };
                const norm =
                  s === 'DELIVRD'
                    ? 'DELIVRD'
                    : s === 'UNKNOW' || s === 'UNKNOWN'
                      ? 'UNKNOWN'
                      : 'UNDELIV';
                return { code: norm, operCode: s, drop: false };
              }
            }
            return { code: 'DELIVRD', operCode: 'DELIVRD', drop: false };
          };

          const payloadArr: Array<Record<string, unknown>> = [];
          for (let i = 0; i < customerResults.length; i++) {
            const { phoneNumber, smsId, item } = customerResults[i];
            const st = pickPerItemStat();
            if (st.drop) {
              this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
              continue;
            }
            payloadArr.push({
              phoneNumber,
              smsId,
              code: st.code,
              operCode: st.operCode,
              submitTime: submitTimeStr,
              reportTime: reportTimeStr,
              smsUpExtendCode: item.smsUpExtendCode,
              operator: 'CMCC',
              city: '北京',
              cost: calcSmsBillingUnits(item.content),
              ...(item.bizProperties !== undefined ? { bizProperties: item.bizProperties } : {}),
            });
          }
          if (payloadArr.length > 0) {
            this.enqueueReportBatch(
              targetReportUrl,
              appKey,
              session.appSecret,
              session.signFormat,
              payloadArr
            );
            const cnt = payloadArr.length;
            this.config.totalReportsSent += cnt;
            session.reportsSentCount = (session.reportsSentCount ?? 0) + cnt;
            accCounter.reportsSent += cnt;
            if (!hasDist && decision.reportAction === 'fail') {
              this.recordErrorCode(`RPT_${(decision.reportStat || 'UNDELIV').toUpperCase()}`, appKey);
            }
          }
        };
        const delay = decision.submitDelayMs + decision.reportDelayMs;
        if (delay > 0) {
          this.wheel.schedule(sendReports, delay);
        } else {
          sendReports();
        }
      }
    }
  }

  hasActiveSession(): boolean {
    return this.sessions.size > 0 || Boolean(this.config.httpMoCallbackUrl);
  }

  pushMo(params: {
    srcPhone: string;
    destId: string;
    content: string;
    encodingMode?: EncodingMode;
    udhMode?: UdhMode;
    targetAccount?: string;
    targetSessionId?: string;
  }): number {
    let target: HttpV3VirtualSession | undefined;
    for (const sess of this.sessions.values()) {
      if (!sess.moCallbackUrl && !sess.reportCallbackUrl) continue;
      if (params.targetSessionId && sess.sessionId === params.targetSessionId) {
        target = sess;
        break;
      }
      if (params.targetAccount && sess.account === params.targetAccount) {
        target = sess;
        break;
      }
    }
    if (!target && !params.targetAccount && !params.targetSessionId) {
      target = Array.from(this.sessions.values()).find((s) =>
        Boolean(s.moCallbackUrl || s.reportCallbackUrl)
      );
    }

    const targetUrl =
      target?.moCallbackUrl ||
      this.config.httpMoCallbackUrl ||
      target?.reportCallbackUrl ||
      '';
    if (!targetUrl) {
      throw new Error('HTTP V3 挡板未找到上行回调地址（请先连接客户端或在挡板实例配置上行推送 URL）');
    }

    const appKey = target?.account || params.targetAccount || '100001';
    const appSecret = target?.appSecret || this.config.defaultSecret || 'mock-secret';
    const signFormat = target?.signFormat || this.config.httpV3SignFormat || 'hex';

    this.postV3Callback(
      targetUrl,
      [
        {
          phoneNumber: params.srcPhone,
          content: params.content,
          moTime: formatHttpV3DateTime(),
          smsUpExtendCode: params.destId || null,
          signName: null,
          appKey,
        },
      ],
      {
        appKey,
        appSecret,
        signFormat,
        kind: 'mo',
        trackLatency: false,
      }
    );
    return 1;
  }
}
