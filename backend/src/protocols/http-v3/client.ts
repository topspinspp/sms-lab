import {timings} from '../../studio/network.js'
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isMainThread } from 'node:worker_threads';
import {
  parseUdh,
  type ChannelConfig,
  type HttpV3DiagnosticResult,
  type HttpV3IdempotencyTestResult,
  type HttpV3ProbeAttempt,
  type HttpV3SignFormat,
  type HttpV3TimestampFormat,
} from '@sms-lab/shared';
import { decodeSmsBody, SequenceGenerator } from '../codec-helper.js';
import {
  callbackListener,
  messageKey,
  composeSrcId,
  normalizeDestPhone,
  WaiterQueue,
  type ClientSocketStats,
  type DeliveryReportEvent,
  type ISmsClient,
  type MoDeliverEvent,
  type RawPacketEvent,
  type SubmitAck,
  type SubmitSegmentInput,
} from '../common.js';
import {
  buildHttpV3AuthHeaders,
  buildHttpV3CurlCommand,
  encodeHttpV3Packet,
  expandHttpV3DynamicVars,
  HTTP_V3_CMD,
  HTTP_V3_PATHS,
  httpV3ErrorToNumeric,
  joinHttpBasePath,
  resolveHttpEndpoint,
} from './codec.js';

interface CallbackListeners {
  channelId: string;
  onReport?: (e: DeliveryReportEvent) => void;
  onDeliver?: (e: MoDeliverEvent) => void;
  onPacket?: (e: RawPacketEvent) => void;
}

interface MsgRouteEntry {
  primaryMsgId: string;
  channelId: string;
  cb: (e: DeliveryReportEvent) => void;
}

const SUCCESS_RESP_BUF = Buffer.from('SUCCESS', 'utf8');
const FAIL_RESP_BUF = Buffer.from('FAIL', 'utf8');
const TEXT_PLAIN_OK_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Content-Length': SUCCESS_RESP_BUF.length,
};
const TEXT_PLAIN_FAIL_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Content-Length': FAIL_RESP_BUF.length,
};

export interface HttpV3ClientOptions {
  socketPoolSize?: number;
  workerCount?: number;
  rampUpMs?: number;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.startsWith('127.')) {
    return true;
  }
  return false;
}

export function computeHttpV3MaxSockets(opts: {
  hostname: string;
  requestedSockets: number;
  workerCount?: number;
  platform?: NodeJS.Platform;
}): number {
  const requested = Math.max(1, Math.min(2000, Math.round(opts.requestedSockets || 1)));
  const platform = opts.platform ?? process.platform;
  const workers = Math.max(1, Math.round(opts.workerCount ?? 1));
  if (platform === 'win32' && isLoopbackHost(opts.hostname)) {
    // 严守 Windows 桌面版回环 SOMAXCONN=200 红线：多核总量<=192，单核<=128，零 SYN 队列溢出
    const cap = workers > 1 ? Math.max(1, Math.floor(192 / workers)) : 128;
    return Math.min(requested, cap);
  }
  return requested;
}

interface SharedAgentEntry {
  agent: http.Agent | https.Agent;
  consumers: Map<symbol, number>;
  hostname: string;
  workerCount: number;
}

const sharedAgents = new Map<string, SharedAgentEntry>();

function recalcEntryMaxSockets(entry: SharedAgentEntry): void {
  let sumRequested = 0;
  for (const n of entry.consumers.values()) {
    sumRequested += n;
  }
  const effective = computeHttpV3MaxSockets({
    hostname: entry.hostname,
    requestedSockets: Math.max(1, sumRequested),
    workerCount: entry.workerCount,
  });
  entry.agent.maxSockets = effective;
  entry.agent.maxFreeSockets = effective;
}

function acquireSharedAgent(params: {
  channelId: string;
  isHttps: boolean;
  hostname: string;
  port: number;
  allowInsecureTls?: boolean;
  desiredSockets: number;
  workerCount: number;
  token: symbol;
}): {
  key: string;
  agent: http.Agent | https.Agent;
} {
  const { channelId, isHttps, hostname, port, allowInsecureTls = false, desiredSockets, workerCount, token } =
    params;
  const key = `${channelId}@${isHttps ? 'https' : 'http'}://${hostname}:${port}${isHttps && allowInsecureTls ? '#insecure' : ''}`;
  let entry = sharedAgents.get(key);
  if (!entry) {
    const initialMax = computeHttpV3MaxSockets({
      hostname,
      requestedSockets: desiredSockets,
      workerCount,
    });
    const baseOpts: http.AgentOptions = {
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: initialMax,
      maxFreeSockets: initialMax,
      scheduling: 'lifo',
    };
    const agent = isHttps
      ? new https.Agent({
          ...baseOpts,
          maxCachedSessions: Math.max(256, Math.min(4096, initialMax * 2)),
          ...(allowInsecureTls ? { rejectUnauthorized: false } : {}),
        })
      : new http.Agent(baseOpts);
    entry = {
      agent,
      consumers: new Map(),
      hostname,
      workerCount,
    };
    sharedAgents.set(key, entry);
  } else {
    entry.workerCount = Math.max(entry.workerCount, workerCount);
  }
  entry.consumers.set(token, Math.max(1, Math.min(2000, Math.round(desiredSockets || 1))));
  recalcEntryMaxSockets(entry);
  return { key, agent: entry.agent };
}

function releaseSharedAgent(key: string, token: symbol): void {
  const entry = sharedAgents.get(key);
  if (!entry) return;
  entry.consumers.delete(token);
  if (entry.consumers.size === 0) {
    sharedAgents.delete(key);
    entry.agent.destroy();
  } else {
    recalcEntryMaxSockets(entry);
  }
}

class SharedHttpV3CallbackServer {
  private server: http.Server | null = null;
  private startingPromise: Promise<void> | null = null;
  private refCount = 0;
  private actualPort = 0;
  private readonly listenHost: string;
  private readonly listenPort: number;
  private readonly listeners = new Set<CallbackListeners>();
  private readonly msgOwners = new Map<string, MsgRouteEntry>();
  private seenSmsIdsCur = new Set<string>();
  private seenSmsIdsPrev = new Set<string>();

