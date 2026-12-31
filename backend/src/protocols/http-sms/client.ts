import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isSmsHttp, SMS_HTTP, type ChannelConfig, type SmsHttpProtocol } from '@sms-lab/shared';
import { decodeSmsBody, SequenceGenerator } from '../codec-helper.js';
import { normalizeDestPhone, WaiterQueue, type ISmsClient, type SubmitSegmentInput, type SubmitAck } from '../common.js';
import { encodeHttpGwPacket, HTTP_GW_CMD } from '../http-gw/codec.js';
import { receiptPhone } from '../../engine/receipt-events.js';
import { decodePush } from './push.js';
import { parseJson, parseReply, sendPath, type Fields } from './codec.js';

type Owner = {
  handler: WeakRef<NonNullable<ISmsClient['onReport']>>;
  phones: Set<string>;
  client: SmsHttpClient;
  msgId: string;
  seen: Set<string>;
};
const receivers = new Map<string, Receiver>();
const MAX_IDS = 200000;

function boundedSet<T>(map: Map<string, T>, key: string, value: T, cap: number) {
  if (map.size >= cap) map.delete(map.keys().next().value!);
  map.set(key, value);
}

// One receiver per channel, even when multiple HTTP connections and an idle
// channel pool coexist. Never let a second worker pull the same account's events.
class CommitError extends Error {}
class Receiver {
  readonly clients = new Set<SmsHttpClient>();
  readonly ready: Promise<void>;
  private server?: http.Server;
  private timer?: NodeJS.Timeout;
  private readonly owners = new Map<string, Owner>();
  private readonly early = new Map<string, Fields[]>();
  private readonly agent: http.Agent;
  private closed = false;

  constructor(readonly config: ChannelConfig, readonly protocol: SmsHttpProtocol) {
    this.agent = agentFor(config, 2);
    this.ready = this.start();
  }

