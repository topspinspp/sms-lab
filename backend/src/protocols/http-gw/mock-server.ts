import {translate} from '../../studio/wire.js'
import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import {
  isSmsHttp, isPhoneNumber, type SmsHttpProtocol,
  LongSmsReassembler,
  type EncodingMode,
  type MockGatewayConfig,
  type MockInboxItem,
  type StubAccountRuntimeStats,
  type StubSessionInfo,
  type UdhMode,
} from '@sms-lab/shared';
import { PushJournal, type PushItem } from '../http-sms/journal.js';
import { SmsOutbox } from '../http-sms/outbox.js';
import { moRow, parseRequest, readSubmission, reportRow, submitReply, timestamp,
  type EventRow, type Reply, type Submission } from '../http-sms/codec.js';
import type { StubDecision } from '../../mock/stub-engine.js';
import { DelayWheel } from '../../mock/delay-wheel.js';
import { ReportRespLatencyTracker } from '../../mock/report-resp-tracker.js';
import { normalizeRemoteIp, type StubEngine } from '../../mock/stub-engine.js';
import { buildMockInboxItem } from '../codec-helper.js';
import { encodeHttpGwPacket, HTTP_GW_CMD } from './codec.js';

interface HttpVirtualSession extends StubSessionInfo {
  callbackUrl?: string;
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

export interface HttpGwMockServerOptions {
  dbPath?: string;
  initialConfig: MockGatewayConfig;
  stubEngine: StubEngine;
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (direction: 'inbound' | 'outbound', frame: Buffer) => void;
}

export class HttpGwMockServer {
  private readonly stubEngine: StubEngine;
  private config: MockGatewayConfig;
  private server: http.Server | null = null;
  private readonly sessions = new Map<string, HttpVirtualSession>();
  private readonly activeSockets = new Set<net.Socket>();
  private readonly socketToSessionKey = new Map<net.Socket, string>();
  private inFlightRequests = 0;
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
  private msgSeq = 1;
  private smsSeq = crypto.randomInt(100000000);
  private readonly outbox = new SmsOutbox((op, wire) => {
    if (this.config.performanceMode) return;
    this.onPacket?.('outbound', encodeHttpGwPacket({
      cmd: op === 'mo' ? HTTP_GW_CMD.MO_CALLBACK : HTTP_GW_CMD.REPORT_CALLBACK,
      commandName: op === 'mo' ? 'HTTP_MO_PUSH' : 'HTTP_DR_PUSH',
      seq: this.msgSeq++, method: wire.method, body: wire.capture,
    }));
  });

  private journal?:PushJournal;
  private readonly dbPath?: string;
  private reliable() {
    if (!this.config.httpReliablePush) return;
    if(!this.dbPath || this.dbPath===':memory:') throw Error('可靠推送需要文件数据库');
    return this.journal ??=new PushJournal(this.dbPath,()=>this.config,this.outbox,(ok,op,account,ms)=>{
      if(!ok) this.recordErrorCode(op==='mo'?'MO_PUSH_FAILED':'DR_PUSH_FAILED',account);
      else if(op==='dr'){
        this.config.totalReportsSent++;
        this.getOrCreateAccCounter(account).reportsSent++;
        this.reportRespTracker.recordDirect(ms);
      }
    });
  }