  constructor(listenHost = '127.0.0.1', listenPort = 0) {
    this.listenHost = listenHost || '127.0.0.1';
    this.listenPort = listenPort || 0;
  }

  private markAndCheckDuplicateSmsId(smsId: string): boolean {
    if (!smsId) return false;
    if (this.seenSmsIdsCur.has(smsId) || this.seenSmsIdsPrev.has(smsId)) {
      return true;
    }
    if (this.seenSmsIdsCur.size >= 250_000) {
      this.seenSmsIdsPrev = this.seenSmsIdsCur;
      this.seenSmsIdsCur = new Set<string>();
    }
    this.seenSmsIdsCur.add(smsId);
    return false;
  }

  registerOwner(
    smsId: string,
    primaryMsgId: string,
    channelId: string,
    cb: (e: DeliveryReportEvent) => void
  ): void {
    if (this.msgOwners.size > 400_000) {
      const first = this.msgOwners.keys().next().value;
      if (first !== undefined) this.msgOwners.delete(first);
    }
    this.msgOwners.set(messageKey(channelId, smsId), { primaryMsgId, channelId, cb });
  }

  addListeners(l: CallbackListeners): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  getReportUrl(): string {
    const host = this.listenHost === '0.0.0.0' ? '127.0.0.1' : this.listenHost;
    return `http://${host}:${this.actualPort}/callback/report`;
  }

  getMoUrl(): string {
    const host = this.listenHost === '0.0.0.0' ? '127.0.0.1' : this.listenHost;
    return `http://${host}:${this.actualPort}/callback/mo`;
  }

