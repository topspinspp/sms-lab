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
import {
  buildMockInboxItem,
  decodeSmsBody,
  formatSubmitTimeYYMMDDHHMM,
  formatTimestampYYYYMMDDHHMMSS,
  prepareSmsSegments,
  SequenceGenerator,
} from '../codec-helper.js';
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import { DelayWheel } from '../../mock/delay-wheel.js';
import { ReportRespLatencyTracker } from '../../mock/report-resp-tracker.js';
import {
  normalizeRemoteIp,
  type StubEngine,
} from '../../mock/stub-engine.js';
import {
  computeSmgpAuthClient,
  computeSmgpAuthServer,
  decodeSmgpHeader,
  decodeSmgpLogin,
  decodeSmgpSubmit,
  decodeSmgpSubmitFast,
  encodeSmgpDeliver,
  encodeSmgpEmptyBody,
  encodeSmgpLoginResp,
  encodeSmgpStatusReportContent,
  encodeSmgpSubmitResp,
  generateSmgpMsgId,
  getSmgpTlvUInt8,
  makeUInt8Tlv,
  type SmgpTlv,
} from './codec.js';
import { SMGP_CMD, SMGP_TLV_TAG } from './constants.js';

export interface SmgpMockHandler {
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (dir: 'inbound' | 'outbound', frame: Buffer) => void;
}

interface InternalSessionMeta extends Omit<StubSessionInfo, 'lastActiveAt'> {
  lastActiveMs: number;
  matchedAccount?: StubAccount;
  blackhole?: boolean;
  missedHeartbeats?: number;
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

export class SmgpMockServer {
  private config: MockGatewayConfig;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly sessions = new Map<net.Socket, InternalSessionMeta>();
  private readonly reassembler = new LongSmsReassembler();
  private readonly seqGen = new SequenceGenerator();
  private readonly wheel = new DelayWheel(10, 4096, 250_000);
  private readonly reportRespTracker = new ReportRespLatencyTracker();
  private tpsTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private prevReceived = 0;
  private prevReports = 0;
  private readonly errorCounts = new Map<string, number>();
  private readonly accountCounters = new Map<string, AccountCounter>();
  private rateWindowStartMs = Date.now();
  private rateWindowCount = 0;
  private handler: SmgpMockHandler;
  private readonly stubEngine?: StubEngine;

  constructor(
    initialConfig: MockGatewayConfig,
    handler: SmgpMockHandler,
    stubEngine?: StubEngine
  ) {
    this.config = {
      id: initialConfig.id ?? 'mock-smgp3',
      isBuiltin: initialConfig.isBuiltin ?? true,
      authMode: initialConfig.authMode ?? 'permissive',
      defaultSecret: initialConfig.defaultSecret ?? 'mock-secret',
      performanceMode: initialConfig.performanceMode ?? false,
      submitDelayJitterMs: initialConfig.submitDelayJitterMs ?? 0,
      slowResponseRate: initialConfig.slowResponseRate ?? 0,
      slowResponseDelayMs: initialConfig.slowResponseDelayMs ?? 0,
      maxWriteBufferBytes: initialConfig.maxWriteBufferBytes ?? 8 * 1024 * 1024,
      totalBackpressureDropped: initialConfig.totalBackpressureDropped ?? 0,
      ...initialConfig,
    };
    this.handler = handler;
    this.stubEngine = stubEngine;
  }

