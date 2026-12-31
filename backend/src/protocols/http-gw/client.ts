import http from 'node:http';
import https from 'node:https';
import { parseUdh, type ChannelConfig } from '@sms-lab/shared';
import { decodeSmsBody, SequenceGenerator } from '../codec-helper.js';
import {
  callbackListener,
  messageKey,
  composeSrcId,
  normalizeDestPhone,
  WaiterQueue,
  type DeliveryReportEvent,
  type ISmsClient,
  type MoDeliverEvent,
  type RawPacketEvent,
  type SubmitAck,
  type SubmitSegmentInput,
} from '../common.js';
import { encodeHttpGwPacket, HTTP_GW_CMD } from './codec.js';

import {timings} from '../../studio/network.js'
import {translate,encodeForm} from '../../studio/wire.js'
interface CallbackListeners {
  profile?:ChannelConfig['wireProfile'];
  channelId: string;
  onReport?: (e: DeliveryReportEvent) => void;
  onDeliver?: (e: MoDeliverEvent) => void;
  onPacket?: (e: RawPacketEvent) => void;
}

class SharedHttpCallbackServer {
  private server: http.Server | null = null;
  private starting: Promise<void> | null = null;
  private refCount = 0;
  private actualPort = 0;
  private readonly listeners = new Set<CallbackListeners>();
  private readonly msgOwners = new Map<string, (e: DeliveryReportEvent) => void>();

  registerOwner(msgId: string, fn: (e: DeliveryReportEvent) => void): void {
    if (this.msgOwners.size > 200_000) {
      const first = this.msgOwners.keys().next().value;
      if (first !== undefined) this.msgOwners.delete(first);
    }
    this.msgOwners.set(msgId, fn);
  }

  addListeners(l: CallbackListeners): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  getUrl(): string {
    return `http://127.0.0.1:${this.actualPort}/callback`;
  }

  async retain(): Promise<void> {
    this.refCount++;
    if (this.server) return;
    this.starting ??= this.listen().finally(() => { this.starting = null; });
    try {
      await this.starting;
    } catch (err) {
      this.refCount--;
      throw err;
    }
  }