  async retain(): Promise<void> {
    this.refCount++;
    if (this.server) return;
    if (this.startingPromise) {
      try {
        await this.startingPromise;
      } catch (err) {
        this.refCount = Math.max(0, this.refCount - 1);
        throw err;
      }
      return;
    }
    this.startingPromise = new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const reqPath = req.url ?? '/';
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
          try {
            const rawText = (
              chunks ? Buffer.concat(chunks).toString('utf8') : singleChunk ? singleChunk.toString('utf8') : ''
            ).trim();
            const parsed = JSON.parse(rawText || '[]') as unknown;
            const items: Array<Record<string, unknown>> = Array.isArray(parsed)
              ? (parsed as Array<Record<string, unknown>>)
              : parsed && typeof parsed === 'object'
                ? [parsed as Record<string, unknown>]
                : [];

            const firstItem = items[0] ?? {};
            const isMo =
              reqPath.toLowerCase().includes('/mo') ||
              (firstItem.moTime !== undefined && firstItem.smsId === undefined) ||
              (firstItem.content !== undefined && firstItem.smsId === undefined);

            const firstListener = callbackListener(this.listeners, reqPath);
            if (!firstListener) {
              res.writeHead(404);
              res.end();
              return;
            }
            const capturePkt = firstListener?.onPacket;

            if (isMo) {
              if (capturePkt) {
                const authHeaders: Record<string, string> = {};
                if (typeof req.headers.appkey === 'string') authHeaders.appKey = req.headers.appkey;
                if (typeof req.headers.timestamp === 'string') authHeaders.timestamp = req.headers.timestamp;
                if (typeof req.headers.sign === 'string') authHeaders.sign = req.headers.sign;
                capturePkt({
                  protocol: 'http_v3',
                  direction: 'inbound',
                  source: 'client',
                  frame: encodeHttpV3Packet({
                    cmd: HTTP_V3_CMD.MO_CALLBACK_REQ,
                    commandName: 'HTTP_V3_MO_CALLBACK',
                    seq: 0,
                    method: req.method ?? 'POST',
                    path: reqPath,
                    headers: authHeaders,
                    body: items,
                  }),
                });
              }
              for (const item of items) {
                const content = String(item.content ?? '');
                const evt: MoDeliverEvent = {
                  protocol: 'http_v3',
                  channelId: '',
                  msgId: String(item.msgId ?? `v3-mo-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`),
                  srcPhone: String(item.phoneNumber ?? ''),
                  destId: String(item.smsUpExtendCode ?? ''),
                  msgFmt: 8,
                  tpUdhi: 0,
                  text: content,
                  rawPayload: Buffer.from(content, 'utf8'),
                };
                firstListener?.onDeliver?.(evt);
              }
            } else {
              if (capturePkt) {
                const authHeaders: Record<string, string> = {};
                if (typeof req.headers.appkey === 'string') authHeaders.appKey = req.headers.appkey;
                if (typeof req.headers.timestamp === 'string') authHeaders.timestamp = req.headers.timestamp;
                if (typeof req.headers.sign === 'string') authHeaders.sign = req.headers.sign;
                capturePkt({
                  protocol: 'http_v3',
                  direction: 'inbound',
                  source: 'client',
                  frame: encodeHttpV3Packet({
                    cmd: HTTP_V3_CMD.REPORT_CALLBACK_REQ,
                    commandName: 'HTTP_V3_REPORT_CALLBACK',
                    seq: 0,
                    method: req.method ?? 'POST',
                    path: reqPath,
                    headers: authHeaders,
                    body: items,
                  }),
                });
              }
              for (const item of items) {
                const smsId = String(item.smsId ?? '');
                const statCode = String(item.code ?? 'DELIVRD').toUpperCase();
                const key = smsId ? messageKey(firstListener.channelId, smsId) : '';
                const isDuplicate = this.markAndCheckDuplicateSmsId(key);
                const owner = this.msgOwners.get(key);
                if (owner) this.msgOwners.delete(key);
                const rawCost = Number(item.cost);
                const evt: DeliveryReportEvent = {
                  protocol: 'http_v3',
                  channelId: owner ? owner.channelId : '',
                  msgId: owner ? owner.primaryMsgId : smsId,
                  smsId: smsId || undefined,
                  destPhone: String(item.phoneNumber ?? ''),
                  srcId: String(item.smsUpExtendCode ?? ''),
                  stat: statCode,
                  errCode: statCode === 'DELIVRD' ? 0 : 1,
                  isDelivered: statCode === 'DELIVRD',
                  isDuplicate,
                  cost: Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 1,
                  submitTime: typeof item.submitTime === 'string' ? item.submitTime : undefined,
                  doneTime: typeof item.reportTime === 'string' ? item.reportTime : undefined,
                };
                if (owner) {
                  owner.cb(evt);
                } else {
                  firstListener?.onReport?.(evt);
                }
              }
            }

            // 按文档 6.5 / 7.5 规范：解析完成后响应纯文本 "SUCCESS"
            res.writeHead(200, TEXT_PLAIN_OK_HEADERS);
            res.end(SUCCESS_RESP_BUF);
          } catch {
            res.writeHead(400, TEXT_PLAIN_FAIL_HEADERS);
            res.end(FAIL_RESP_BUF);
          }
        });
      });
      srv.keepAliveTimeout = 60_000;
      srv.headersTimeout = 65_000;
      srv.maxRequestsPerSocket = 0;
      srv.on('connection', (sock) => {
        sock.setNoDelay(true);
      });
      srv.once('error', (err) => {
        this.startingPromise = null;
        this.refCount = Math.max(0, this.refCount - 1);
        reject(err);
      });
      srv.listen({ port: this.listenPort, host: this.listenHost, backlog: 4096 }, () => {
        const addr = srv.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.listenPort;
        this.server = srv;
        this.startingPromise = null;
        resolve();
      });
    });
    await this.startingPromise;
  }

  async release(): Promise<void> {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0 && this.server) {
      const srv = this.server;
      this.server = null;
      this.actualPort = 0;
      this.msgOwners.clear();
      this.seenSmsIdsCur.clear();
      this.seenSmsIdsPrev.clear();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

const callbackPools = new Map<string, SharedHttpV3CallbackServer>();

function getCallbackPool(host?: string, port?: number): SharedHttpV3CallbackServer {
  const h = (host || '127.0.0.1').trim() || '127.0.0.1';
  const p = Number(port ?? 0) || 0;
  const key = `${h}:${p}`;
  let pool = callbackPools.get(key);
  if (!pool) {
    pool = new SharedHttpV3CallbackServer(h, p);
    callbackPools.set(key, pool);
  }
  return pool;
}

export class HttpV3Client implements ISmsClient {
  readonly protocol = 'http_v3' as const;
  readonly channelId: string;
  private readonly config: ChannelConfig;
  private readonly seqGen = new SequenceGenerator();
  private readonly instanceTag = crypto.randomBytes(2).toString('hex');
  private readonly endpoint: { protocol: 'http:' | 'https:'; hostname: string; port: number };
  private readonly isHttps: boolean;
  private readonly allowInsecureTls: boolean;
  private readonly basePath: string;
  private readonly strictHeaders: boolean;
  private readonly signFormat: HttpV3SignFormat;
  private readonly timestampFormat: HttpV3TimestampFormat;
  private readonly workerCount: number;
  private readonly effectiveMaxSockets: number;
  private readonly rampUpMs: number;
  private readonly agentToken = Symbol('http_v3_client');
  private agentKey: string | null = null;
  private sharedAgent: http.Agent | https.Agent | null = null;
  private connected = false;
  private inFlight = 0;
  private rampStartMs = 0;
  private rampTimer: NodeJS.Timeout | null = null;
  private readonly windowWaiters = new WaiterQueue();
  private cbPool: SharedHttpV3CallbackServer | null = null;
  private removeCb: (() => void) | null = null;
  private reportCallbackUrl = '';
  private moCallbackUrl = '';

  onReport?: (event: DeliveryReportEvent) => void;
  onDeliver?: (event: MoDeliverEvent) => void;
  onPacket?: (event: RawPacketEvent) => void;
  onClose?: (err?: Error) => void;

  constructor(config: ChannelConfig, options?: HttpV3ClientOptions) {
    this.config = config;
    this.channelId = config.id;
    this.endpoint = resolveHttpEndpoint(config.host, config.port);
    this.isHttps = this.endpoint.protocol === 'https:';
    this.allowInsecureTls = Boolean(config.httpAllowInsecureTls);
    this.basePath = (config.httpBasePath || '').trim();
    this.strictHeaders = Boolean(config.httpV3StrictHeaders);
    this.signFormat = config.httpV3SignFormat ?? 'hex';
    this.timestampFormat = config.httpV3TimestampFormat ?? 'ms13';
    this.workerCount = Math.max(1, Math.round(options?.workerCount ?? (isMainThread ? 1 : 8)));
    const requestedSockets =
      options?.socketPoolSize ?? Math.max(1, Math.min(2000, Number(config.connections ?? 2) || 2));
    this.effectiveMaxSockets = computeHttpV3MaxSockets({
      hostname: this.endpoint.hostname,
      requestedSockets,
      workerCount: this.workerCount,
    });
    this.rampUpMs =
      this.effectiveMaxSockets > 64
        ? Math.max(0, Math.min(10_000, Math.round(options?.rampUpMs ?? 0)))
        : 0;
    const acquired = acquireSharedAgent({
      channelId: this.channelId,
      isHttps: this.isHttps,
      hostname: this.endpoint.hostname,
      port: this.endpoint.port,
      allowInsecureTls: this.allowInsecureTls,
      desiredSockets: this.effectiveMaxSockets,
      workerCount: this.workerCount,
      token: this.agentToken,
    });
    this.agentKey = acquired.key;
    this.sharedAgent = acquired.agent;
  }

  private ensureAgent(): http.Agent | https.Agent {
    if (!this.sharedAgent) {
      const acquired = acquireSharedAgent({
        channelId: this.channelId,
        isHttps: this.isHttps,
        hostname: this.endpoint.hostname,
        port: this.endpoint.port,
        allowInsecureTls: this.allowInsecureTls,
        desiredSockets: this.effectiveMaxSockets,
        workerCount: this.workerCount,
        token: this.agentToken,
      });
      this.agentKey = acquired.key;
      this.sharedAgent = acquired.agent;
    }
    return this.sharedAgent;
  }

  private resolvePath(endpointPath: string): string {
    return joinHttpBasePath(this.basePath, endpointPath);
  }

  isConnected(): boolean {
    return this.connected;
  }

  getInFlight(): number {
    return this.inFlight;
  }

  getWindowSize(): number {
    return this.effectiveMaxSockets;
  }

  getSocketStats(): ClientSocketStats {
    const countBucket = (dict: Record<string, unknown[] | undefined> | undefined): number => {
      if (!dict) return 0;
      let total = 0;
      for (const arr of Object.values(dict)) {
        if (Array.isArray(arr)) total += arr.length;
      }
      return total;
    };
    const agent = this.sharedAgent;
    return {
      activeSockets: agent
        ? countBucket(agent.sockets as unknown as Record<string, unknown[] | undefined>)
        : 0,
      freeSockets: agent
        ? countBucket(agent.freeSockets as unknown as Record<string, unknown[] | undefined>)
        : 0,
      queuedRequests: agent
        ? countBucket(agent.requests as unknown as Record<string, unknown[] | undefined>)
        : 0,
      maxSockets: this.effectiveMaxSockets,
    };
  }

  private getCurrentInFlightLimit(): number {
    if (this.rampUpMs <= 0 || this.rampStartMs <= 0) {
      return this.effectiveMaxSockets;
    }
    const elapsed = performance.now() - this.rampStartMs;
    if (elapsed >= this.rampUpMs) {
      this.stopRampTimer();
      return this.effectiveMaxSockets;
    }
    const startFloor = Math.min(64, this.effectiveMaxSockets);
    const frac = Math.max(0, Math.min(1, elapsed / this.rampUpMs));
    return Math.max(
      startFloor,
      Math.round(startFloor + (this.effectiveMaxSockets - startFloor) * frac)
    );
  }

  private wakeWaiters(limit = this.getCurrentInFlightLimit()): void {
    let woken = 0;
    while (this.inFlight + woken < limit) {
      const next = this.windowWaiters.shift();
      if (!next) break;
      woken++;
      next();
    }
  }

  private ensureRampTimer(): void {
    if (this.rampTimer || this.rampUpMs <= 0) return;
    this.rampTimer = setInterval(() => {
      const limit = this.getCurrentInFlightLimit();
      this.wakeWaiters(limit);
      if (limit >= this.effectiveMaxSockets) {
        this.stopRampTimer();
      }
    }, 100);
    this.rampTimer.unref?.();
  }

  private stopRampTimer(): void {
    if (this.rampTimer) {
      clearInterval(this.rampTimer);
      this.rampTimer = null;
    }
  }

  private emitPacket(direction: 'outbound' | 'inbound', frame: Buffer): void {
    if (!this.onPacket) return;
    this.onPacket({
      protocol: 'http_v3',
      channelId: this.channelId,
      channelName: this.config.name,
      direction,
      source: 'client',
      frame,
    });
  }

  private postV3(
    reqPath: string,
    bodyObj: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
    retryOnStaleSocket = true
  ): Promise<{
    statusCode: number;
    body: Record<string, unknown>;
    rawText: string;
    sentHeaders: Record<string, string>;
  }> {
    return new Promise((resolve, reject) => {
      const payloadBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
      const authHeaders = buildHttpV3AuthHeaders(
        this.config.account,
        this.config.password,
        this.signFormat,
        undefined,
        this.timestampFormat
      );
      const headers: Record<string, string | number> = {
        ...authHeaders,
        ...(extraHeaders ?? {}),
        'content-length': payloadBuf.length,
      };
      const mod = this.isHttps ? https : http;
      const req = mod.request(
        {
          hostname: this.endpoint.hostname,
          port: this.endpoint.port,
          path: reqPath,
          method: 'POST',
          agent: this.ensureAgent(),
          timeout: 10_000,
          headers,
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
            const rawText = chunks
              ? Buffer.concat(chunks).toString('utf8')
              : singleChunk
                ? singleChunk.toString('utf8')
                : '';
            let parsed: Record<string, unknown> = {};
            try {
              const j = JSON.parse(rawText);
              if (j && typeof j === 'object') parsed = j as Record<string, unknown>;
            } catch {
              parsed = { raw: rawText };
            }
            resolve({
              statusCode: res.statusCode ?? 0,
              body: parsed,
              rawText,
              sentHeaders: authHeaders,
            });
          });
        }
      );
      timings(req,this.channelId)
      req.on('socket', (sock) => {
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 15_000);
      });
      req.on('timeout', () => {
        req.destroy(new Error('HTTP V3 request timeout'));
      });
      req.on('error', (err: NodeJS.ErrnoException) => {
        // 1) Keep-Alive 复用连接若恰巧遇到服务端空闲关闭 (ECONNRESET/EPIPE)，透明重试 1 次
        if (
          retryOnStaleSocket &&
          req.reusedSocket &&
          (err.code === 'ECONNRESET' || err.code === 'EPIPE')
        ) {
          this.postV3(reqPath, bodyObj, extraHeaders, false).then(resolve, reject);
          return;
        }
        // 2) 已握手成功后的高并发瞬态建连抖动 (ECONNREFUSED)，短暂错峰重试 1 次吸收 OS backlog 尖峰
        if (retryOnStaleSocket && this.connected && err.code === 'ECONNREFUSED') {
          const backoffMs = 15 + Math.floor(Math.random() * 30);
          setTimeout(() => {
            if (!this.connected) {
              reject(err);
              return;
            }
            this.postV3(reqPath, bodyObj, extraHeaders, false).then(resolve, reject);
          }, backoffMs);
          return;
        }
        reject(err);
      });
      req.end(payloadBuf);
    });
  }

  async connect(): Promise<void> {
    const explicitReportUrl = (this.config.httpCallbackUrl || '').trim();
    const explicitMoUrl = (this.config.httpMoCallbackUrl || '').trim();
    if (explicitReportUrl) {
      this.reportCallbackUrl = explicitReportUrl;
      this.moCallbackUrl = explicitMoUrl || explicitReportUrl;
    } else {
      const pool = getCallbackPool(this.config.httpCallbackHost, this.config.httpCallbackPort);
      await pool.retain();
      this.cbPool = pool;
      const route = '?channel=' + encodeURIComponent(this.channelId);
      this.reportCallbackUrl = pool.getReportUrl() + route;
      this.moCallbackUrl = this.config.httpMoCallbackUrl || pool.getMoUrl() + route;
      this.removeCb = pool.addListeners({
        channelId: this.channelId,
        onReport: (e) => this.onReport?.({ ...e, channelId: this.channelId }),
        onDeliver: (e) => this.onDeliver?.({ ...e, channelId: this.channelId }),
        onPacket: (e) =>
          this.onPacket?.({ ...e, channelId: this.channelId, channelName: this.config.name }),
      });
    }

    // 使用第 4 节「分页查询短信模板」做无损鉴权握手（不扣费不发短信）
    const seq = this.seqGen.next();
    const queryBody = { pageNum: 1, pageSize: 1 };
    const extraHeaders: Record<string, string> = {};
    if (!this.strictHeaders) {
      if (this.reportCallbackUrl) extraHeaders['x-callback-report-url'] = this.reportCallbackUrl;
      if (this.moCallbackUrl) extraHeaders['x-callback-mo-url'] = this.moCallbackUrl;
    }
    const queryPath = this.resolvePath(HTTP_V3_PATHS.QUERY_TEMPLATE);

    try {
      const res = await this.postV3(queryPath, queryBody, extraHeaders);
      if (this.onPacket) {
        this.emitPacket(
          'outbound',
          encodeHttpV3Packet({
            cmd: HTTP_V3_CMD.QUERY_TEMPLATE_REQ,
            commandName: 'HTTP_V3_QUERY_TEMPLATE',
            seq,
            method: 'POST',
            path: queryPath,
            headers: res.sentHeaders,
            body: queryBody,
          })
        );
        this.emitPacket(
          'inbound',
          encodeHttpV3Packet({
            cmd: HTTP_V3_CMD.QUERY_TEMPLATE_RESP,
            commandName: 'HTTP_V3_QUERY_TEMPLATE_RESP',
            seq,
            statusCode: res.statusCode,
            body: res.body,
          })
        );
      }

      // 若远端客户未开放模板查询端点 (HTTP 404)，仅在非鉴权错误下放行连接
      if (res.statusCode === 404) {
        this.connected = true;
        this.rampStartMs = performance.now();
        return;
      }

      const codeStr = String(res.body.code ?? '');
      const isOk =
        res.statusCode >= 200 &&
        res.statusCode < 300 &&
        (res.body.success === true || codeStr === '0' || codeStr.toUpperCase() === 'SUCCESS');

      if (!isOk) {
        throw new Error(
          `HTTP V3 鉴权/握手失败 (HTTP ${res.statusCode}, code=${codeStr || 'ERR'}): ${String(res.body.message ?? '')}`
        );
      }
      this.connected = true;
      this.rampStartMs = performance.now();
    } catch (err) {
      await this.releaseCallback();
      throw err;
    }
  }

  /**
   * 主动调用 4. 分页查询短信模板
   */
  async queryTemplates(pageNum = 1, pageSize = 10): Promise<Record<string, unknown>> {
    const res = await this.postV3(this.resolvePath(HTTP_V3_PATHS.QUERY_TEMPLATE), { pageNum, pageSize });
    return res.body;
  }

  /**
   * 主动调用 5. 查询短信模板详情
   */
  async queryTemplateByCode(templateCode: string): Promise<Record<string, unknown>> {
    const res = await this.postV3(this.resolvePath(HTTP_V3_PATHS.QUERY_TEMPLATE_BY_CODE), {
      templateCode,
    });
    return res.body;
  }

  private async releaseCallback(): Promise<void> {
    if (this.removeCb) {
      this.removeCb();
      this.removeCb = null;
    }
    if (this.cbPool) {
      const pool = this.cbPool;
      this.cbPool = null;
      await pool.release();
    }
  }

  private resolveSendMode(): 'personality' | 'template' {
    if (this.config.httpV3SendMode === 'template' || this.config.httpV3SendMode === 'personality') {
      return this.config.httpV3SendMode;
    }
    const p = (this.config.httpSendPath || '').trim();
    if (p.endsWith('/send')) return 'template';
    return 'personality';
  }

  private buildTemplateParamJson(text: string): string {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          return trimmed;
        }
      } catch {
        // fall through and wrap as string param
      }
    }
    const key = (this.config.httpV3TemplateParamKey || 'custmized').trim() || 'custmized';
    return JSON.stringify({ [key]: text });
  }

  async submit(input: SubmitSegmentInput): Promise<SubmitAck> {
    if (!this.connected) throw new Error('HTTP V3 通道未连接');
    while (this.inFlight >= this.getCurrentInFlightLimit()) {
      if (this.rampUpMs > 0) this.ensureRampTimer();
      await new Promise<void>((r) => this.windowWaiters.push(r));
    }
    this.inFlight++;
    const seq = this.seqGen.next();
    const t0 = performance.now();

    const mode = this.resolveSendMode();
    const rawSendPath =
      (this.config.httpSendPath || '').trim() ||
      (mode === 'template' ? HTTP_V3_PATHS.SEND_TEMPLATE : HTTP_V3_PATHS.SEND_PERSONALITY);
    const sendPath = this.resolvePath(rawSendPath);

    const rawPhones =
      input.destPhones && input.destPhones.length > 0 ? input.destPhones : [input.destPhone];
    const phones = rawPhones.map((p) => normalizeDestPhone(p, this.config.autoPrefix86));
    const extCode = (this.config.extCode || '').trim() || undefined;
    const srcId = composeSrcId(input.srcId || this.config.spId, this.config.extCode);

    const rawBytes =
      input.payloadBytes instanceof Uint8Array
        ? input.payloadBytes
        : Buffer.from(input.payloadBytes);
    const parsedUdh = input.tpUdhi === 1 ? parseUdh(rawBytes) : null;
    const text =
      input.rawText !== undefined
        ? input.rawText
        : decodeSmsBody(parsedUdh ? parsedUdh.bodyBytes : rawBytes, input.msgFmt);

    const requestId = (
      input.customRequestId?.trim() ||
      `${this.instanceTag}${Date.now().toString(36)}${seq.toString(36)}`
    ).slice(0, 64);
    const recipientText = (phone: string, idx: number) => {
      const body = input.recipientTexts?.[idx] ?? text;
      return body.includes('{{') ? expandHttpV3DynamicVars(body, { phone, seq, idx }) : body;
    };
    const bizProps = (input.bizProperties ?? this.config.httpV3BizProperties ?? '').trim() || undefined;
    const timerVal = (input.timer ?? '').trim() || undefined;

    let reqBody: Record<string, unknown>;
    if (mode === 'template') {
      reqBody = {
        requestId,
        templateCode: (this.config.httpV3TemplateCode || 'SMS_test').trim() || 'SMS_test',
        ...(this.config.httpV3SignName ? { signName: this.config.httpV3SignName } : {}),
        customerInfos: phones.map((phoneNumber, idx) => ({
          phoneNumber,
          templateParam: this.buildTemplateParamJson(recipientText(phoneNumber, idx)),
        })),
        ...(timerVal ? { timer: timerVal } : {}),
        ...(extCode ? { smsUpExtendCode: extCode } : {}),
      };
    } else {
      reqBody = {
        requestId,
        customerInfos: phones.map((phoneNumber, idx) => ({
          phoneNumber,
          content: recipientText(phoneNumber, idx),
          ...(extCode ? { smsUpExtendCode: extCode } : {}),
          ...(bizProps ? { bizProperties: bizProps } : {}),
        })),
        ...(timerVal ? { timer: timerVal } : {}),
      };
    }

    // 严格纯净头模式下不发送任何 x-* 扩展头，保证 100% 兼容外部严格 WAF/网关
    const extraHeaders: Record<string, string> = {};
    if (!this.strictHeaders) {
      if (this.reportCallbackUrl) extraHeaders['x-callback-report-url'] = this.reportCallbackUrl;
      if (srcId) extraHeaders['x-sms-lab-spid'] = srcId;
      if (input.tpUdhi === 1 && input.pkTotal > 1) {
        extraHeaders['x-sms-lab-seg'] = `${input.pkNumber}/${input.pkTotal}/${input.msgFmt}/${parsedUdh?.refNum ?? 0}`;
        extraHeaders['x-sms-lab-payload-hex'] = Buffer.from(
          rawBytes.buffer,
          rawBytes.byteOffset,
          rawBytes.byteLength
        ).toString('hex');
      }
    }

    try {
      const res = await this.postV3(sendPath, reqBody, extraHeaders);
      const latencyMs = Number((performance.now() - t0).toFixed(2));

      if (this.onPacket) {
        this.emitPacket(
          'outbound',
          encodeHttpV3Packet({
            cmd: mode === 'template' ? HTTP_V3_CMD.SEND_TEMPLATE_REQ : HTTP_V3_CMD.SEND_PERSONALITY_REQ,
            commandName: mode === 'template' ? 'HTTP_V3_SEND_TEMPLATE' : 'HTTP_V3_SEND_PERSONALITY',
            seq,
            method: 'POST',
            path: sendPath,
            headers: res.sentHeaders,
            body: reqBody,
          })
        );
        this.emitPacket(
          'inbound',
          encodeHttpV3Packet({
            cmd: mode === 'template' ? HTTP_V3_CMD.SEND_TEMPLATE_RESP : HTTP_V3_CMD.SEND_PERSONALITY_RESP,
            commandName:
              mode === 'template' ? 'HTTP_V3_SEND_TEMPLATE_RESP' : 'HTTP_V3_SEND_PERSONALITY_RESP',
            seq,
            statusCode: res.statusCode,
            body: res.body,
          })
        );
      }

      const codeStr = String(res.body.code ?? (res.statusCode >= 400 ? `HTTP_${res.statusCode}` : 'OTHER_ERROR'));
      const isOk =
        res.statusCode >= 200 &&
        res.statusCode < 300 &&
        (res.body.success === true || codeStr.toUpperCase() === 'SUCCESS' || codeStr === '0');
      const resultNum = isOk ? 0 : httpV3ErrorToNumeric(codeStr);

      const resultObj =
        res.body.result && typeof res.body.result === 'object'
          ? (res.body.result as Record<string, unknown>)
          : {};
      const bizId = String(resultObj.bizId ?? '');
      const customerResults = Array.isArray(resultObj.customerResults)
        ? (resultObj.customerResults as Array<Record<string, unknown>>)
        : [];

      const smsIds = customerResults
        .map((r) => String(r.smsId ?? '').trim())
        .filter(Boolean);

      const primaryMsgId =
        smsIds.length === 1 ? smsIds[0] : bizId || smsIds[0] || '';

      if (resultNum === 0 && primaryMsgId && this.onReport && this.cbPool) {
        const cb = this.onReport;
        const pool = this.cbPool;
        if (smsIds.length > 0) {
          for (const sid of smsIds) {
            pool.registerOwner(sid, primaryMsgId, this.channelId, cb);
          }
        } else {
          pool.registerOwner(primaryMsgId, primaryMsgId, this.channelId, cb);
        }
      }

      const rawMsg = String(res.body.message ?? '');
      return {
        sequenceId: seq,
        msgId: primaryMsgId,
        receiptTargets: customerResults.map((r, i) => ({
          id: String(r.smsId ?? '').trim(), phone: String(r.phoneNumber || phones[i] || ''),
        })),
        result: resultNum,
        resultMessage: isOk ? 'SUCCESS' : rawMsg ? `${codeStr}: ${rawMsg}` : codeStr,
        latencyMs,
        returnedSmsCount: isOk ? smsIds.length : 0,
      };
    } finally {
      this.inFlight--;
      this.wakeWaiters();
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.stopRampTimer();
    if (this.agentKey) {
      releaseSharedAgent(this.agentKey, this.agentToken);
      this.agentKey = null;
      this.sharedAgent = null;
    }
    this.windowWaiters.drain();
    await this.releaseCallback();
  }
}