  private async start() {
    // No login endpoint exists. Probe the path without submitting or consuming events.
    const probe = await request(this.config, this.agent, sendPath(this.protocol, this.config.httpSendPath));
    if (![200, 204, 400, 405].includes(probe.status)) throw Error('HTTP 接口探测失败 ' + probe.status);
    if (this.closed) return;
    if (this.config.httpCallbackPort) {
      const srv = http.createServer((req, res) => this.callback(req, res));
      this.server = srv;
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(this.config.httpCallbackPort, this.config.httpCallbackHost || '127.0.0.1', resolve);
      });
    } else {
      this.schedule(20);
    }
  }

  private schedule(ms: number) {
    if (!this.closed) this.timer = setTimeout(() => void this.poll(), ms);
  }

  private async poll() {
    const client = [...this.clients].find(c => c.onReport || c.onDeliver);
    if (!client) return this.schedule(250);
    const plain = this.protocol === 'http_plain';
    const path = sendPath(this.protocol, this.config.httpSendPath);
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    const fields: Fields = plain ? { ...client.credentials(), maxcnt: '1000' } : { ...client.credentials(), fs: '1000' };
    let full = false;
    let failed = false;
    await Promise.all((plain ? ['rpt.php', 'mo.php'] : ['mo.php']).map(async file => {
      try {
        const res = await request(this.config, this.agent, dir + file, fields);
        if (this.closed) return;
        const json = parseJson(res.body);
        if (res.status !== 200 || json?.success !== true || !Array.isArray(json.data)) {
          throw Error('拉取失败 ' + String(json?.errcode ?? json?.r ?? res.status));
        }
        if (json.data.length >= 1000) full = true;
        await this.receive(json);
      } catch (err) {
        failed = true;
        if (!this.closed) client.packet('inbound', 'POLL_ERROR', HTTP_GW_CMD.REPORT_CALLBACK,
          { endpoint: file, message: err instanceof SyntaxError ? '响应格式错误' : String(err) });
      }
    }));
    this.schedule(failed ? 1500 : full ? 1 : 150);
  }

  private callback(req: http.IncomingMessage, res: http.ServerResponse) {
    const path = req.url?.split('?')[0];
    const endpoint = SMS_HTTP[this.protocol].callback;
    if ((req.method !== 'POST' && req.method !== 'GET') || path !== endpoint) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('error', () => res.destroy());
    req.on('data', (c: Buffer) => {
      bytes += c.length;
      if (bytes <= 2 * 1024 * 1024) chunks.push(c);
      else if (!res.writableEnded) res.writeHead(413).end();
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const query = req.url?.slice(endpoint.length + 1) ?? '';
        const data = decodePush(this.protocol, query, raw);
        await this.receive(data, true);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('0');
      } catch (error) {
        res.writeHead(error instanceof CommitError ? 503 : 400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('1');
      }
    });
  }

  private async receive(payload: unknown, push = false) {
    const data = (payload as { data?: unknown })?.data ?? payload;
    const rows = Array.isArray(data) ? data : [data];
    if ((push && !rows.length) || rows.length > 1000) throw Error('推送批次过大');
    const plain = this.protocol === 'http_plain';
    const events: Fields[] = rows.map(row => {
      if (!row || typeof row !== 'object') throw Error('无效事件');
      const fields: Fields = Object.create(null);
      for (const key of ['op', 'id', 'phone', 'sa', 'extra', 'da', 'stat', 'su', 'rp', 'idx', 'di',
        'rcvtime', 'rpttime', 'sd', 'dd', 'sm', 'cont', 'ex', 'serialno', 'time', 'dc', 'stlst', 'chnlno']) {
        if (typeof row[key] === 'string' || typeof row[key] === 'number') fields[key] = String(row[key]);
      }
      const src = plain ? fields.phone : fields.sa;
      if (!src || src.length > 32) throw Error('缺少号码');
      if (fields.op === 'dr') {
        if (!fields.id || !(plain ? fields.stat : fields.su)) throw Error('状态不完整');
      } else if (fields.op === 'mo') {
        if (!(plain ? fields.cont : fields.sm)) throw Error('上行不完整');
        if (!plain && (push ? fields.dc === '8' || (!fields.dc && this.config.httpTechownMoHex)
                            : this.config.httpTechownMoHex)) {
          if (!/^(?:[0-9a-f]{4})+$/i.test(fields.sm)) throw Error('上行编码错误');
          fields.sm = new TextDecoder('utf-16be', { fatal: true }).decode(Buffer.from(fields.sm, 'hex'));
        }
      } else throw Error('未知事件');
      return fields;
    });
    const receiver = [...this.clients].find(c=>c.persistReports);
    const reports=events.filter(row=>row.op==='dr');
    if(receiver && reports.length) {
      try { await receiver.persistReports!(reports.map(row=>this.event(row,row.id))); }
      catch { throw new CommitError('回执写入失败'); }
    }
    for (const row of events) {
      const owner = row.op === 'dr' ? this.owners.get(row.id) : undefined;
      const client = owner && this.clients.has(owner.client) ? owner.client :
        [...this.clients].find(c => c.onDeliver || c.onReport || c.onReceipt || c.persistReports);
      if (!client) {
        if (push && !(receiver && row.op==='dr')) throw Error('接收通道未就绪');
        continue;
      }
      const mo = row.op === 'mo';
      client.packet('inbound', mo ? 'MO' : 'DR', mo ? HTTP_GW_CMD.MO_CALLBACK : HTTP_GW_CMD.REPORT_CALLBACK, row);
      if (mo) {
        const text = plain ? row.cont : row.sm;
        if (push && !client.onDeliver) throw Error('上行接收未就绪');
        await client.onDeliver?.({
          protocol: this.protocol, channelId: this.config.id, msgId: row.id || randomUUID(),
          srcPhone: plain ? row.phone : row.sa, destId: (plain ? row.extra : row.da) || '',
          msgFmt: 8, tpUdhi: 0, text, rawPayload: Buffer.from(text, 'utf16le').swap16(),
        });
        continue;
      }
      if (!receiver) await client.onReceipt?.(this.event(row, row.id));
      if (owner && this.clients.has(owner.client) && owner.client.onReport === owner.handler.deref()) {
        this.report(row, owner);
      } else if ([...this.clients].some(c => c.externalOwner || c.getInFlight() > 0)) {
        // A fast gateway can push before the MT response arrives.
        const list = this.early.get(row.id) ?? [];
        if (list.length < 1000) list.push(row);
        boundedSet(this.early, row.id, list, 2048);
      }
    }
  }

  private event(row: Fields, messageId: string): Parameters<NonNullable<ISmsClient['onReport']>>[0] {
    const plain = this.protocol === 'http_plain';
    const stat = (plain ? row.stat : row.su).toUpperCase();
    const phone = plain ? row.phone : row.sa;
    return {
      protocol: this.protocol, channelId: this.config.id, msgId: messageId, smsId: row.id,
      destPhone: phone, srcId: (plain ? row.extra : row.da) || '', stat,
      errCode: Number(row.rp ?? (stat === 'DELIVRD' ? 0 : 1)),
      isDelivered: stat === 'DELIVRD' && (!row.rp || Number(row.rp) === 0),
      submitTime: plain ? row.rcvtime : row.sd, doneTime: plain ? row.rpttime : row.dd,
    };
  }

  private report(row: Fields, owner: Owner) {
    const event = this.event(row, owner.msgId);
    const key = JSON.stringify([row.id, receiptPhone(event.destPhone)]);
    if (!owner.phones.has(key) || owner.client.onReport !== owner.handler.deref()) return;
    event.isDuplicate = owner.seen.has(key);
    owner.seen.add(key);
    owner.client.onReport?.(event);
  }

  register(client: SmsHttpClient, ids: string[], targets: NonNullable<SubmitAck['receiptTargets']>) {
    const phones = new Set(targets.map(t => JSON.stringify([t.id, receiptPhone(t.phone)])));
    // Idle pooled connections must not pin the finished run's metrics and callbacks.
    if (!client.onReport) return;
    const owner: Owner = { client, handler: new WeakRef(client.onReport), phones, msgId: ids[0], seen: new Set() };
    for (const id of ids) {
      boundedSet(this.owners, id, owner, MAX_IDS);
      const rows = this.early.get(id);
      if (rows) {
        this.early.delete(id);
        setImmediate(() => {
          if (!this.closed && this.clients.has(client)) for (const row of rows) this.report(row, owner);
        });
      }
    }
  }

  async release(client: SmsHttpClient) {
    this.clients.delete(client);
    if (this.clients.size) return;
    this.closed = true;
    receivers.delete(this.config.id);
    clearTimeout(this.timer);
    this.agent.destroy();
    this.early.clear();
    this.owners.clear();
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
    }
  }
}