  constructor(options: HttpGwMockServerOptions) {
    this.dbPath=options.dbPath;
    this.stubEngine = options.stubEngine;
    this.config = {
      ...options.initialConfig,
      id: options.initialConfig.id ?? 'mock-http-gw',
      authMode: options.initialConfig.authMode ?? 'permissive',
      defaultSecret: options.initialConfig.defaultSecret ?? 'mock-secret',
      performanceMode: options.initialConfig.performanceMode ?? false,
      totalThrottled: options.initialConfig.totalThrottled ?? 0,
      totalDropped: options.initialConfig.totalDropped ?? 0,
      totalBackpressureDropped: options.initialConfig.totalBackpressureDropped ?? 0,
      inboundSubmitTps: 0,
      outboundReportTps: 0,
    };
    this.onInboxItem = options.onInboxItem;
    this.onPacket = options.onPacket;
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
    const liveTcpCount = this.activeSockets.size;
    return {
      ...this.config,
      activeSessions: liveTcpCount,
      activeTcpConnections: liveTcpCount,
      inFlightRequests: this.inFlightRequests,
      reportRespLatency: this.reportRespTracker.getLatestSecond(),
      reportRespLatencyOverall: this.reportRespTracker.getOverall(),
      reportRespPending: this.reportRespTracker.getPendingCount(),
      errorCodeCounts: Object.fromEntries(this.errorCounts),
      accountStats,
      sessions: Array.from(this.sessions.entries()).map(
        ([sKey, { callbackUrl: _cb, lastActiveMs, ...rest }]) => ({
          ...rest,
          tcpConnections: liveByKey.get(sKey) ?? 0,
          lastActiveAt: new Date(lastActiveMs).toISOString(),
        })
      ),
    };
  }