function rawHttpV3PostOnce(params: {
  endpoint: { protocol: 'http:' | 'https:'; hostname: string; port: number };
  reqPath: string;
  bodyObj: Record<string, unknown>;
  appKey: string;
  appSecret: string;
  signFormat: HttpV3SignFormat;
  timestampFormat: HttpV3TimestampFormat;
  allowInsecureTls?: boolean;
  extraHeaders?: Record<string, string>;
}): Promise<{
  statusCode: number;
  body: Record<string, unknown>;
  dateHeader?: string;
  latencyMs: number;
}> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const payloadBuf = Buffer.from(JSON.stringify(params.bodyObj), 'utf8');
    const authHeaders = buildHttpV3AuthHeaders(
      params.appKey,
      params.appSecret,
      params.signFormat,
      undefined,
      params.timestampFormat
    );
    const isHttps = params.endpoint.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        hostname: params.endpoint.hostname,
        port: params.endpoint.port,
        path: params.reqPath,
        method: 'POST',
        timeout: 8000,
        ...(isHttps && params.allowInsecureTls ? { rejectUnauthorized: false } : {}),
        headers: {
          ...authHeaders,
          ...(params.extraHeaders ?? {}),
          'content-length': payloadBuf.length,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const latencyMs = Number((performance.now() - t0).toFixed(2));
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            const j = JSON.parse(rawText);
            if (j && typeof j === 'object') parsed = j as Record<string, unknown>;
          } catch {
            parsed = { raw: rawText };
          }
          resolve({
            statusCode: res.statusCode ?? 0,
            body: parsed,
            dateHeader: typeof res.headers.date === 'string' ? res.headers.date : undefined,
            latencyMs,
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('诊断请求超时 (8s)')));
    req.on('error', reject);
    req.end(payloadBuf);
  });
}

