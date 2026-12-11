import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import type {
  HttpV3CallbackEventRecord,
  HttpV3CallbackReceiverConfig,
  HttpV3CallbackReceiverStatus,
  HttpV3SignFormat,
} from '@sms-lab/shared';
import { normalizeRemoteIp } from '../../mock/stub-engine.js';
import type { DeliveryReportEvent, MoDeliverEvent, RawPacketEvent } from '../common.js';
import {
  encodeHttpV3Packet,
  HTTP_V3_CMD,
  parseHttpV3Timestamp,
  verifyHttpV3Sign,
} from './codec.js';

const SUCCESS_BUF = Buffer.from('SUCCESS', 'utf8');
const FAIL_BUF = Buffer.from('FAIL', 'utf8');
const MAX_RECENT_EVENTS = 50;
const MAX_SEEN_SMS_IDS = 100_000;

export interface HttpV3CallbackReceiverHooks {
  onReport?: (evt: DeliveryReportEvent) => void;
  onDeliver?: (evt: MoDeliverEvent) => void;
  onPacket?: (evt: RawPacketEvent) => void;
}

/**
 * 常驻固定端口 HTTP V3 外部回调接收服务：
 * - 供外部客户提前报备固定回调 URL（如 http://<公网IP>:9090/callback/report & /callback/mo）
 * - 支持入站 HMAC-SHA1 验签校验、重复 smsId 统计、bizProperties 透传采样、原始请求明细留存
 * - 同时桥接上行 MO 到 MockManager，状态报告到外部监听者
 */
export class HttpV3CallbackReceiver {
  private server: http.Server | null = null;
  private config: HttpV3CallbackReceiverConfig = {
    listenHost: '0.0.0.0',
    listenPort: 9090,
    publicHost: '',
    verifySign: false,
    appKey: '',
    appSecret: '',
    strictTimestamp: true,
  };
  private actualPort = 0;
  private lastError?: string;
  private totalRequests = 0;
  private totalReportItems = 0;
  private totalMoItems = 0;
  private signPassed = 0;
  private signFailed = 0;
  private duplicateSmsIds = 0;
  private bizPropertiesCount = 0;
  private readonly seenSmsIds = new Set<string>();
  private readonly recentEvents: HttpV3CallbackEventRecord[] = [];
  private readonly activeSockets = new Set<net.Socket>();
  private readonly hooks: HttpV3CallbackReceiverHooks;

  constructor(hooks: HttpV3CallbackReceiverHooks = {}) {
    this.hooks = hooks;
  }

  private resolveDisplayHost(): string {
    const pub = (this.config.publicHost || '').trim();
    if (pub) return pub.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (this.config.listenHost === '0.0.0.0' || this.config.listenHost === '::') {
      return '127.0.0.1';
    }
    return this.config.listenHost || '127.0.0.1';
  }

  getStatus(): HttpV3CallbackReceiverStatus {
    const port = this.actualPort || this.config.listenPort;
    const displayHost = this.resolveDisplayHost();
    const base =
      displayHost.includes(':') ? `http://${displayHost}` : `http://${displayHost}:${port}`;
    return {
      running: Boolean(this.server),
      config: { ...this.config },
      actualPort: this.actualPort,
      reportUrl: `${base}/callback/report`,
      moUrl: `${base}/callback/mo`,
      totalRequests: this.totalRequests,
      totalReportItems: this.totalReportItems,
      totalMoItems: this.totalMoItems,
      signPassed: this.signPassed,
      signFailed: this.signFailed,
      duplicateSmsIds: this.duplicateSmsIds,
      bizPropertiesCount: this.bizPropertiesCount,
      recentEvents: this.recentEvents.slice(),
      activeTcpConnections: this.activeSockets.size,
      lastError: this.lastError,
    };
  }