  updateConfig(patch: Partial<MockGatewayConfig>): MockGatewayConfig {
    this.config = { ...this.config, ...patch };
    if(this.config.running && isSmsHttp(this.config.protocol) && this.config.httpReliablePush) this.reliable();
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

  async start(): Promise<void> {
    if (this.server) return;
    if(this.config.httpReliablePush && (!this.dbPath || this.dbPath===':memory:')) throw Error('可靠推送需要文件数据库');
    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handleHttpRequest(req, res));
      srv.on('connection', (sock) => {
        sock.setNoDelay(true);
        this.activeSockets.add(sock);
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
      srv.listen(this.config.port, this.config.host, () => {
        srv.off('error', onStartError);
        srv.on('error', (err) => {
          this.config.lastError = err.message;
        });
        this.server = srv;
        this.config.running = true;
        if(isSmsHttp(this.config.protocol) && this.config.httpReliablePush) {
          try { this.reliable(); } catch(e) {srv.close(); this.server=null;this.config.running=false;reject(e);return;}
        }
        this.config.lastError = undefined;
        this.tpsTimer = setInterval(() => {
          this.config.inboundSubmitTps = Math.max(0, this.config.totalReceived - this.prevReceived);
          this.config.outboundReportTps = Math.max(0, this.config.totalReportsSent - this.prevReports);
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
    this.config.inboundSubmitTps = 0;
    this.config.outboundReportTps = 0;
    this.wheel.clear();
    this.journal?.close();
    this.journal=undefined;
    this.outbox.clear();
    this.reportRespTracker.reset();
    this.sessions.clear();
    this.activeSockets.clear();
    this.socketToSessionKey.clear();
    this.inFlightRequests = 0;
    if (this.server) {
      const srv = this.server;
      this.server = null;
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private postCallback(
    urlStr: string,
    payload: Record<string, unknown>,
    trackLatency = false
  ): void {
    try {
      const url = new URL(urlStr);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      const body = JSON.stringify(translate(payload,this.config.wireProfile?.callback));
      const startMs = trackLatency ? performance.now() : 0;
      const req = http.request(
        {
          hostname: url.hostname,
          port: Number(url.port) || 80,
          path: url.pathname + url.search,
          method: 'POST',
          timeout: 5000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (res) => {
          if (trackLatency) {
            this.reportRespTracker.recordDirect(Math.max(0, performance.now() - startMs));
          }
          res.resume();
        }
      );
      req.on('error', () => {});
      req.write(body);
      req.end();
    } catch {
      // ignore invalid callback URL
    }
  }

  private getOrCreateSession(
    account: string,
    remoteIp: string,
    remotePort: number,
    callbackUrl?: string
  ): HttpVirtualSession {
    const key = `${account || 'anonymous'}@${remoteIp}`;
    let sess = this.sessions.get(key);
    const nowMs = Date.now();
    if (!sess) {
      sess = {
        sessionId: `http-${crypto.randomBytes(3).toString('hex')}`,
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
        callbackUrl,
      };
      this.sessions.set(key, sess);
    } else {
      sess.lastActiveMs = nowMs;
      if (callbackUrl) sess.callbackUrl = callbackUrl;
    }
    return sess;
  }

  private reply(res: http.ServerResponse, data: Reply, status = 200): void {
    if (res.destroyed || res.writableEnded) return;
    const plain = typeof data === 'string';
    res.writeHead(status, { 'Content-Type': (plain ? 'text/plain' : 'application/json') + '; charset=utf-8' });
    res.end(plain ? data : JSON.stringify(data));
  }

  private sentReport(session: HttpVirtualSession): void {
    this.config.totalReportsSent++;
    session.reportsSentCount = (session.reportsSentCount ?? 0) + 1;
    this.getOrCreateAccCounter(session.account).reportsSent++;
  }

  private queueEvent(account: string, row: EventRow, session?: HttpVirtualSession): boolean {
    const url = row.op === 'mo' ? this.config.httpMoCallbackUrl : this.config.httpReportCallbackUrl;
    const protocol = this.config.protocol;
    if (!isSmsHttp(protocol)) throw Error('不支持的 HTTP 推送协议');
    if (url && row.op === 'mo') {
      const now = timestamp();
      row = { ...row, id: this.smsId(now), ...(protocol === 'http_techown' && { sd: now }) };
    }
    const durable=this.reliable();
    if(durable) { durable.save([{account,row,delay:0}]); return true; }
    return this.outbox.enqueue(account, row, url, {
      protocol, method: this.config.httpSmsPushMethod, batchSize: this.config.httpPlainBatchSize,
      user: this.config.httpPlainPushUser, password: this.config.httpPlainPushPassword,
    }, (result, ms) => {
      if (result === 'overflow') {
        this.config.totalBackpressureDropped = (this.config.totalBackpressureDropped ?? 0) + 1;
        this.recordErrorCode('QUEUE_FULL', account);
      } else if (result === 'failed') {
        this.recordErrorCode(row.op === 'mo' ? 'MO_PUSH_FAILED' : 'DR_PUSH_FAILED', account);
      } else if (session && row.op === 'dr') {
        this.sentReport(session);
        this.reportRespTracker.recordDirect(ms);
      }
    });
  }

  private smsId(time: string): string {
    return time.slice(0, 8) + String(++this.smsSeq % 100000000).padStart(8, '0') + '0001';
  }

  private completeSms(protocol: SmsHttpProtocol, s: Submission, res: http.ServerResponse,
    session: HttpVirtualSession, code: number, decision: StubDecision): void {
    const time = timestamp();
    const batchId = this.smsId(time);
    const ids = s.phones.map((phone, index) => !isPhoneNumber(phone) ? '' :
      protocol === 'http_techown' || index === 0 ? batchId : this.smsId(time));
    const send = () => {
      const reply = submitReply(protocol, s, code, ids, time);
      if (!this.config.performanceMode) this.onPacket?.('outbound', encodeHttpGwPacket({
        cmd: HTTP_GW_CMD.SEND_RESP, commandName: protocol.toUpperCase() + '_SUBMIT_RESP',
        seq: this.msgSeq++, statusCode: 200, body: typeof reply === 'string' ? { reply } : reply,
      }));
      if(code) return this.reply(res,reply);
      const jobs:PushItem[]=[];
      const accepted:MockInboxItem[]=[];
      const rawPayload = this.config.performanceMode ? null : Buffer.from(s.content, 'utf16le').swap16();
      ids.forEach((id, i) => {
        if (!id) return;
        const phone = s.phones[i];
        if (rawPayload) {
          accepted.push(buildMockInboxItem({
            protocol, phone, spId: s.ext, msgId: id, msgFmt: 8, tpUdhi: 0,
            rawPayload, reassembler: this.reassembler,
          }));
        }
        if (!s.needReport) return;
        const rpt = ids.length === 1 ? decision : this.stubEngine.evaluateReportForPhone({
          instanceId: this.config.id!, protocol, config: this.config, phone, account: s.account,
          defaultReportErrorCode: 1, getContent: () => s.content,
        });
        if (rpt.reportAction === 'drop') {
          this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
          this.recordErrorCode('REPORT_DROP', s.account);
          return;
        }
        if(this.config.httpReliablePush){
          jobs.push({account:s.account,row:reportRow(protocol,s,id,i,rpt.reportStat,time),delay:rpt.reportDelayMs});
          return;
        }
        const report = () => {
          if (rpt.reportAction === 'fail') this.recordErrorCode('RPT_' + rpt.reportStat, s.account);
          this.queueEvent(s.account, reportRow(protocol, s, id, i, rpt.reportStat, time), session);
        };
        if (rpt.reportDelayMs) this.wheel.schedule(report, rpt.reportDelayMs);
        else report();
      });
      try {
        if(jobs.length) this.reliable()!.save(jobs);
      } catch {
        this.recordErrorCode('OUTBOX_WRITE_FAILED',s.account);
        this.reply(res,{success:false,error:'推送任务写入失败'},503);
        return;
      }
      this.reply(res,reply);
      for(const item of accepted) this.onInboxItem(item);
    };
    if (decision.submitDelayMs) this.wheel.schedule(send, decision.submitDelayMs);
    else send();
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

    const protocol = this.config.protocol;
    const [urlPath, query = ''] = (req.url ?? '/').split('?', 2);
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
    const remotePort = req.socket.remotePort ?? 0;

    if (req.method === 'GET' && urlPath.startsWith('/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, protocol, id: this.config.id }));
      return;
    }

    if (isSmsHttp(protocol) && req.method === 'HEAD') {
      this.reply(res, '', readSubmission(protocol, urlPath, {}) ? 200 : 404);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('error', () => res.destroy());
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (!isSmsHttp(protocol) || size <= 256 * 1024) chunks.push(c);
      else this.reply(res, '', 413);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let body: Record<string, unknown> = {};
      let sms: Submission | undefined;
      try {
        const raw = Buffer.concat(chunks);
        if (isSmsHttp(protocol)) {
          if (req.method !== 'POST' && req.method !== 'GET') return this.reply(res, '', 405);
          sms = readSubmission(protocol, urlPath, parseRequest(urlPath, query, raw));
          if (!sms) return this.reply(res, '', 404);
          if (sms.error) {
            if (sms.error === 400) return this.reply(res, '', 400);
            return this.reply(res, submitReply(protocol, sms, sms.error, [], timestamp()));
          }
          body = { account: sms.account, password: sms.password, phone: sms.phones[0],
            phones: sms.phones, spId: sms.ext, content: sms.content };
        } else {
          const profile=urlPath.startsWith('/sms/auth')?undefined:this.config.wireProfile
            const fields=new URLSearchParams(profile?.format==='form'?raw.toString('utf8'):'')
            body=translate(profile?.format==='form'?Object.fromEntries(fields):JSON.parse(raw.toString('utf8') || '{}'),profile?.request,true)
            if(profile?.format==='form'&&body.phones)body.phones=fields.getAll(profile.request.phones??'phones')
          if (!body || typeof body !== 'object') throw Error('Invalid request');
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 400, message: 'Invalid JSON' }));
        return;
      }

      const account = String(body.account ?? '');
      const password = String(body.password ?? '');
      const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl : undefined;

      const authRes = this.stubEngine.authenticate({
        instanceId: this.config.id ?? 'mock-http-gw',
        protocol,
        authMode: this.config.authMode ?? 'permissive',
        defaultSecret: this.config.defaultSecret ?? 'mock-secret',
        account,
        remoteIp,
        activeAccountConnections: 0,
        verifyCredentials: (secret) => password === secret,
      });

      if (!authRes.ok) {
        this.recordErrorCode(`AUTH_${authRes.statusCode}`, account);
        if (sms && isSmsHttp(protocol)) {
          return this.reply(res, submitReply(protocol, sms, authRes.statusCode, [], timestamp()));
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: authRes.statusCode, message: authRes.reason ?? 'Unauthorized' }));
        return;
      }

      const session = this.getOrCreateSession(account, remoteIp, remotePort, callbackUrl);
      this.socketToSessionKey.set(req.socket, `${account || 'anonymous'}@${remoteIp}`);

      if (this.config.blackholeMode || session.blackhole) {
        this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
        return; // deliberately never respond
      }

      if (sms?.pull) {
        let data:EventRow[];
        try {
          data=this.outbox.pull(sms);
          if(!data.length) data=this.reliable()?.pull(sms) ?? [];
        } catch {return this.reply(res,{success:false,error:'取件失败'},503);}
        for (const row of data) if (row.op === 'dr') this.sentReport(session);
        return this.reply(res, { success: true, data });
      }

      if (urlPath.startsWith('/sms/auth')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, message: 'OK', sessionId: session.sessionId }));
        return;
      }

      const nowMs = Date.now();
      this.config.totalReceived++;
      session.receivedCount++;
      const accCounter = this.getOrCreateAccCounter(account);
      accCounter.received++;

      const instanceThrottled = this.checkInstanceThrottle();
      const quotaRes = this.stubEngine.checkAccountRateAndQuota(
        this.config.id ?? 'mock-http-gw',
        protocol,
        account,
        nowMs
      );
      accCounter.dailyUsed = quotaRes.dailyUsed;
      const throttled = instanceThrottled || !quotaRes.allowed;
      if (throttled) {
        this.config.totalThrottled = (this.config.totalThrottled ?? 0) + 1;
        session.throttledCount = (session.throttledCount ?? 0) + 1;
        accCounter.throttled++;
      }

      const phone = String(body.phone ?? '');
      const phones = Array.isArray(body.phones) ? body.phones.map(String) : [phone];
      const spId = String(body.spId ?? '');
      const content = String(body.content ?? '');
      const msgFmt = Number(body.msgFmt ?? 8);
      const pkTotal = Number(body.pkTotal ?? 1);
      const pkNumber = Number(body.pkNumber ?? 1);
      const payloadHex = typeof body.payloadHex === 'string' ? body.payloadHex : '';

      if (!this.config.performanceMode && this.onPacket) {
        this.onPacket(
          'inbound',
          encodeHttpGwPacket({
            cmd: HTTP_GW_CMD.SEND_REQ,
            commandName: sms ? protocol.toUpperCase() + '_SUBMIT' : 'HTTP_SMS_SEND',
            seq: this.msgSeq,
            method: 'POST',
            path: urlPath,
            body: { account, phone, spId, pkNumber, pkTotal, content },
          })
        );
      }

      const decision = this.stubEngine.evaluateSubmit({
        instanceId: this.config.id ?? 'mock-http-gw',
        protocol,
        config: this.config,
        phones,
        account,
        throttled,
        defaultThrottleCode: protocol === 'http_plain' ? 103 : protocol === 'http_techown' ? 9032 : 429,
        defaultReportErrorCode: 1,
        segmentIndex: pkNumber,
        totalSegments: pkTotal,
        getContent: () => content,
      });

      const msgId = `HTTP${Date.now().toString(16)}${(this.msgSeq++).toString(16).padStart(4, '0')}`;

      if (decision.submitAction === 'timeout') {
        this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
        this.config.totalFailed++;
        session.failedCount++;
        accCounter.failed++;
        this.recordErrorCode('SUBMIT_TIMEOUT', account);
        return;
      }

      const resultCode = decision.submitAction === 'reject'
        ? decision.submitErrorCode || (protocol === 'http_techown' ? 9702 : protocol === 'http_plain' ? 100 : 400)
        : 0;
      if (resultCode !== 0) {
        this.config.totalFailed++;
        session.failedCount++;
        accCounter.failed++;
        this.recordErrorCode(
          quotaRes.reason === 'account_quota' ? 'ACCOUNT_QUOTA' : resultCode,
          account
        );
      } else {
        accCounter.accepted++;
      }

      if (sms && isSmsHttp(protocol)) {
        return this.completeSms(protocol, sms, res, session, resultCode, decision);
      }
      const sendResp = () => {
        if (res.writableEnded) return;
        const respBody = {
          code: resultCode,
          message: resultCode === 0 ? 'OK' : `REJECTED_${resultCode}`,
          msgId,
        };
        if (!this.config.performanceMode && this.onPacket) {
          this.onPacket(
            'outbound',
            encodeHttpGwPacket({
              cmd: HTTP_GW_CMD.SEND_RESP,
              commandName: 'HTTP_SMS_SEND_RESP',
              seq: this.msgSeq,
              statusCode: resultCode === 0 ? 200 : 400,
              body: respBody,
            })
          );
        }
        res.writeHead(resultCode === 0 ? 200 : 400, { 'Content-Type': 'application/json' });
        const profile=this.config.wireProfile
          res.end(JSON.stringify(profile?translate({...respBody,code:resultCode===0?profile.success:resultCode},profile.response):respBody));
      };
      if (decision.submitDelayMs > 0) {
        this.wheel.schedule(sendResp, decision.submitDelayMs);
      } else {
        sendResp();
      }

      if (resultCode === 0 && !this.config.performanceMode) {
        const rawPayload = payloadHex
          ? new Uint8Array(Buffer.from(payloadHex, 'hex'))
          : new Uint8Array(Buffer.from(content, 'utf8'));
        const item = buildMockInboxItem({
          protocol,
          phone,
          spId,
          msgId,
          msgFmt,
          tpUdhi: Number(body.tpUdhi ?? 0),
          rawPayload,
          reassembler: this.reassembler,
          pkTotalHint: pkTotal,
          pkNumberHint: pkNumber,
        });
        this.onInboxItem(item);
      }

      const targetCb = callbackUrl || session.callbackUrl;
      if (resultCode === 0 && targetCb) {
        if (decision.reportAction === 'drop') {
          this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
          this.recordErrorCode('REPORT_DROP', account);
        } else {
          const sendRpt = () => {
            this.postCallback(
              targetCb,
              {
                type: 'report',
                msgId,
                phone,
                spId,
                stat: decision.reportStat,
                errCode: decision.reportErrorCode,
              },
              true
            );
            this.config.totalReportsSent++;
            session.reportsSentCount = (session.reportsSentCount ?? 0) + 1;
            accCounter.reportsSent++;
            if (decision.reportAction === 'fail') {
              this.recordErrorCode(`RPT_${decision.reportStat}`, account);
            }
          };
          const delay = decision.submitDelayMs + decision.reportDelayMs;
          if (delay > 0) {
            this.wheel.schedule(sendRpt, delay);
          } else {
            sendRpt();
          }
        }
      }
    });
  }

  hasActiveSession(): boolean {
    return this.sessions.size > 0;
  }

  pushMo(params: {
    srcPhone: string;
    destId: string;
    content: string;
    encodingMode?: EncodingMode;
    udhMode?: UdhMode;
    account?: string;
    targetAccount?: string;
    targetSessionId?: string;
  }): number {
    if (isSmsHttp(this.config.protocol)) {
      const account = params.targetAccount || params.account;
      const matching = [...this.sessions.values()].filter(s =>
        (!params.targetSessionId || params.targetSessionId === s.sessionId) && (!account || s.account === account));
      if (params.targetSessionId && !matching.length) throw Error('指定会话不存在');
      const accounts = new Set(matching.map(s => s.account));
      if (!account && accounts.size > 1) throw Error('存在多个账号，请指定上行目标账号');
      const dest = account || matching[0]?.account;
      if (!dest && !this.config.httpMoCallbackUrl) throw Error('请先指定接收账号或配置上行推送地址');
      const row = moRow(this.config.protocol, params.srcPhone, params.destId, params.content);
      if (!this.queueEvent(dest ?? '', row)) throw Error('上行队列已满或推送地址无效');
      return 1;
    }
    let target: HttpVirtualSession | undefined;
    for (const sess of this.sessions.values()) {
      if (!sess.callbackUrl) continue;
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
      target = Array.from(this.sessions.values()).find((s) => Boolean(s.callbackUrl));
    }
    if (!target || !target.callbackUrl) {
      throw new Error('HTTP 网关挡板未找到带有回调 URL 的活动客户端会话');
    }
    this.postCallback(target.callbackUrl, {
      type: 'mo',
      msgId: `HTTPMO${Date.now().toString(16)}`,
      srcPhone: params.srcPhone,
      destId: params.destId,
      content: params.content,
    });
    return 1;
  }
}