/**
 * 一键联调诊断：自动探测签名编码 (hex/hex_upper/base64)、时间戳格式 (ms13/dt14)、时钟偏差并生成实时 curl
 */
export async function diagnoseHttpV3Channel(
  config: ChannelConfig
): Promise<HttpV3DiagnosticResult> {
  const endpoint = resolveHttpEndpoint(config.host, config.port);
  const queryPath = joinHttpBasePath(config.httpBasePath, HTTP_V3_PATHS.QUERY_TEMPLATE);
  const endpointUrl = `${endpoint.protocol}//${endpoint.hostname}:${endpoint.port}${queryPath}`;
  const queryBody = { pageNum: 1, pageSize: 1 };

  const preferredSign = config.httpV3SignFormat ?? 'hex';
  const preferredTs = config.httpV3TimestampFormat ?? 'ms13';
  const combos: Array<{ signFormat: HttpV3SignFormat; timestampFormat: HttpV3TimestampFormat }> = [
    { signFormat: preferredSign, timestampFormat: preferredTs },
    { signFormat: 'hex', timestampFormat: 'ms13' },
    { signFormat: 'hex_upper', timestampFormat: 'ms13' },
    { signFormat: 'base64', timestampFormat: 'ms13' },
    { signFormat: 'hex', timestampFormat: 'dt14' },
    { signFormat: 'base64', timestampFormat: 'dt14' },
  ];
  const seen = new Set<string>();
  const uniqueCombos = combos.filter((c) => {
    const k = `${c.signFormat}:${c.timestampFormat}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const attempts: HttpV3ProbeAttempt[] = [];
  let matchedSignFormat: HttpV3SignFormat | undefined;
  let matchedTimestampFormat: HttpV3TimestampFormat | undefined;
  let serverDateHeader: string | undefined;
  let clockSkewMs: number | undefined;
  let clockWarning: string | undefined;
  let lastError: string | undefined;

  for (const combo of uniqueCombos) {
    try {
      const localNow = Date.now();
      const res = await rawHttpV3PostOnce({
        endpoint,
        reqPath: queryPath,
        bodyObj: queryBody,
        appKey: config.account,
        appSecret: config.password,
        signFormat: combo.signFormat,
        timestampFormat: combo.timestampFormat,
        allowInsecureTls: Boolean(config.httpAllowInsecureTls),
      });
      if (res.dateHeader && serverDateHeader === undefined) {
        serverDateHeader = res.dateHeader;
        const srvMs = Date.parse(res.dateHeader);
        if (Number.isFinite(srvMs)) {
          clockSkewMs = localNow - srvMs;
          const absSkew = Math.abs(clockSkewMs);
          if (absSkew > 25_000) {
            clockWarning = `本机与服务端时钟偏差 ${Math.round(absSkew / 1000)}s，接近/超过 30s 有效期，极易触发 TIMESTAMP_ERROR，请先同步 NTP 时钟`;
          } else if (absSkew > 10_000) {
            clockWarning = `本机与服务端时钟偏差 ${Math.round(absSkew / 1000)}s，建议同步时钟以留足 30s 窗口余量`;
          }
        }
      }
      const codeStr = String(res.body.code ?? (res.statusCode >= 400 ? `HTTP_${res.statusCode}` : ''));
      const ok =
        res.statusCode === 404 ||
        (res.statusCode >= 200 &&
          res.statusCode < 300 &&
          (res.body.success === true || codeStr === '0' || codeStr.toUpperCase() === 'SUCCESS'));
      attempts.push({
        signFormat: combo.signFormat,
        timestampFormat: combo.timestampFormat,
        httpStatus: res.statusCode,
        code: codeStr || String(res.statusCode),
        message: String(res.body.message ?? (res.statusCode === 404 ? '模板查询未开放 (404)，网络可达' : '')),
        latencyMs: res.latencyMs,
        ok,
      });
      if (ok) {
        matchedSignFormat = combo.signFormat;
        matchedTimestampFormat = combo.timestampFormat;
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      attempts.push({
        signFormat: combo.signFormat,
        timestampFormat: combo.timestampFormat,
        httpStatus: 0,
        code: 'NET_ERR',
        message: msg,
        latencyMs: 0,
        ok: false,
      });
      // 网络不可达或证书错误直接中断后续组合尝试
      break;
    }
  }

  const finalSign = matchedSignFormat ?? preferredSign;
  const finalTs = matchedTimestampFormat ?? preferredTs;
  const sendMode = config.httpV3SendMode ?? 'personality';
  const sampleSendPath = joinHttpBasePath(
    config.httpBasePath,
    (config.httpSendPath || '').trim() ||
      (sendMode === 'template' ? HTTP_V3_PATHS.SEND_TEMPLATE : HTTP_V3_PATHS.SEND_PERSONALITY)
  );
  const sampleUrl = `${endpoint.protocol}//${endpoint.hostname}:${endpoint.port}${sampleSendPath}`;
  const sampleBody =
    sendMode === 'template'
      ? {
          requestId: `diag_${Date.now()}`,
          templateCode: config.httpV3TemplateCode || 'SMS_test',
          ...(config.httpV3SignName ? { signName: config.httpV3SignName } : {}),
          customerInfos: [
            {
              phoneNumber: '13800138000',
              templateParam: JSON.stringify({ [config.httpV3TemplateParamKey || 'custmized']: '联调测试' }),
            },
          ],
        }
      : {
          requestId: `diag_${Date.now()}`,
          customerInfos: [
            {
              phoneNumber: '13800138000',
              content: '【SMS-Lab】HTTP V3 联调测试短信',
              ...(config.httpV3BizProperties ? { bizProperties: config.httpV3BizProperties } : {}),
            },
          ],
        };

  const curlCommand = buildHttpV3CurlCommand({
    url: sampleUrl,
    appKey: config.account,
    appSecret: config.password,
    signFormat: finalSign,
    timestampFormat: finalTs,
    body: sampleBody,
    allowInsecureTls: Boolean(config.httpAllowInsecureTls),
  });

  const suggestedPatch: Partial<ChannelConfig> | undefined =
    matchedSignFormat || matchedTimestampFormat
      ? {
          httpV3SignFormat: finalSign,
          httpV3TimestampFormat: finalTs,
        }
      : undefined;

  return {
    ok: Boolean(matchedSignFormat),
    endpointUrl,
    matchedSignFormat,
    matchedTimestampFormat,
    clockSkewMs,
    clockWarning,
    serverDateHeader,
    attempts,
    curlCommand,
    suggestedPatch,
    error: matchedSignFormat
      ? undefined
      : lastError ?? '所有签名编码与时间戳组合均未通过，请核对 appKey / appSecret / IP 白名单或路径前缀',
  };
}

/**
 * 专项契约联调：使用完全相同的 requestId 连续调用 2 次发送接口验证幂等去重，同时支持携带 bizProperties / timer
 */
export async function testHttpV3Idempotency(
  config: ChannelConfig,
  opts: {
    phone: string;
    content: string;
    requestId?: string;
    bizProperties?: string;
    timer?: string;
    reportCallbackUrl?: string;
  }
): Promise<HttpV3IdempotencyTestResult> {
  const endpoint = resolveHttpEndpoint(config.host, config.port);
  const mode = config.httpV3SendMode ?? 'personality';
  const sendPath = joinHttpBasePath(
    config.httpBasePath,
    (config.httpSendPath || '').trim() ||
      (mode === 'template' ? HTTP_V3_PATHS.SEND_TEMPLATE : HTTP_V3_PATHS.SEND_PERSONALITY)
  );
  const requestId = (opts.requestId?.trim() || `idem_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`).slice(
    0,
    64
  );
  const phone = normalizeDestPhone(opts.phone || '13800138000', config.autoPrefix86);
  const bodyObj: Record<string, unknown> =
    mode === 'template'
      ? {
          requestId,
          templateCode: config.httpV3TemplateCode || 'SMS_test',
          ...(config.httpV3SignName ? { signName: config.httpV3SignName } : {}),
          customerInfos: [
            {
              phoneNumber: phone,
              templateParam: opts.content.trim().startsWith('{')
                ? opts.content.trim()
                : JSON.stringify({ [config.httpV3TemplateParamKey || 'custmized']: opts.content }),
            },
          ],
          ...(opts.timer ? { timer: opts.timer } : {}),
        }
      : {
          requestId,
          customerInfos: [
            {
              phoneNumber: phone,
              content: opts.content,
              ...(opts.bizProperties ? { bizProperties: opts.bizProperties } : {}),
            },
          ],
          ...(opts.timer ? { timer: opts.timer } : {}),
        };

  const extraHeaders: Record<string, string> = {};
  if (!config.httpV3StrictHeaders && opts.reportCallbackUrl) {
    extraHeaders['x-callback-report-url'] = opts.reportCallbackUrl;
  }

  const doCall = async () => {
    const res = await rawHttpV3PostOnce({
      endpoint,
      reqPath: sendPath,
      bodyObj,
      appKey: config.account,
      appSecret: config.password,
      signFormat: config.httpV3SignFormat ?? 'hex',
      timestampFormat: config.httpV3TimestampFormat ?? 'ms13',
      allowInsecureTls: Boolean(config.httpAllowInsecureTls),
      extraHeaders,
    });
    const resultObj =
      res.body.result && typeof res.body.result === 'object'
        ? (res.body.result as Record<string, unknown>)
        : {};
    const customerResults = Array.isArray(resultObj.customerResults)
      ? (resultObj.customerResults as Array<Record<string, unknown>>)
      : [];
    const smsIds = customerResults.map((r) => String(r.smsId ?? '').trim()).filter(Boolean);
    return {
      httpStatus: res.statusCode,
      code: String(res.body.code ?? `HTTP_${res.statusCode}`),
      message: String(res.body.message ?? ''),
      latencyMs: res.latencyMs,
      bizId: resultObj.bizId ? String(resultObj.bizId) : undefined,
      smsIds,
      rawBody: res.body,
    };
  };

  const firstCall = await doCall();
  const secondCall = await doCall();

  const secondOk =
    secondCall.httpStatus >= 200 &&
    secondCall.httpStatus < 300 &&
    (secondCall.code.toUpperCase() === 'SUCCESS' || secondCall.code === '0');

  let idempotencyVerdict: HttpV3IdempotencyTestResult['idempotencyVerdict'];
  let verdictDetail: string;
  if (!secondOk) {
    idempotencyVerdict = 'rejected_duplicate';
    verdictDetail = `第二次重放被服务端拦截 (code=${secondCall.code}: ${secondCall.message})，具备重复 requestId 防重保护`;
  } else if (
    (firstCall.bizId && secondCall.bizId && firstCall.bizId === secondCall.bizId) ||
    (firstCall.smsIds[0] && secondCall.smsIds[0] && firstCall.smsIds[0] === secondCall.smsIds[0])
  ) {
    idempotencyVerdict = 'deduplicated';
    verdictDetail = `两次请求返回相同的 bizId/smsId (${firstCall.bizId || firstCall.smsIds[0]})，服务端实现了标准幂等返回`;
  } else {
    idempotencyVerdict = 'accepted_both';
    verdictDetail = `两次请求均返回 SUCCESS 且生成了不同 smsId (${firstCall.smsIds[0] || '-'} vs ${secondCall.smsIds[0] || '-'})，请注意服务端未按 requestId 幂等去重`;
  }

  return {
    requestId,
    firstCall,
    secondCall,
    idempotencyVerdict,
    verdictDetail,
  };
}