function agentFor(cfg: ChannelConfig, maxSockets: number) {
  const Agent = cfg.port === 443 ? https.Agent : http.Agent;
  return new Agent({ keepAlive: true, maxSockets });
}

import {timings} from '../../studio/network.js'
function request(cfg: ChannelConfig, agent: http.Agent, path: string, fields?: Fields) {
  const json = path.endsWith('/SmsJson.php');
  const body = !fields ? '' : json ? JSON.stringify(fields) : new URLSearchParams(fields).toString();
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = (cfg.port === 443 ? https : http).request({
      hostname: cfg.host, port: cfg.port, path, agent, method: fields ? 'POST' : 'HEAD',
      headers: fields ? {
        'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      } : undefined,
    }, res => {
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (c: Buffer) => {
        length += c.length;
        if (length > 8 * 1024 * 1024) res.destroy(Error('HTTP 响应过大'));
        else chunks.push(c);
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    timings(req,cfg.id);
    req.setTimeout(10000, () => req.destroy(Error('HTTP 请求超时')));
    req.end(body);
  });
}

export class SmsHttpClient implements ISmsClient {
  readonly protocol: SmsHttpProtocol;
  readonly channelId: string;
  readonly agent: http.Agent;
  private receiver?: Receiver;
  private connected = false;
  private inFlight = 0;
  private readonly waiters = new WaiterQueue();
  private readonly seq = new SequenceGenerator();
  persistReports?: ISmsClient['persistReports'];
  externalOwner=false;
  sendOnly=false;
  registerTargets(targets:NonNullable<SubmitAck['receiptTargets']>) {
    this.receiver?.register(this,targets.map(t=>t.id),targets);
  }
  onReceipt?: ISmsClient['onReceipt'];
  onReport?: ISmsClient['onReport'];
  onDeliver?: ISmsClient['onDeliver'];
  onPacket?: ISmsClient['onPacket'];
  onClose?: ISmsClient['onClose'];

  constructor(readonly config: ChannelConfig) {
    if (!isSmsHttp(config.protocol)) throw Error('非 Plain / Techown 通道');
    this.protocol = config.protocol;
    this.channelId = config.id;
    this.agent = agentFor(config, this.getWindowSize());
  }

  getSocketStats() {
    const size=(b:Record<string,readonly unknown[]|undefined>)=>
      Object.values(b).reduce((n,list)=>n+(list?.length ?? 0),0);
    return {activeSockets:size(this.agent.sockets),freeSockets:size(this.agent.freeSockets),
      queuedRequests:size(this.agent.requests),maxSockets:this.agent.maxSockets};
  }

  isConnected() { return this.connected; }
  getInFlight() { return this.inFlight; }
  getWindowSize() { return Math.max(1, this.config.windowSize || 32); }
  credentials(): Fields {
    const { account, password } = this.config;
    return this.protocol === 'http_plain' ? { acctno: account, passwd: password } : { un: account, pw: password };
  }

  packet(direction: 'inbound' | 'outbound', name: string, cmd: number,
    body: Record<string, unknown>, seq = 0, path?: string, statusCode?: number) {
    this.onPacket?.({ protocol: this.protocol, channelId: this.channelId, channelName: this.config.name,
      source: 'client', direction, frame: encodeHttpGwPacket({
        cmd, commandName: this.protocol.toUpperCase() + '_' + name, seq, path, statusCode, body,
      }) });
  }

  async connect() {
    if (this.connected) return;
    if(this.sendOnly){ this.connected=true; return; }
    let receiver = receivers.get(this.channelId);
    if (!receiver) {
      receiver = new Receiver(this.config, this.protocol);
      receivers.set(this.channelId, receiver);
    } else if (receiver.protocol !== this.protocol || receiver.config.account !== this.config.account ||
        receiver.config.host !== this.config.host || receiver.config.port !== this.config.port ||
        receiver.config.password !== this.config.password || receiver.config.httpSendPath !== this.config.httpSendPath ||
        receiver.config.httpCallbackHost !== this.config.httpCallbackHost ||
        receiver.config.httpTechownMoHex !== this.config.httpTechownMoHex ||
        receiver.config.httpCallbackPort !== this.config.httpCallbackPort) {
      throw Error('通道接收配置已变化，请先关闭旧连接');
    }
    this.receiver = receiver;
    receiver.clients.add(this);
    try {
      await receiver.ready;
      this.connected = this.receiver === receiver;
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  async submit(input: SubmitSegmentInput): Promise<SubmitAck> {
    while (this.connected && this.inFlight >= this.getWindowSize()) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    if (!this.connected) throw Error('HTTP 通道未连接');
    this.inFlight++;
    const seq = this.seq.next();
    const start = performance.now();
    try {
      const cfg = this.config;
      const phones = (input.destPhones?.length ? input.destPhones : [input.destPhone])
        .map(p => normalizeDestPhone(p, cfg.autoPrefix86));
      const content = input.rawText ?? decodeSmsBody(input.payloadBytes, input.msgFmt);
      if (phones.length > 1000 || Buffer.byteLength(content) > 10240) throw Error('号码超过 1000 个或正文超过 10240 字节');
      const ext = cfg.extCode || '';
      const serial = input.customRequestId || randomUUID();
      const fields: Fields = this.protocol === 'http_plain'
        ? { mobile: phones.join(','), msg: content, needstat: '1', extrano: ext, product: input.serviceId, serialno: serial }
        : { da: phones.join(';'), sm: content, rd: '1', sa: ext, ex: serial, dc: '15', tf: '3', rf: '2' };
      const path = sendPath(this.protocol, cfg.httpSendPath);
      this.packet('outbound', 'SUBMIT', HTTP_GW_CMD.SEND_REQ, fields, seq, path);
      const res = await request(cfg, this.agent, path, { ...fields, ...this.credentials() });
      let parsed;
      try { parsed = parseReply(this.protocol, res.status, res.body); }
      catch { throw Error('未识别的 HTTP 提交响应'); }
      const { ids, code } = parsed;
      const returned = code ? 0 : this.protocol === 'http_plain' ? ids.length : phones.length;
      const mobiles = 'mobiles' in parsed ? parsed.mobiles as string[] : [];
      const receiptTargets = code ? [] : this.protocol === 'http_plain'
        ? ids.map((id, i) => ({ id, phone: mobiles[i] || phones[i] }))
        : phones.map(phone => ({ id: ids[0], phone }));
      if (!code && this.onReport) this.receiver?.register(this, ids, receiptTargets);
      this.packet('inbound', 'SUBMIT_RESP', HTTP_GW_CMD.SEND_RESP, { code, ids, returned }, seq, path, res.status);
      return {
        sequenceId: seq, msgId: ids[0] ?? '', result: code, returnedSmsCount: returned, receiptTargets,
        resultMessage: code ? '提交失败 ' + code : returned < phones.length ? '部分受理 ' + returned + '/' + phones.length : 'OK',
        latencyMs: performance.now() - start,
      };
    } finally {
      this.inFlight--;
      this.waiters.shift()?.();
    }
  }

  async disconnect() {
    this.connected = false;
    this.waiters.drain();
    this.agent.destroy();
    const receiver = this.receiver;
    this.receiver = undefined;
    await receiver?.release(this);
  }
}