  resetStats(): HttpV3CallbackReceiverStatus {
    this.totalRequests = 0;
    this.totalReportItems = 0;
    this.totalMoItems = 0;
    this.signPassed = 0;
    this.signFailed = 0;
    this.duplicateSmsIds = 0;
    this.bizPropertiesCount = 0;
    this.seenSmsIds.clear();
    this.recentEvents.length = 0;
    this.lastError = undefined;
    return this.getStatus();
  }

  async start(patch?: Partial<HttpV3CallbackReceiverConfig>): Promise<HttpV3CallbackReceiverStatus> {
    const nextCfg: HttpV3CallbackReceiverConfig = {
      ...this.config,
      ...(patch ?? {}),
      listenHost: (patch?.listenHost ?? this.config.listenHost ?? '0.0.0.0').trim() || '0.0.0.0',
      listenPort: Number(patch?.listenPort ?? this.config.listenPort ?? 9090),
      verifySign: Boolean(patch?.verifySign ?? this.config.verifySign),
      strictTimestamp: patch?.strictTimestamp ?? this.config.strictTimestamp ?? true,
    };

    const needRestart =
      Boolean(this.server) &&
      (nextCfg.listenHost !== this.config.listenHost ||
        nextCfg.listenPort !== this.config.listenPort);

    this.config = nextCfg;
    if (this.server && !needRestart) {
      return this.getStatus();
    }
    if (needRestart) {
      await this.stop();
    }

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handleRequest(req, res));
      srv.keepAliveTimeout = 60_000;
      srv.headersTimeout = 65_000;
      srv.maxRequestsPerSocket = 0;
      srv.on('connection', (sock) => {
        sock.setNoDelay(true);
        this.activeSockets.add(sock);
        sock.once('close', () => {
          this.activeSockets.delete(sock);
        });
      });
      const onStartErr = (err: Error) => {
        this.lastError = err.message;
        reject(err);
      };
      srv.once('error', onStartErr);
      srv.listen({ port: this.config.listenPort, host: this.config.listenHost, backlog: 4096 }, () => {
        srv.off('error', onStartErr);
        srv.on('error', (err) => {
          this.lastError = err.message;
        });
        const addr = srv.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.config.listenPort;
        this.server = srv;
        this.lastError = undefined;
        resolve();
      });
    });

    return this.getStatus();
  }

  async stop(): Promise<HttpV3CallbackReceiverStatus> {
    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.actualPort = 0;
      this.activeSockets.clear();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    return this.getStatus();
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reqPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && reqPath === '/health') {
      const body = Buffer.from(
        JSON.stringify({ ok: true, service: 'http-v3-callback-receiver', port: this.actualPort }),
        'utf8'
      );
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=UTF-8',
        'Content-Length': body.length,
      });
      res.end(body);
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

        const appKey = String(req.headers.appkey ?? '').trim();
        const timestamp = String(req.headers.timestamp ?? '').trim();
        const sign = String(req.headers.sign ?? '').trim();
        const authHeaders: Record<string, string> = {};
        if (appKey) authHeaders.appKey = appKey;
        if (timestamp) authHeaders.timestamp = timestamp;
        if (sign) authHeaders.sign = sign;

        let signVerified: boolean | undefined;
        let signFormatMatched: HttpV3SignFormat | undefined;
        let signError: string | undefined;

        if (this.config.verifySign) {
          const expectedKey = (this.config.appKey || '').trim();
          const expectedSecret = this.config.appSecret || '';
          const tsMs = parseHttpV3Timestamp(timestamp);
          if (expectedKey && appKey !== expectedKey) {
            signVerified = false;
            signError = `appKey 不匹配 (收到=${appKey || '(空)'}, 期望=${expectedKey})`;
          } else if (
            tsMs === null ||
            (this.config.strictTimestamp !== false && Math.abs(Date.now() - tsMs) > 30_000)
          ) {
            signVerified = false;
            signError = `时间戳无效或超出 30s 窗口 (${timestamp || '(空)'})`;
          } else {
            const v = verifyHttpV3Sign(appKey, timestamp, sign, expectedSecret);
            if (v.valid) {
              signVerified = true;
              signFormatMatched = v.matchedFormat;
            } else {
              signVerified = false;
              signError = 'HMAC-SHA1 签名校验失败';
            }
          }
          if (signVerified) this.signPassed++;
          else this.signFailed++;
        }

        this.totalRequests++;
        let dupInReq = 0;
        const bizPropsSamples: string[] = [];

        if (isMo) {
          this.totalMoItems += items.length;
          this.hooks.onPacket?.({
            protocol: 'http_v3',
            direction: 'inbound',
            source: 'client',
            channelName: '常驻回调接收器',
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
          for (const item of items) {
            const content = String(item.content ?? '');
            this.hooks.onDeliver?.({
              protocol: 'http_v3',
              channelId: 'http-v3-callback-receiver',
              msgId: String(
                item.msgId ?? `v3-mo-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`
              ),
              srcPhone: String(item.phoneNumber ?? ''),
              destId: String(item.smsUpExtendCode ?? ''),
              msgFmt: 8,
              tpUdhi: 0,
              text: content,
              rawPayload: Buffer.from(content, 'utf8'),
            });
          }
        } else {
          this.totalReportItems += items.length;
          this.hooks.onPacket?.({
            protocol: 'http_v3',
            direction: 'inbound',
            source: 'client',
            channelName: '常驻回调接收器',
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
          for (const item of items) {
            const smsId = String(item.smsId ?? '').trim();
            if (smsId) {
              if (this.seenSmsIds.has(smsId)) {
                dupInReq++;
                this.duplicateSmsIds++;
              } else {
                if (this.seenSmsIds.size >= MAX_SEEN_SMS_IDS) {
                  const first = this.seenSmsIds.keys().next().value;
                  if (first !== undefined) this.seenSmsIds.delete(first);
                }
                this.seenSmsIds.add(smsId);
              }
            }
            if (typeof item.bizProperties === 'string' && item.bizProperties.trim()) {
              this.bizPropertiesCount++;
              if (bizPropsSamples.length < 3) bizPropsSamples.push(item.bizProperties.trim());
            }
            const statCode = String(item.code ?? 'DELIVRD').toUpperCase();
            this.hooks.onReport?.({
              protocol: 'http_v3',
              channelId: 'http-v3-callback-receiver',
              msgId: smsId,
              destPhone: String(item.phoneNumber ?? ''),
              srcId: String(item.smsUpExtendCode ?? ''),
              stat: statCode,
              errCode: statCode === 'DELIVRD' ? 0 : 1,
              isDelivered: statCode === 'DELIVRD',
              submitTime: typeof item.submitTime === 'string' ? item.submitTime : undefined,
              doneTime: typeof item.reportTime === 'string' ? item.reportTime : undefined,
            });
          }
        }

        const record: HttpV3CallbackEventRecord = {
          id: `cb-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          receivedAt: new Date().toISOString(),
          kind: isMo ? 'mo' : 'report',
          path: reqPath,
          remoteIp: normalizeRemoteIp(req.socket.remoteAddress),
          itemCount: items.length,
          signVerified,
          signFormatMatched,
          signError,
          duplicateSmsIds: dupInReq,
          bizPropertiesSamples: bizPropsSamples,
          headers: authHeaders,
          items: items.slice(0, 10),
        };
        this.recentEvents.unshift(record);
        if (this.recentEvents.length > MAX_RECENT_EVENTS) {
          this.recentEvents.length = MAX_RECENT_EVENTS;
        }

        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': SUCCESS_BUF.length,
        });
        res.end(SUCCESS_BUF);
      } catch {
        res.writeHead(400, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': FAIL_BUF.length,
        });
        res.end(FAIL_BUF);
      }
    });
  }
}