  private listen(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          try {
            const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
              string,
              unknown
            >;
            const first = callbackListener(this.listeners, req.url ?? '/');
            if (!first) {
              res.writeHead(404);
              res.end();
              return;
            }
            const payload=translate(raw,first.profile?.callback,true)
            if(first.profile && (payload.type==='mo'?!payload.srcPhone:!payload.msgId||!payload.stat))throw Error('回调缺字段')
            if (payload.type === 'mo') {
              const evt: MoDeliverEvent = {
                protocol: 'http_gw',
                channelId: '',
                msgId: String(payload.msgId ?? `http-mo-${Date.now()}`),
                srcPhone: String(payload.srcPhone ?? ''),
                destId: String(payload.destId ?? ''),
                msgFmt: Number(payload.msgFmt ?? 8),
                tpUdhi: 0,
                text: String(payload.content ?? ''),
                rawPayload: Buffer.from(String(payload.content ?? ''), 'utf8'),
              };
              first?.onDeliver?.(evt);
              first?.onPacket?.({
                protocol: 'http_gw',
                direction: 'inbound',
                source: 'client',
                frame: encodeHttpGwPacket({
                  cmd: HTTP_GW_CMD.MO_CALLBACK,
                  commandName: 'HTTP_MO_CALLBACK',
                  seq: 0,
                  method: 'POST',
                  path: '/callback',
                  body: payload,
                }),
              });
            } else {
              const msgId = String(payload.msgId ?? '');
              const stat = String(payload.stat ?? 'DELIVRD');
              const evt: DeliveryReportEvent = {
                protocol: 'http_gw',
                channelId: '',
                msgId,
                destPhone: String(payload.phone ?? ''),
                srcId: String(payload.spId ?? ''),
                stat,
                errCode: Number(payload.errCode ?? (stat === 'DELIVRD' ? 0 : 1)),
                isDelivered: stat.toUpperCase() === 'DELIVRD',
              };
              const key = messageKey(first.channelId, msgId);
              const owner = this.msgOwners.get(key);
              if (owner) {
                this.msgOwners.delete(key);
                owner(evt);
              } else {
                first?.onReport?.(evt);
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(first.profile?.ack??'{"ok":true}');
          } catch {
            res.writeHead(400);
            res.end('{"ok":false}');
          }
        });
      });
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : 0;
        this.server = srv;
        resolve();
      });
    });
  }

  async release(): Promise<void> {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0 && this.server) {
      const srv = this.server;
      this.server = null;
      this.actualPort = 0;
      this.msgOwners.clear();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

const sharedCallback = new SharedHttpCallbackServer();

export class HttpGwClient implements ISmsClient {
  readonly protocol = 'http_gw' as const;
  readonly channelId: string;
  private readonly config: ChannelConfig;
  private readonly seqGen = new SequenceGenerator();
  private readonly agent: http.Agent;
  private connected = false;
  private inFlight = 0;
  private readonly windowWaiters = new WaiterQueue();
  private removeCb: (() => void) | null = null;
  private callbackUrl = '';

  onReport?: (event: DeliveryReportEvent) => void;
  onDeliver?: (event: MoDeliverEvent) => void;
  onPacket?: (event: RawPacketEvent) => void;
  onClose?: (err?: Error) => void;

  constructor(config: ChannelConfig) {
    this.config = config;
    this.channelId = config.id;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(8, config.windowSize || 32) });
  }

  isConnected(): boolean {
    return this.connected;
  }

  getInFlight(): number {
    return this.inFlight;
  }

  getWindowSize(): number {
    return Math.max(1, this.config.windowSize || 32);
  }

  private emitPacket(direction: 'outbound' | 'inbound', frame: Buffer): void {
    if (!this.onPacket) return;
    this.onPacket({
      protocol: 'http_gw',
      channelId: this.channelId,
      channelName: this.config.name,
      direction,
      source: 'client',
      frame,
    });
  }

  private httpRequest(
    method: 'GET' | 'POST',
    reqPath: string,
    bodyObj?: Record<string, unknown>
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const profile=reqPath==='/sms/auth'?undefined:this.config.wireProfile
      const form=profile?.format==='form'
      const payload = bodyObj ? (form?encodeForm:JSON.stringify)(translate(bodyObj,profile?.request)) : undefined;
      const isHttps = this.config.port === 443;
      const mod = isHttps ? https : http;
      const req = mod.request(
        {
          hostname: this.config.host,
          port: this.config.port,
          path: reqPath,
          method,
          agent: isHttps ? undefined : this.agent,
          timeout: 10_000,
          headers: payload
            ? {
                'Content-Type': form?'application/x-www-form-urlencoded':'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = { raw };
            }
            resolve({ statusCode: res.statusCode ?? 0, body: parsed });
          });
        }
      );
      timings(req,this.channelId)
      req.on('timeout', () => {
        req.destroy(new Error('HTTP GW request timeout'));
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async connect(): Promise<void> {
    if (this.config.httpCallbackUrl) {
      this.callbackUrl = this.config.httpCallbackUrl;
    } else {
      await sharedCallback.retain();
      this.callbackUrl = sharedCallback.getUrl() + '?channel=' + encodeURIComponent(this.channelId);
      this.removeCb = sharedCallback.addListeners({
        profile:this.config.wireProfile,
        channelId: this.channelId,
        onReport: (e) => this.onReport?.({ ...e, channelId: this.channelId }),
        onDeliver: (e) => this.onDeliver?.({ ...e, channelId: this.channelId }),
        onPacket: (e) =>
          this.onPacket?.({ ...e, channelId: this.channelId, channelName: this.config.name }),
      });
    }

    if(this.config.wireProfile?.skipAuth){this.connected=true;return}
    const seq = this.seqGen.next();
    const authPayload = {
      account: this.config.account,
      password: this.config.password,
      callbackUrl: this.callbackUrl,
    };
    this.emitPacket(
      'outbound',
      encodeHttpGwPacket({
        cmd: HTTP_GW_CMD.AUTH_REQ,
        commandName: 'HTTP_AUTH_REQ',
        seq,
        method: 'POST',
        path: '/sms/auth',
        body: { account: this.config.account, callbackUrl: this.callbackUrl },
      })
    );
    try {
      const res = await this.httpRequest('POST', '/sms/auth', authPayload);
      this.emitPacket(
        'inbound',
        encodeHttpGwPacket({
          cmd: HTTP_GW_CMD.AUTH_RESP,
          commandName: 'HTTP_AUTH_RESP',
          seq,
          statusCode: res.statusCode,
          body: res.body,
        })
      );
      if (res.statusCode >= 400 || (res.body.code !== undefined && Number(res.body.code) !== 0)) {
        throw new Error(
          `HTTP 网关鉴权失败 (HTTP ${res.statusCode}, code=${res.body.code ?? 'err'}): ${res.body.message ?? ''}`
        );
      }
      this.connected = true;
    } catch (err) {
      await this.releaseCallback();
      throw err;
    }
  }

  private async releaseCallback(): Promise<void> {
    if (this.removeCb) {
      this.removeCb();
      this.removeCb = null;
      await sharedCallback.release();
    }
  }

  async submit(input: SubmitSegmentInput): Promise<SubmitAck> {
    if (!this.connected) throw new Error('HTTP 网关通道未连接');
    const win = this.getWindowSize();
    while (this.inFlight >= win) {
      await new Promise<void>((r) => this.windowWaiters.push(r));
    }
    this.inFlight++;
    const seq = this.seqGen.next();
    const t0 = performance.now();
    const sendPath = this.config.httpSendPath || '/sms/send';
    const dest = normalizeDestPhone(
      (input.destPhones && input.destPhones[0]) || input.destPhone,
      this.config.autoPrefix86
    );
    const src = composeSrcId(input.srcId || this.config.spId, this.config.extCode);
    const payloadBuf = Buffer.from(input.payloadBytes);
    const rawBytes = new Uint8Array(payloadBuf);
    const parsedUdh = input.tpUdhi === 1 ? parseUdh(rawBytes) : null;
    const text = decodeSmsBody(parsedUdh ? parsedUdh.bodyBytes : rawBytes, input.msgFmt);

    const reqBody = {
      account: this.config.account,
      password: this.config.password,
      spId: src,
      serviceId: input.serviceId || this.config.serviceId,
      phone: dest,
      phones: input.destPhones,
      content: text,
      msgFmt: input.msgFmt,
      tpUdhi: input.tpUdhi,
      pkTotal: input.pkTotal,
      pkNumber: input.pkNumber,
      payloadHex: payloadBuf.toString('hex'),
      callbackUrl: this.callbackUrl,
    };

    this.emitPacket(
      'outbound',
      encodeHttpGwPacket({
        cmd: HTTP_GW_CMD.SEND_REQ,
        commandName: 'HTTP_SMS_SEND',
        seq,
        method: 'POST',
        path: sendPath,
        body: { phone: dest, spId: src, pkNumber: input.pkNumber, pkTotal: input.pkTotal, content: text },
      })
    );

    try {
      const res = await this.httpRequest('POST', sendPath, reqBody);
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      const profile=this.config.wireProfile
      if(profile)res.body=translate(res.body,profile.response,true)
      const code = profile?(res.statusCode>=200&&res.statusCode<300&&res.body.code!=null&&String(res.body.code)===profile.success&&res.body.msgId?0:1):res.body.code !== undefined ? Number(res.body.code) : res.statusCode >= 400 ? res.statusCode : 0;
      const msgId = String(res.body.msgId ?? '');
      if (code === 0 && msgId && this.onReport) {
        const cb = this.onReport;
        sharedCallback.registerOwner(messageKey(this.channelId, msgId), (e) => cb({ ...e, channelId: this.channelId }));
      }
      this.emitPacket(
        'inbound',
        encodeHttpGwPacket({
          cmd: HTTP_GW_CMD.SEND_RESP,
          commandName: 'HTTP_SMS_SEND_RESP',
          seq,
          statusCode: res.statusCode,
          body: res.body,
        })
      );
      return {
        sequenceId: seq,
        msgId,
        result: code,
        resultMessage: String(res.body.message ?? (code === 0 ? 'OK' : `HTTP_${code}`)),
        latencyMs,
      };
    } finally {
      this.inFlight--;
      const next = this.windowWaiters.shift();
      if (next) next();
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.agent.destroy();
    this.windowWaiters.drain();
    await this.releaseCallback();
  }
}
