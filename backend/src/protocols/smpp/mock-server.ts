import crypto from 'node:crypto';
import net from 'node:net';
import {
  LongSmsReassembler,
  parseUdh,
  type EncodingMode,
  type MockGatewayConfig,
  type MockInboxItem,
  type StubAccount,
  type StubAccountRuntimeStats,
  type StubSessionInfo,
  type UdhMode,
} from '@sms-lab/shared';
import { DelayWheel } from '../../mock/delay-wheel.js';
import { ReportRespLatencyTracker } from '../../mock/report-resp-tracker.js';
import { normalizeRemoteIp, type StubEngine } from '../../mock/stub-engine.js';
import {
  buildMockInboxItem,
  decodeSmsBody,
  formatSubmitTimeYYMMDDHHMM,
  prepareSmsSegments,
  SequenceGenerator,
} from '../codec-helper.js';
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import {
  decodeSmppBind,
  decodeSmppHeader,
  decodeSmppSm,
  encodeSmppBindResp,
  encodeSmppDeliverSm,
  encodeSmppHeaderOnly,
  encodeSmppSubmitSmResp,
  formatSmppReceiptText,
  SMPP_CMD,
} from './codec.js';

interface SmppSessionState extends StubSessionInfo {
  socket: net.Socket;
  matchedAccount?: StubAccount;
  lastActiveMs: number;
  missedHeartbeats: number;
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

export interface SmppMockServerOptions {
  initialConfig: MockGatewayConfig;
  stubEngine: StubEngine;
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (direction: 'inbound' | 'outbound', frame: Buffer) => void;
}

export class SmppMockServer {
  private readonly stubEngine: StubEngine;
  private config: MockGatewayConfig;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly sessions = new Map<net.Socket, SmppSessionState>();
  private readonly seqGen = new SequenceGenerator();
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
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private msgSeq = 1;