  private get instanceId(): string {
    return this.config.id ?? 'mock-smgp3';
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
      id: this.instanceId,
      activeSessions: this.sockets.size,
      reportRespLatency: this.reportRespTracker.getLatestSecond(),
      reportRespLatencyOverall: this.reportRespTracker.getOverall(),
      reportRespPending: this.reportRespTracker.getPendingCount(),
      errorCodeCounts: Object.fromEntries(this.errorCounts),
      accountStats,
      sessions: Array.from(this.sessions.values()).map(
        ({ matchedAccount: _m, lastActiveMs, ...rest }) => ({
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
        this.sendFrame(sock, encodeSmgpEmptyBody(SMGP_CMD.EXIT, this.seqGen.next()));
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
        const missed = sess.missedHeartbeats ?? 0;
        if (missed >= maxMissed) {
          this.recordErrorCode('HEARTBEAT_TIMEOUT', sess.account);
          this.terminateSocket(sock, 'graceful');
          continue;
        }
        sess.missedHeartbeats = missed + 1;
        this.sendFrame(sock, encodeSmgpEmptyBody(SMGP_CMD.ACTIVE_TEST, this.seqGen.next()));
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
        });
        this.server = srv;
        this.config.running = true;
        this.config.lastError = undefined;
        this.prevReceived = this.config.totalReceived;
        this.prevReports = this.config.totalReportsSent;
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
        this.tpsTimer.unref();
        this.syncServerHeartbeatTimer();
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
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
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.sessions.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.config.running = false;
    this.reassembler.clear();
    this.reportRespTracker.reset();
  }

  private scheduleTimer(fn: () => void, ms: number, socket?: net.Socket): boolean {
    return this.wheel.schedule(fn, ms, socket);
  }

  private checkRateLimit(): boolean {
    if (this.config.maxTps <= 0) return true;
    const now = Date.now();
    if (now - this.rateWindowStartMs >= 1000) {
      this.rateWindowStartMs = now;
      this.rateWindowCount = 0;
    }
    this.rateWindowCount++;
    return this.rateWindowCount <= this.config.maxTps;
  }

  private tryWriteFrame(socket: net.Socket, frame: Buffer, critical = false): boolean {
    if (socket.destroyed) return false;
    const limit = this.config.maxWriteBufferBytes ?? 8 * 1024 * 1024;
    const threshold = critical ? limit * 2 : limit;
    if (limit > 0 && socket.writableLength > threshold) {
      this.config.totalBackpressureDropped = (this.config.totalBackpressureDropped ?? 0) + 1;
      this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
      this.recordErrorCode('BACKPRESSURE_DROP');
      return false;
    }
    if (!this.config.performanceMode && this.handler.onPacket) {
      this.handler.onPacket('outbound', frame);
    }
    socket.write(frame);
    return true;
  }

  private sendFrame(socket: net.Socket, frame: Buffer): void {
    this.tryWriteFrame(socket, frame, true);
  }

  private handleConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    this.sockets.add(socket);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.sessions.set(socket, {
      sessionId: crypto.randomUUID(),
      remoteIp: normalizeRemoteIp(socket.remoteAddress),
      remotePort: socket.remotePort ?? 0,
      account: '',
      authenticated: false,
      connectedAt: nowIso,
      lastActiveMs: nowMs,
      receivedCount: 0,
      failedCount: 0,
    });
    const parser = new LengthPrefixedFrameParser();

    socket.on('data', (chunk) => {
      if (!socket.destroyed) socket.cork();
      try {
        const perf = Boolean(this.config.performanceMode);
        parser.pushInto(chunk, (frame) => {
          if (!perf && this.handler.onPacket) {
            this.handler.onPacket('inbound', Buffer.from(frame));
          }
          this.handleFrame(socket, frame);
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

  private countActiveAccountSessions(account: string): number {
    let cnt = 0;
    for (const s of this.sessions.values()) {
      if (s.authenticated && s.account === account) cnt++;
    }
    return cnt;
  }

  private handleFrame(socket: net.Socket, frame: Buffer): void {
    const header = decodeSmgpHeader(frame);
    const session = this.sessions.get(socket);
    if (session) {
      session.lastActiveMs = Date.now();
    }

    switch (header.requestId) {
      case SMGP_CMD.LOGIN: {
        const req = decodeSmgpLogin(frame);
        const tsStr = String(req.timestamp).padStart(10, '0');
        const authMode = this.config.authMode ?? 'permissive';
        const defaultSecret = this.config.defaultSecret ?? 'mock-secret';

        const authRes = this.stubEngine
          ? this.stubEngine.authenticate({
              instanceId: this.instanceId,
              protocol: 'smgp3',
              authMode,
              defaultSecret,
              account: req.clientId,
              remoteIp: session?.remoteIp ?? normalizeRemoteIp(socket.remoteAddress),
              activeAccountConnections: this.countActiveAccountSessions(req.clientId),
              verifyCredentials: (secret) => {
                const expected = computeSmgpAuthClient(req.clientId, secret, tsStr);
                return Buffer.compare(expected, req.authenticatorClient) === 0;
              },
            })
          : { ok: true, statusCode: 0, secretUsed: defaultSecret, matchedAccount: undefined };

        if (session) {
          session.account = req.clientId;
          session.authenticated = authRes.ok;
          session.matchedAccount = authRes.matchedAccount;
        }

        const authSrv = computeSmgpAuthServer(
          authRes.statusCode,
          req.authenticatorClient,
          authRes.secretUsed
        );
        this.sendFrame(
          socket,
          encodeSmgpLoginResp({
            sequenceId: req.sequenceId,
            status: authRes.statusCode,
            authenticatorServer: authSrv,
            serverVersion: 0x30,
          })
        );
        if (!authRes.ok) {
          this.recordErrorCode(`AUTH_${authRes.statusCode}`);
          socket.end();
        }
        break;
      }

      case SMGP_CMD.SUBMIT: {
        if (this.config.blackholeMode || session?.blackhole) {
          this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
          return;
        }
        const perf = Boolean(this.config.performanceMode);
        const fullSub = perf ? null : decodeSmgpSubmit(frame);
        const fastSub = fullSub ? null : decodeSmgpSubmitFast(frame);
        const sequenceId = fullSub ? fullSub.sequenceId : fastSub!.sequenceId;
        const needReport = fullSub ? fullSub.needReport : fastSub!.needReport;
        const msgFormat = fullSub ? fullSub.msgFormat : fastSub!.msgFormat;
        const srcTermId = fullSub ? fullSub.srcTermId : fastSub!.srcTermId;
        const destTermIds = fullSub ? fullSub.destTermIds : fastSub!.destTermIds;

        if ((this.config.authMode ?? 'permissive') === 'strict' && !session?.authenticated) {
          this.sendFrame(
            socket,
            encodeSmgpSubmitResp({
              sequenceId,
              msgId: Buffer.alloc(10),
              status: 21,
            })
          );
          this.recordErrorCode(21, session?.account);
          return;
        }

        const accName = session?.account ?? '';
        const accCounter = this.getOrCreateAccCounter(accName);
        this.config.totalReceived++;
        if (session) session.receivedCount++;
        accCounter.received++;

        const instanceThrottled = !this.checkRateLimit();
        const quotaRes = this.stubEngine
          ? this.stubEngine.checkAccountRateAndQuota(this.instanceId, 'smgp3', accName)
          : { allowed: true, dailyUsed: accCounter.received };
        accCounter.dailyUsed = quotaRes.dailyUsed;
        const throttled = instanceThrottled || !quotaRes.allowed;
        if (throttled) {
          this.config.totalThrottled = (this.config.totalThrottled ?? 0) + 1;
          if (session) session.throttledCount = (session.throttledCount ?? 0) + 1;
          accCounter.throttled++;
        }

        const udhi = fullSub
          ? (getSmgpTlvUInt8(fullSub.tlvs, SMGP_TLV_TAG.TP_UDHI) ?? 0)
          : fastSub!.udhi;
        const phones = destTermIds.length > 0 ? destTermIds : [''];

        const needContent =
          this.stubEngine?.hasContentKeywordRule(this.instanceId, 'smgp3') ?? false;
        const getContent = needContent
          ? (): string => {
              const rawBytes = fullSub
                ? new Uint8Array(fullSub.msgContent)
                : new Uint8Array(
                    frame.subarray(
                      fastSub!.contentOffset,
                      fastSub!.contentOffset + fastSub!.contentLength
                    )
                  );
              const parsedUdh = udhi === 1 ? parseUdh(rawBytes) : null;
              return decodeSmsBody(parsedUdh ? parsedUdh.bodyBytes : rawBytes, msgFormat);
            }
          : undefined;

        let segIdx: number | undefined = fullSub
          ? getSmgpTlvUInt8(fullSub.tlvs, SMGP_TLV_TAG.PK_NUMBER)
          : undefined;
        let segTotal: number | undefined = fullSub
          ? getSmgpTlvUInt8(fullSub.tlvs, SMGP_TLV_TAG.PK_TOTAL)
          : undefined;
        if ((this.config.failSegmentIndex ?? 0) > 0 && udhi === 1 && !segIdx) {
          const rawBytes = new Uint8Array(
            frame.subarray(fastSub!.contentOffset, fastSub!.contentOffset + fastSub!.contentLength)
          );
          const u = parseUdh(rawBytes);
          if (u) {
            segIdx = u.seq;
            segTotal = u.total;
          }
        }

        const decision = this.stubEngine
          ? this.stubEngine.evaluateSubmit({
              instanceId: this.instanceId,
              protocol: 'smgp3',
              config: this.config,
              phones,
              account: accName,
              throttled,
              defaultThrottleCode: 1,
              defaultReportErrorCode: 5,
              segmentIndex: segIdx,
              totalSegments: segTotal,
              getContent,
            })
          : {
              submitAction: 'accept' as const,
              submitErrorCode: throttled ? 1 : this.config.submitErrorCode || 1,
              submitDelayMs: this.config.submitDelayMs,
              reportAction: 'deliver' as const,
              reportStat: 'DELIVRD',
              reportErrorCode: 0,
              reportDelayMs: this.config.reportDelayMs,
            };

        if (decision.submitAction === 'timeout') {
          this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
          this.config.totalFailed++;
          if (session) session.failedCount++;
          accCounter.failed++;
          this.recordErrorCode('TIMEOUT_DROP', accName);
          return;
        }

        let status = decision.submitAction === 'reject' ? decision.submitErrorCode : 0;
        if (!this.stubEngine) {
          if (throttled) {
            status = 1;
          } else if (
            this.config.submitFailRate > 0 &&
            Math.random() < this.config.submitFailRate
          ) {
            status = this.config.submitErrorCode || 1;
          }
        }
        if (status !== 0) {
          this.config.totalFailed++;
          if (session) session.failedCount++;
          accCounter.failed++;
          this.recordErrorCode(
            quotaRes.reason === 'account_quota' ? 'ACCOUNT_QUOTA' : status,
            accName
          );
        } else {
          accCounter.accepted++;
        }

        const msgId = generateSmgpMsgId(1);

        const sendResp = () => {
          this.tryWriteFrame(
            socket,
            encodeSmgpSubmitResp({
              sequenceId,
              msgId,
              status,
            }),
            true
          );
        };

        if (decision.submitDelayMs > 0) {
          if (!this.scheduleTimer(sendResp, decision.submitDelayMs, socket)) {
            sendResp();
          }
        } else {
          sendResp();
        }

        if (status === 0) {
          if (fullSub) {
            const msgIdHex = msgId.toString('hex');
            const pkTotal = getSmgpTlvUInt8(fullSub.tlvs, SMGP_TLV_TAG.PK_TOTAL) ?? 1;
            const pkNumber = getSmgpTlvUInt8(fullSub.tlvs, SMGP_TLV_TAG.PK_NUMBER) ?? 1;
            for (const phone of phones) {
              const item = buildMockInboxItem({
                protocol: 'smgp3',
                phone,
                spId: srcTermId,
                msgId: msgIdHex,
                msgFmt: msgFormat,
                tpUdhi: udhi,
                rawPayload: new Uint8Array(fullSub.msgContent),
                reassembler: this.reassembler,
                pkTotalHint: pkTotal,
                pkNumberHint: pkNumber,
              });
              this.handler.onInboxItem(item);
            }
          }

          if (needReport === 1) {
            for (const phone of phones) {
              const rptPlan =
                phones.length > 1 && this.stubEngine
                  ? this.stubEngine.evaluateReportForPhone({
                      instanceId: this.instanceId,
                      protocol: 'smgp3',
                      config: this.config,
                      phone,
                      account: session?.account ?? '',
                      defaultReportErrorCode: 5,
                      getContent,
                    })
                  : decision;

              if (rptPlan.reportAction === 'drop') {
                this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
                continue;
              }
              const fail = rptPlan.reportAction === 'fail';
              const stat = fail ? (rptPlan.reportStat || 'UNDELIV').slice(0, 7) : 'DELIVRD';
              const errStr = fail
                ? String(rptPlan.reportErrorCode ?? 5).padStart(3, '0').slice(0, 3)
                : '000';
              const delay = Math.max(0, rptPlan.reportDelayMs);
              const scheduled = this.scheduleTimer(
                () => {
                  if (socket.destroyed) return;
                  const ts = formatSubmitTimeYYMMDDHHMM();
                  const nowFull = formatTimestampYYYYMMDDHHMMSS();
                  const reportContent = encodeSmgpStatusReportContent({
                    msgId,
                    submitDate: ts,
                    doneDate: ts,
                    stat,
                    err: errStr,
                  });
                  const deliverSeq = this.seqGen.next();
                  const deliver = encodeSmgpDeliver({
                    sequenceId: deliverSeq,
                    msgId: generateSmgpMsgId(9),
                    isReport: 1,
                    msgFormat: 0,
                    recvTime: nowFull,
                    srcTermId: phone,
                    destTermId: srcTermId,
                    msgContent: reportContent,
                    reserve: '',
                    tlvs: [],
                  });
                  if (this.tryWriteFrame(socket, deliver)) {
                    this.reportRespTracker.markSent(socket, deliverSeq);
                    this.config.totalReportsSent++;
                    if (session) session.reportsSentCount = (session.reportsSentCount ?? 0) + 1;
                    accCounter.reportsSent++;
                  }
                },
                delay,
                socket
              );
              if (!scheduled) {
                this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
              }
            }
          }
        }
        break;
      }

      case SMGP_CMD.DELIVER_RESP: {
        this.reportRespTracker.markAcked(socket, header.sequenceId);
        break;
      }

      case SMGP_CMD.ACTIVE_TEST: {
        if (this.config.blackholeMode || session?.blackhole) return;
        this.sendFrame(
          socket,
          encodeSmgpEmptyBody(SMGP_CMD.ACTIVE_TEST_RESP, header.sequenceId)
        );
        break;
      }

      case SMGP_CMD.ACTIVE_TEST_RESP: {
        if (session) session.missedHeartbeats = 0;
        break;
      }

      case SMGP_CMD.EXIT: {
        this.sendFrame(socket, encodeSmgpEmptyBody(SMGP_CMD.EXIT_RESP, header.sequenceId));
        socket.end();
        break;
      }
    }
  }

  hasActiveSession(): boolean {
    return this.sockets.size > 0;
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
      throw new Error('SMGP 3.0 Mock 网关未找到匹配的活动客户端连接');
    }
    const refNum = Math.floor(1 + Math.random() * 250);
    const split = prepareSmsSegments(params.content, {
      encodingMode: params.encodingMode ?? 'auto',
      udhMode: params.udhMode ?? '6byte',
      refNum,
    });
    const pkTotal = split.chunks.length;
    const tpUdhi = pkTotal > 1 ? 1 : 0;
    const nowFull = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    for (const chunk of split.chunks) {
      const tlvs: SmgpTlv[] = [
        makeUInt8Tlv(SMGP_TLV_TAG.TP_PID, 0),
        makeUInt8Tlv(SMGP_TLV_TAG.TP_UDHI, tpUdhi),
      ];
      if (pkTotal > 1) {
        tlvs.push(
          makeUInt8Tlv(SMGP_TLV_TAG.PK_TOTAL, pkTotal),
          makeUInt8Tlv(SMGP_TLV_TAG.PK_NUMBER, chunk.index)
        );
      }
      const deliver = encodeSmgpDeliver({
        sequenceId: this.seqGen.next(),
        msgId: generateSmgpMsgId(7),
        isReport: 0,
        msgFormat: chunk.msgFmt,
        recvTime: nowFull,
        srcTermId: params.srcPhone,
        destTermId: params.destId,
        msgContent: Buffer.from(chunk.payloadBytes),
        reserve: '',
        tlvs,
      });
      this.sendFrame(targetSocket, deliver);
    }
    return pkTotal;
  }
}