  constructor(options: SmppMockServerOptions) {
    this.stubEngine = options.stubEngine;
    this.config = {
      ...options.initialConfig,
      id: options.initialConfig.id ?? 'mock-smpp34',
      authMode: options.initialConfig.authMode ?? 'permissive',
      defaultSecret: options.initialConfig.defaultSecret ?? 'mock-secret',
      performanceMode: options.initialConfig.performanceMode ?? false,
      totalThrottled: options.initialConfig.totalThrottled ?? 0,
      totalDropped: options.initialConfig.totalDropped ?? 0,
      totalBackpressureDropped: options.initialConfig.totalBackpressureDropped ?? 0,
      maxWriteBufferBytes: options.initialConfig.maxWriteBufferBytes ?? 8 * 1024 * 1024,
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

  getConfig(): MockGatewayConfig {
    const accountStats: Record<string, StubAccountRuntimeStats> = {};
    const activeByAcc = new Map<string, number>();
    for (const s of this.sessions.values()) {
      const k = s.account || 'anonymous';
      activeByAcc.set(k, (activeByAcc.get(k) ?? 0) + 1);
    }
    for (const [acc, c] of this.accountCounters) {
      accountStats[acc] = {
        account: acc,
        received: c.received,
        accepted: c.accepted,
        failed: c.failed,
        throttled: c.throttled,
        reportsSent: c.reportsSent,
        activeSessions: activeByAcc.get(acc) ?? 0,
        inboundTps: c.inboundTps,
        dailyUsed: c.dailyUsed,
        errorCodeCounts: { ...c.errorCodeCounts },
      };
    }
    for (const [acc, cnt] of activeByAcc) {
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
    return {
      ...this.config,
      activeSessions: this.sockets.size,
      reportRespLatency: this.reportRespTracker.getLatestSecond(),
      reportRespLatencyOverall: this.reportRespTracker.getOverall(),
      reportRespPending: this.reportRespTracker.getPendingCount(),
      errorCodeCounts: Object.fromEntries(this.errorCounts),
      accountStats,
      sessions: Array.from(this.sessions.values()).map(
        ({ socket: _s, matchedAccount: _m, lastActiveMs, ...rest }) => ({
          ...rest,
          lastActiveAt: new Date(lastActiveMs).toISOString(),
        })
      ),
    };
  }

  updateConfig(patch: Partial<MockGatewayConfig>): MockGatewayConfig {
    this.config = { ...this.config, ...patch };
    this.syncServerHeartbeatTimer();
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
    for (const [sock, sess] of this.sessions) {
      if (sess.sessionId === sessionId) {
        this.terminateSocket(sock, mode);
        return true;
      }
    }
    return false;
  }

  kickAccount(account: string, mode: 'graceful' | 'rst' = 'graceful'): number {
    let count = 0;
    for (const [sock, sess] of Array.from(this.sessions.entries())) {
      if (sess.account === account) {
        this.terminateSocket(sock, mode);
        count++;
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

  private terminateSocket(sock: net.Socket, mode: 'graceful' | 'rst'): void {
    if (sock.destroyed) return;
    if (mode === 'rst') {
      if (typeof sock.resetAndDestroy === 'function') {
        sock.resetAndDestroy();
      } else {
        sock.destroy();
      }
    } else {
      try {
        const unbind = encodeSmppHeaderOnly(SMPP_CMD.UNBIND, this.seqGen.next(), 0);
        sock.write(unbind);
        sock.end();
      } catch {
        sock.destroy();
      }
    }
  }

  private syncServerHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (!this.config.running || !this.config.serverHeartbeatEnabled) return;
    const interval = Math.max(3000, this.config.serverHeartbeatIntervalMs ?? 30_000);
    const maxMissed = Math.max(1, this.config.serverHeartbeatMaxMissed ?? 3);
    this.heartbeatTimer = setInterval(() => {
      for (const [sock, sess] of Array.from(this.sessions.entries())) {
        if (!sess.authenticated || sock.destroyed) continue;
        if (sess.missedHeartbeats >= maxMissed) {
          this.recordErrorCode('HEARTBEAT_TIMEOUT');
          this.terminateSocket(sock, 'graceful');
          continue;
        }
        sess.missedHeartbeats++;
        const ping = encodeSmppHeaderOnly(SMPP_CMD.ENQUIRE_LINK, this.seqGen.next(), 0);
        this.sendFrame(sock, ping, true);
      }
    }, interval);
    this.heartbeatTimer.unref?.();
  }

  private recordErrorCode(code: number | string, account?: string): void {
    const k = String(code);
    this.errorCounts.set(k, (this.errorCounts.get(k) ?? 0) + 1);
    if (account) {
      const c = this.getOrCreateAccCounter(account);
      c.errorCodeCounts[k] = (c.errorCodeCounts[k] ?? 0) + 1;
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    await new Promise<void>((resolve, reject) => {
      const srv = net.createServer((socket) => this.handleConnection(socket));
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
          console.error(`[SMPP Mock ${this.config.id}]`, err.message);
        });
        this.server = srv;
        this.config.running = true;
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
        this.syncServerHeartbeatTimer();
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
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.config.inboundSubmitTps = 0;
    this.config.outboundReportTps = 0;
    this.wheel.clear();
    this.reportRespTracker.reset();
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.sessions.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private sendFrame(socket: net.Socket, frame: Buffer, critical = false): boolean {
    if (socket.destroyed) return false;
    const limit = this.config.maxWriteBufferBytes ?? 8 * 1024 * 1024;
    const threshold = critical ? limit * 2 : limit;
    if (limit > 0 && socket.writableLength > threshold) {
      this.config.totalBackpressureDropped = (this.config.totalBackpressureDropped ?? 0) + 1;
      this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
      this.recordErrorCode('BACKPRESSURE_DROP');
      return false;
    }
    if (!this.config.performanceMode && this.onPacket) {
      this.onPacket('outbound', frame);
    }
    socket.write(frame);
    return true;
  }

  private handleConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    this.sockets.add(socket);
    const nowMs = Date.now();
    const session: SmppSessionState = {
      sessionId: `smpp-${crypto.randomBytes(3).toString('hex')}`,
      socket,
      remoteIp: normalizeRemoteIp(socket.remoteAddress),
      remotePort: socket.remotePort ?? 0,
      account: '',
      authenticated: false,
      connectedAt: new Date(nowMs).toISOString(),
      lastActiveAt: new Date(nowMs).toISOString(),
      lastActiveMs: nowMs,
      receivedCount: 0,
      failedCount: 0,
      throttledCount: 0,
      reportsSentCount: 0,
      missedHeartbeats: 0,
      blackhole: false,
    };
    this.sessions.set(socket, session);
    const parser = new LengthPrefixedFrameParser(16, 65536);

    socket.on('data', (chunk) => {
      if (!socket.destroyed) socket.cork();
      try {
        const perf = Boolean(this.config.performanceMode);
        parser.pushInto(chunk, (frame) => {
          if (!perf && this.onPacket) this.onPacket('inbound', frame);
          this.handleFrame(socket, session, frame);
        });
      } catch {
        socket.destroy();
      } finally {
        if (!socket.destroyed) socket.uncork();
      }
    });

    socket.on('close', () => {
      this.sockets.delete(socket);
      this.sessions.delete(socket);
      this.reportRespTracker.clearSocket(socket);
    });
    socket.on('error', () => {
      this.sockets.delete(socket);
      this.sessions.delete(socket);
      this.reportRespTracker.clearSocket(socket);
    });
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

  private countActiveAccountSessions(account: string): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.authenticated && s.account === account) count++;
    }
    return count;
  }

  private handleFrame(socket: net.Socket, session: SmppSessionState, frame: Buffer): void {
    const header = decodeSmppHeader(frame);
    session.lastActiveMs = Date.now();
    if (this.config.blackholeMode || session.blackhole) {
      this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
      return;
    }

    switch (header.commandId) {
      case SMPP_CMD.BIND_TRANSCEIVER:
      case SMPP_CMD.BIND_TRANSMITTER:
      case SMPP_CMD.BIND_RECEIVER: {
        const req = decodeSmppBind(frame);
        const authRes = this.stubEngine.authenticate({
          instanceId: this.config.id ?? 'mock-smpp34',
          protocol: 'smpp34',
          authMode: this.config.authMode ?? 'permissive',
          defaultSecret: this.config.defaultSecret ?? 'mock-secret',
          account: req.systemId,
          remoteIp: session.remoteIp,
          activeAccountConnections: this.countActiveAccountSessions(req.systemId),
          verifyCredentials: (secret) => req.password === secret,
        });
        if (authRes.ok) {
          session.account = req.systemId;
          session.authenticated = true;
          session.matchedAccount = authRes.matchedAccount;
        }
        const respCmd = (header.commandId | 0x80000000) >>> 0;
        const resp = encodeSmppBindResp({
          commandId: respCmd,
          sequenceNumber: header.sequenceNumber,
          commandStatus: authRes.statusCode,
          systemId: 'SMSLAB-SMPP',
        });
        this.sendFrame(socket, resp, true);
        if (!authRes.ok) {
          this.recordErrorCode(`AUTH_${authRes.statusCode}`, req.systemId);
          socket.end();
        }
        break;
      }

      case SMPP_CMD.SUBMIT_SM: {
        const sm = decodeSmppSm(frame);
        const nowMs = Date.now();
        this.config.totalReceived++;
        session.receivedCount++;
        const accCounter = this.getOrCreateAccCounter(session.account);
        accCounter.received++;

        const instanceThrottled = this.checkInstanceThrottle();
        const quotaRes = this.stubEngine.checkAccountRateAndQuota(
          this.config.id ?? 'mock-smpp34',
          'smpp34',
          session.account,
          nowMs
        );
        accCounter.dailyUsed = quotaRes.dailyUsed;
        const throttled = instanceThrottled || !quotaRes.allowed;
        if (throttled) {
          this.config.totalThrottled = (this.config.totalThrottled ?? 0) + 1;
          session.throttledCount = (session.throttledCount ?? 0) + 1;
          accCounter.throttled++;
        }

        const tpUdhi = (sm.esmClass & 0x40) !== 0 ? 1 : 0;
        const rawBytes = new Uint8Array(sm.shortMessage);
        const parsedUdh = tpUdhi === 1 ? parseUdh(rawBytes) : null;
        const bodyBytes = parsedUdh ? parsedUdh.bodyBytes : rawBytes;
        const decision = this.stubEngine.evaluateSubmit({
          instanceId: this.config.id ?? 'mock-smpp34',
          protocol: 'smpp34',
          config: this.config,
          phones: [sm.destAddr],
          account: session.account,
          throttled,
          defaultThrottleCode: 0x00000058, // ESME_RTHROTTLED
          defaultReportErrorCode: 1,
          segmentIndex: parsedUdh?.seq,
          totalSegments: parsedUdh?.total,
          getContent: () => decodeSmsBody(bodyBytes, sm.dataCoding),
        });

        const msgId = `SMPP${Date.now().toString(16)}${(this.msgSeq++).toString(16).padStart(4, '0')}`;

        if (decision.submitAction === 'timeout') {
          this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
          this.config.totalFailed++;
          session.failedCount++;
          accCounter.failed++;
          this.recordErrorCode('SUBMIT_TIMEOUT', session.account);
          return;
        }

        const resultCode = decision.submitAction === 'reject' ? decision.submitErrorCode : 0;
        if (resultCode !== 0) {
          this.config.totalFailed++;
          session.failedCount++;
          accCounter.failed++;
          this.recordErrorCode(
            quotaRes.reason === 'account_quota' ? 'ACCOUNT_QUOTA' : resultCode,
            session.account
          );
        } else {
          accCounter.accepted++;
        }

        const sendAck = () => {
          if (socket.destroyed) return;
          const resp = encodeSmppSubmitSmResp({
            sequenceNumber: header.sequenceNumber,
            commandStatus: resultCode,
            messageId: msgId,
          });
          this.sendFrame(socket, resp);
        };
        if (decision.submitDelayMs > 0) {
          this.wheel.schedule(sendAck, decision.submitDelayMs, socket);
        } else {
          sendAck();
        }

        if (resultCode === 0 && !this.config.performanceMode) {
          const item = buildMockInboxItem({
            protocol: 'smpp34',
            phone: sm.destAddr,
            spId: sm.sourceAddr,
            msgId,
            msgFmt: sm.dataCoding,
            tpUdhi,
            rawPayload: rawBytes,
            reassembler: this.reassembler,
          });
          this.onInboxItem(item);
        }

        if (resultCode === 0 && sm.registeredDelivery > 0) {
          if (decision.reportAction === 'drop') {
            this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
            this.recordErrorCode('REPORT_DROP', session.account);
          } else {
            const sendRpt = () => {
              if (socket.destroyed) return;
              const ts = formatSubmitTimeYYMMDDHHMM();
              const receiptText = formatSmppReceiptText({
                messageId: msgId,
                stat: decision.reportStat,
                errCode: decision.reportErrorCode,
                submitDate: ts,
                doneDate: ts,
              });
              const deliverSeq = this.seqGen.next();
              const dlv = encodeSmppDeliverSm({
                sequenceNumber: deliverSeq,
                sourceAddr: sm.destAddr,
                destAddr: sm.sourceAddr,
                esmClass: 0x04, // SMSC Delivery Receipt
                dataCoding: 0,
                shortMessage: Buffer.from(receiptText, 'ascii'),
              });
              if (this.sendFrame(socket, dlv)) {
                this.reportRespTracker.markSent(socket, deliverSeq);
                this.config.totalReportsSent++;
                session.reportsSentCount = (session.reportsSentCount ?? 0) + 1;
                accCounter.reportsSent++;
                if (decision.reportAction === 'fail') {
                  this.recordErrorCode(`RPT_${decision.reportStat}`, session.account);
                }
              }
            };
            const delay = decision.submitDelayMs + decision.reportDelayMs;
            if (delay > 0) {
              this.wheel.schedule(sendRpt, delay, socket);
            } else {
              sendRpt();
            }
          }
        }
        break;
      }

      case SMPP_CMD.DELIVER_SM_RESP: {
        this.reportRespTracker.markAcked(socket, header.sequenceNumber);
        break;
      }

      case SMPP_CMD.ENQUIRE_LINK: {
        this.sendFrame(
          socket,
          encodeSmppHeaderOnly(SMPP_CMD.ENQUIRE_LINK_RESP, header.sequenceNumber, 0),
          true
        );
        break;
      }

      case SMPP_CMD.ENQUIRE_LINK_RESP: {
        session.missedHeartbeats = 0;
        break;
      }

      case SMPP_CMD.UNBIND: {
        this.sendFrame(
          socket,
          encodeSmppHeaderOnly(SMPP_CMD.UNBIND_RESP, header.sequenceNumber, 0),
          true
        );
        socket.end();
        break;
      }
      default:
        break;
    }
  }

  hasActiveSession(): boolean {
    for (const s of this.sockets) {
      if (!s.destroyed) return true;
    }
    return false;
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
    let targetSocket: net.Socket | undefined;
    for (const [sock, sess] of this.sessions) {
      if (sock.destroyed) continue;
      if (params.targetSessionId && sess.sessionId === params.targetSessionId) {
        targetSocket = sock;
        break;
      }
      if (params.targetAccount && sess.account === params.targetAccount) {
        targetSocket = sock;
        break;
      }
    }
    if (!targetSocket && !params.targetAccount && !params.targetSessionId) {
      targetSocket = Array.from(this.sockets).find((s) => !s.destroyed);
    }
    if (!targetSocket) {
      throw new Error('SMPP 3.4 挡板未找到匹配的活动客户端连接');
    }
    const refNum = Math.floor(1 + Math.random() * 250);
    const prepared = prepareSmsSegments(params.content, {
      encodingMode: params.encodingMode ?? 'auto',
      udhMode: params.udhMode ?? '6byte',
      refNum,
    });
    const tpUdhi = prepared.chunks.length > 1 ? 1 : 0;
    for (const seg of prepared.chunks) {
      const pdu = encodeSmppDeliverSm({
        sequenceNumber: this.seqGen.next(),
        sourceAddr: params.srcPhone,
        destAddr: params.destId,
        esmClass: tpUdhi === 1 ? 0x40 : 0x00,
        dataCoding: seg.msgFmt,
        shortMessage: seg.payloadBytes,
      });
      this.sendFrame(targetSocket, pdu, true);
    }
    return prepared.chunks.length;
  }
}
