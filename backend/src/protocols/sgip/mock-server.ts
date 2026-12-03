import crypto from 'node:crypto';
import net from 'node:net';
import {
  LongSmsReassembler,
  parseUdh,
  type EncodingMode,
  type MockGatewayConfig,
  type MockInboxItem,
  type StubAccount,
  type StubSessionInfo,
  type UdhMode,
} from '@sms-lab/shared';
import {
  buildMockInboxItem,
  decodeSmsBody,
  formatTimestampMMDDHHMMSS,
  prepareSmsSegments,
  SequenceGenerator,
} from '../codec-helper.js';
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import { DelayWheel } from '../../mock/delay-wheel.js';
import {
  normalizeRemoteIp,
  type StubEngine,
} from '../../mock/stub-engine.js';
import {
  decodeSgipBind,
  decodeSgipHeader,
  decodeSgipResultResp,
  decodeSgipSubmit,
  decodeSgipSubmitFast,
  encodeSgipBind,
  encodeSgipDeliver,
  encodeSgipHeaderOnly,
  encodeSgipReport,
  encodeSgipResultResp,
  sgipSeqToKey,
  type SgipSeqNum,
} from './codec.js';
import { SGIP_CMD } from './constants.js';

export interface SgipMockHandler {
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (dir: 'inbound' | 'outbound', frame: Buffer) => void;
}

interface InternalSessionMeta extends Omit<StubSessionInfo, 'lastActiveAt'> {
  lastActiveMs: number;
  matchedAccount?: StubAccount;
}

interface CallbackConnEntry {
  socket: net.Socket | null;
  bound: boolean;
  connecting: Promise<net.Socket> | null;
  idleTimer: NodeJS.Timeout | null;
}

interface CallbackPoolGroup {
  slots: CallbackConnEntry[];
  nextIdx: number;
}

export class SgipMockServer {
  private config: MockGatewayConfig;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly sessions = new Map<net.Socket, InternalSessionMeta>();
  private readonly reassembler = new LongSmsReassembler();
  private readonly seqGen = new SequenceGenerator();
  private readonly wheel = new DelayWheel(10, 4096, 250_000);
  private tpsTimer: NodeJS.Timeout | null = null;
  private prevReceived = 0;
  private prevReports = 0;
  private readonly errorCounts = new Map<string, number>();
  private rateWindowStartMs = Date.now();
  private rateWindowCount = 0;
  private handler: SgipMockHandler;
  private readonly stubEngine?: StubEngine;

  // Per-endpoint multi-connection reverse pool for pushing SGIP_REPORT / DELIVER
  private readonly callbackPool = new Map<string, CallbackPoolGroup>();
  private readonly allCallbackSockets = new Set<net.Socket>();
  private callbackPoolGeneration = 0;

  constructor(
    initialConfig: MockGatewayConfig,
    handler: SgipMockHandler,
    stubEngine?: StubEngine
  ) {
    this.config = {
      id: initialConfig.id ?? 'mock-sgip12',
      isBuiltin: initialConfig.isBuiltin ?? true,
      authMode: initialConfig.authMode ?? 'permissive',
      defaultSecret: initialConfig.defaultSecret ?? 'mock-secret',
      performanceMode: initialConfig.performanceMode ?? false,
      submitDelayJitterMs: initialConfig.submitDelayJitterMs ?? 0,
      slowResponseRate: initialConfig.slowResponseRate ?? 0,
      slowResponseDelayMs: initialConfig.slowResponseDelayMs ?? 0,
      sgipCallbackPoolSize: initialConfig.sgipCallbackPoolSize ?? 1,
      maxWriteBufferBytes: initialConfig.maxWriteBufferBytes ?? 8 * 1024 * 1024,
      totalBackpressureDropped: initialConfig.totalBackpressureDropped ?? 0,
      ...initialConfig,
    };
    this.handler = handler;
    this.stubEngine = stubEngine;
  }

  private get instanceId(): string {
    return this.config.id ?? 'mock-sgip12';
  }

  getConfig(): MockGatewayConfig {
    return {
      ...this.config,
      id: this.instanceId,
      activeSessions: this.sockets.size,
      errorCodeCounts: Object.fromEntries(this.errorCounts),
      sessions: Array.from(this.sessions.values()).map(
        ({ matchedAccount: _m, lastActiveMs, ...rest }) => ({
          ...rest,
          lastActiveAt: new Date(lastActiveMs).toISOString(),
        })
      ),
    };
  }

  updateConfig(patch: Partial<MockGatewayConfig>): MockGatewayConfig {
    const hostChanged =
      (patch.sgipCallbackHost !== undefined &&
        patch.sgipCallbackHost !== this.config.sgipCallbackHost) ||
      (patch.sgipCallbackPort !== undefined &&
        patch.sgipCallbackPort !== this.config.sgipCallbackPort) ||
      (patch.sgipCallbackPoolSize !== undefined &&
        patch.sgipCallbackPoolSize !== this.config.sgipCallbackPoolSize);
    this.config = { ...this.config, ...patch };
    if (hostChanged) {
      this.closeAllCallbackSockets();
    }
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
    this.prevReceived = 0;
    this.prevReports = 0;
    this.errorCounts.clear();
    for (const s of this.sessions.values()) {
      s.receivedCount = 0;
      s.failedCount = 0;
    }
  }

  private recordErrorCode(code: number | string): void {
    const k = String(code);
    this.errorCounts.set(k, (this.errorCounts.get(k) ?? 0) + 1);
  }

  private closeAllCallbackSockets(): void {
    this.callbackPoolGeneration++;
    for (const group of this.callbackPool.values()) {
      for (const entry of group.slots) {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        if (entry.socket) entry.socket.destroy();
      }
    }
    this.callbackPool.clear();
    for (const sock of this.allCallbackSockets) {
      sock.destroy();
    }
    this.allCallbackSockets.clear();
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
        }, 1000);
        this.tpsTimer.unref();
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.tpsTimer) {
      clearInterval(this.tpsTimer);
      this.tpsTimer = null;
    }
    this.config.inboundSubmitTps = 0;
    this.config.outboundReportTps = 0;
    this.wheel.clear();
    this.closeAllCallbackSockets();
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
  }

  private scheduleTimer(fn: () => void, ms: number, socket?: net.Socket): boolean {
    return this.wheel.schedule(fn, ms, socket);
  }

  private nextSeq(): SgipSeqNum {
    const ts = formatTimestampMMDDHHMMSS();
    return {
      nodeId: 3999000001,
      timestamp: ts.num,
      seqId: this.seqGen.next(),
    };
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
    const parser = new LengthPrefixedFrameParser(20, 65536);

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
    });
    socket.on('error', () => {
      this.sockets.delete(socket);
      this.sessions.delete(socket);
    });
  }

  private countActiveAccountSessions(account: string): number {
    let cnt = 0;
    for (const s of this.sessions.values()) {
      if (s.authenticated && s.account === account) cnt++;
    }
    return cnt;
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

  private handleFrame(socket: net.Socket, frame: Buffer): void {
    const header = decodeSgipHeader(frame);
    const session = this.sessions.get(socket);
    if (session) {
      session.lastActiveMs = Date.now();
    }

    switch (header.commandId) {
      case SGIP_CMD.BIND: {
        const req = decodeSgipBind(frame);
        const authMode = this.config.authMode ?? 'permissive';
        const defaultSecret = this.config.defaultSecret ?? 'mock-secret';

        const authRes = this.stubEngine
          ? this.stubEngine.authenticate({
              instanceId: this.instanceId,
              protocol: 'sgip12',
              authMode,
              defaultSecret,
              account: req.loginName,
              remoteIp: session?.remoteIp ?? normalizeRemoteIp(socket.remoteAddress),
              activeAccountConnections: this.countActiveAccountSessions(req.loginName),
              verifyCredentials: (secret) => req.loginPassword === secret,
            })
          : { ok: true, statusCode: 0, secretUsed: defaultSecret, matchedAccount: undefined };

        if (session) {
          session.account = req.loginName;
          session.authenticated = authRes.ok;
          session.matchedAccount = authRes.matchedAccount;
        }

        this.sendFrame(
          socket,
          encodeSgipResultResp(SGIP_CMD.BIND_RESP, {
            seq: header.seq,
            result: authRes.statusCode,
            reserve: '',
          })
        );
        if (!authRes.ok) {
          this.recordErrorCode(`AUTH_${authRes.statusCode}`);
          socket.end();
        }
        break;
      }

      case SGIP_CMD.SUBMIT: {
        const perf = Boolean(this.config.performanceMode);
        const fullSub = perf ? null : decodeSgipSubmit(frame);
        const fastSub = fullSub ? null : decodeSgipSubmitFast(frame);
        const seq = fullSub ? fullSub.seq : fastSub!.seq;
        const spNumber = fullSub ? fullSub.spNumber : fastSub!.spNumber;
        const userNumbers = fullSub ? fullSub.userNumbers : fastSub!.userNumbers;
        const reportFlag = fullSub ? fullSub.reportFlag : fastSub!.reportFlag;
        const tpUdhi = fullSub ? fullSub.tpUdhi : fastSub!.tpUdhi;
        const messageCoding = fullSub ? fullSub.messageCoding : fastSub!.messageCoding;

        if ((this.config.authMode ?? 'permissive') === 'strict' && !session?.authenticated) {
          this.sendFrame(
            socket,
            encodeSgipResultResp(SGIP_CMD.SUBMIT_RESP, {
              seq,
              result: 1,
              reserve: '',
            })
          );
          this.recordErrorCode(1);
          return;
        }

        this.config.totalReceived++;
        if (session) session.receivedCount++;

        const throttled = !this.checkRateLimit();
        if (throttled) {
          this.config.totalThrottled = (this.config.totalThrottled ?? 0) + 1;
        }

        const phones = userNumbers.length > 0 ? userNumbers : [''];
        const needContent =
          this.stubEngine?.hasContentKeywordRule(this.instanceId, 'sgip12') ?? false;
        const getContent = needContent
          ? (): string => {
              const rawBytes = fullSub
                ? new Uint8Array(fullSub.messageContent)
                : new Uint8Array(
                    frame.subarray(
                      fastSub!.contentOffset,
                      fastSub!.contentOffset + fastSub!.contentLength
                    )
                  );
              const parsedUdh = tpUdhi === 1 ? parseUdh(rawBytes) : null;
              return decodeSmsBody(parsedUdh ? parsedUdh.bodyBytes : rawBytes, messageCoding);
            }
          : undefined;

        const decision = this.stubEngine
          ? this.stubEngine.evaluateSubmit({
              instanceId: this.instanceId,
              protocol: 'sgip12',
              config: this.config,
              phones,
              account: session?.account ?? '',
              throttled,
              defaultThrottleCode: 11,
              defaultReportErrorCode: 28,
              getContent,
            })
          : {
              submitAction: 'accept' as const,
              submitErrorCode: throttled ? 11 : this.config.submitErrorCode || 11,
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
          this.recordErrorCode('TIMEOUT_DROP');
          return;
        }

        let resultCode = decision.submitAction === 'reject' ? decision.submitErrorCode : 0;
        if (!this.stubEngine) {
          if (throttled) {
            resultCode = 11;
          } else if (
            this.config.submitFailRate > 0 &&
            Math.random() < this.config.submitFailRate
          ) {
            resultCode = this.config.submitErrorCode || 11;
          }
        }
        if (resultCode !== 0) {
          this.config.totalFailed++;
          if (session) session.failedCount++;
          this.recordErrorCode(resultCode);
        }

        const sendResp = () => {
          this.tryWriteFrame(
            socket,
            encodeSgipResultResp(SGIP_CMD.SUBMIT_RESP, {
              seq,
              result: resultCode,
              reserve: '',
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

        if (resultCode === 0) {
          if (fullSub) {
            const msgId = sgipSeqToKey(seq);
            for (const phone of phones) {
              const item = buildMockInboxItem({
                protocol: 'sgip12',
                phone,
                spId: spNumber,
                msgId,
                msgFmt: messageCoding,
                tpUdhi,
                rawPayload: new Uint8Array(fullSub.messageContent),
                reassembler: this.reassembler,
              });
              this.handler.onInboxItem(item);
            }
          }

          const rawCbHost =
            session?.matchedAccount?.sgipCallbackHost || this.config.sgipCallbackHost || '127.0.0.1';
          const cbHost =
            rawCbHost === 'auto' ? session?.remoteIp || '127.0.0.1' : rawCbHost;
          const cbPort =
            session?.matchedAccount?.sgipCallbackPort || this.config.sgipCallbackPort || 8802;

          if (reportFlag !== 2 && cbPort > 0) {
            for (const phone of phones) {
              const rptPlan =
                phones.length > 1 && this.stubEngine
                  ? this.stubEngine.evaluateReportForPhone({
                      instanceId: this.instanceId,
                      protocol: 'sgip12',
                      config: this.config,
                      phone,
                      account: session?.account ?? '',
                      defaultReportErrorCode: 28,
                      getContent,
                    })
                  : decision;

              if (rptPlan.reportAction === 'drop') {
                this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
                continue;
              }
              const delay = Math.max(0, rptPlan.reportDelayMs);
              const fail = rptPlan.reportAction === 'fail';
              const errCode = fail ? (rptPlan.reportErrorCode ?? 28) : 0;
              const scheduled = this.scheduleTimer(() => {
                this.pushReport(seq, phone, cbHost, cbPort, fail, errCode);
              }, delay);
              if (!scheduled) {
                this.config.totalDropped = (this.config.totalDropped ?? 0) + 1;
              }
            }
          }
        }
        break;
      }

      case SGIP_CMD.UNBIND: {
        this.sendFrame(socket, encodeSgipHeaderOnly(SGIP_CMD.UNBIND_RESP, header.seq));
        socket.end();
        break;
      }
    }
  }

  private getCallbackGroup(key: string): CallbackPoolGroup {
    const targetSize = Math.max(1, Math.min(16, this.config.sgipCallbackPoolSize ?? 1));
    let group = this.callbackPool.get(key);
    if (!group) {
      group = {
        slots: Array.from({ length: targetSize }, () => ({
          socket: null,
          bound: false,
          connecting: null,
          idleTimer: null,
        })),
        nextIdx: 0,
      };
      this.callbackPool.set(key, group);
    } else if (group.slots.length < targetSize) {
      while (group.slots.length < targetSize) {
        group.slots.push({ socket: null, bound: false, connecting: null, idleTimer: null });
      }
    }
    return group;
  }

  private refreshCallbackIdleTimer(entry: CallbackConnEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.socket && !entry.socket.destroyed) {
        entry.socket.end();
        entry.socket = null;
        entry.bound = false;
      }
    }, 5000);
    entry.idleTimer.unref();
  }

  private connectCallbackEntry(
    key: string,
    cbHost: string,
    cbPort: number,
    entry: CallbackConnEntry
  ): Promise<net.Socket> {
    if (entry.socket && !entry.socket.destroyed && entry.bound) {
      return Promise.resolve(entry.socket);
    }
    if (entry.connecting) {
      return entry.connecting;
    }

    const gen = this.callbackPoolGeneration;
    entry.connecting = new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: cbHost, port: cbPort });
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 30_000);
      this.allCallbackSockets.add(sock);
      const parser = new LengthPrefixedFrameParser(20, 65536);
      let settled = false;

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          sock.destroy();
          fail(new Error(`SGIP reverse callback BIND timeout (${key})`));
        }
      }, 5000);
      timer.unref();

      sock.once('error', (err) => {
        clearTimeout(timer);
        this.allCallbackSockets.delete(sock);
        if (entry.socket === sock) {
          entry.socket = null;
          entry.bound = false;
        }
        fail(err);
      });

      sock.on('close', () => {
        clearTimeout(timer);
        this.allCallbackSockets.delete(sock);
        if (entry.socket === sock) {
          entry.socket = null;
          entry.bound = false;
        }
        fail(new Error(`SGIP reverse callback closed before BIND_RESP (${key})`));
      });

      sock.once('connect', () => {
        if (this.callbackPoolGeneration !== gen) {
          sock.destroy();
          fail(new Error('SGIP reverse callback pool invalidated'));
          return;
        }
        const bindPkt = encodeSgipBind({
          seq: this.nextSeq(),
          loginType: 2, // SMG -> SP
          loginName: 'sgip-smg',
          loginPassword: 'mock',
          reserve: '',
        });
        if (!this.config.performanceMode && this.handler.onPacket) {
          this.handler.onPacket('outbound', bindPkt);
        }
        sock.write(bindPkt);
      });

      sock.on('data', (chunk) => {
        try {
          parser.pushInto(chunk, (frame) => {
            if (!this.config.performanceMode && this.handler.onPacket) {
              this.handler.onPacket('inbound', Buffer.from(frame));
            }
            const hdr = decodeSgipHeader(frame);
            if (hdr.commandId === SGIP_CMD.BIND_RESP && !settled) {
              clearTimeout(timer);
              const resp = decodeSgipResultResp(frame);
              if (this.callbackPoolGeneration !== gen) {
                sock.destroy();
                fail(new Error('SGIP reverse callback pool invalidated'));
                return;
              }
              if (resp.result !== 0) {
                sock.destroy();
                fail(new Error(`SGIP reverse callback BIND rejected (${resp.result})`));
                return;
              }
              settled = true;
              entry.socket = sock;
              entry.bound = true;
              resolve(sock);
            }
          });
        } catch (err) {
          sock.destroy();
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }).finally(() => {
      entry.connecting = null;
    });

    return entry.connecting;
  }

  private pickNextSlot(cbHost: string, cbPort: number): {
    key: string;
    group: CallbackPoolGroup;
    entry: CallbackConnEntry;
  } {
    const key = `${cbHost}:${cbPort}`;
    const group = this.getCallbackGroup(key);
    const idx = group.nextIdx % group.slots.length;
    group.nextIdx = (idx + 1) >>> 0;
    return { key, group, entry: group.slots[idx] };
  }

  private async ensureCallbackConnection(cbHost: string, cbPort: number): Promise<net.Socket> {
    const { key, entry } = this.pickNextSlot(cbHost, cbPort);
    return this.connectCallbackEntry(key, cbHost, cbPort, entry);
  }

  private writeReportToSocket(
    sock: net.Socket,
    entry: CallbackConnEntry,
    submitSeq: SgipSeqNum,
    phone: string,
    fail: boolean,
    errCode: number
  ): void {
    if (sock.destroyed || !this.config.running) return;
    const rpt = encodeSgipReport({
      seq: this.nextSeq(),
      submitSeq,
      reportType: 0,
      userNumber: phone,
      state: fail ? 2 : 0,
      errorCode: fail ? errCode : 0,
      reserve: '',
    });
    if (this.tryWriteFrame(sock, rpt)) {
      this.config.totalReportsSent++;
      this.refreshCallbackIdleTimer(entry);
    }
  }

  private pushReport(
    submitSeq: SgipSeqNum,
    phone: string,
    cbHost: string,
    cbPort: number,
    fail: boolean,
    errCode: number
  ): void {
    if (!this.config.running) return;
    const { key, group, entry } = this.pickNextSlot(cbHost, cbPort);
    // Synchronous fast path if selected slot is already connected & bound
    if (entry.socket && !entry.socket.destroyed && entry.bound) {
      this.writeReportToSocket(entry.socket, entry, submitSeq, phone, fail, errCode);
      return;
    }
    // If pool > 1 and another slot is already bound, kick off background connect on `entry` and use ready slot if available
    let readySlot: CallbackConnEntry | undefined;
    if (group.slots.length > 1) {
      readySlot = group.slots.find((s) => s.socket && !s.socket.destroyed && s.bound);
      if (readySlot && readySlot.socket) {
        if (!entry.connecting) {
          this.connectCallbackEntry(key, cbHost, cbPort, entry).catch(() => {});
        }
        this.writeReportToSocket(readySlot.socket, readySlot, submitSeq, phone, fail, errCode);
        return;
      }
    }
    this.connectCallbackEntry(key, cbHost, cbPort, entry)
      .then((sock) => {
        this.writeReportToSocket(sock, entry, submitSeq, phone, fail, errCode);
      })
      .catch(() => {});
  }

  hasActiveSession(): boolean {
    return this.sockets.size > 0;
  }

  async pushMo(params: {
    srcPhone: string;
    destId: string;
    content: string;
    encodingMode?: EncodingMode;
    udhMode?: UdhMode;
    account?: string;
    callbackHost?: string;
    callbackPort?: number;
  }): Promise<number> {
    if (!this.config.running) {
      throw new Error('SGIP 1.2 Mock 网关未运行');
    }
    const matchedAcct = params.account
      ? this.stubEngine?.findAccount(this.instanceId, 'sgip12', params.account)
      : undefined;
    const cbHost =
      params.callbackHost ||
      matchedAcct?.sgipCallbackHost ||
      (this.config.sgipCallbackHost === 'auto' ? '127.0.0.1' : this.config.sgipCallbackHost) ||
      '127.0.0.1';
    const cbPort =
      params.callbackPort || matchedAcct?.sgipCallbackPort || this.config.sgipCallbackPort || 8802;

    const { entry } = this.pickNextSlot(cbHost, cbPort);
    const sock = await this.connectCallbackEntry(`${cbHost}:${cbPort}`, cbHost, cbPort, entry);
    if (sock.destroyed) {
      throw new Error('无法连接到 SGIP 回调监听端口');
    }
    const refNum = Math.floor(1 + Math.random() * 250);
    const split = prepareSmsSegments(params.content, {
      encodingMode: params.encodingMode ?? 'auto',
      udhMode: params.udhMode ?? '6byte',
      refNum,
    });
    const tpUdhi = split.chunks.length > 1 ? 1 : 0;
    for (const chunk of split.chunks) {
      const dlv = encodeSgipDeliver({
        seq: this.nextSeq(),
        userNumber: params.srcPhone,
        spNumber: params.destId,
        tpPid: 0,
        tpUdhi,
        messageCoding: chunk.msgFmt,
        messageContent: Buffer.from(chunk.payloadBytes),
        reserve: '',
      });
      if (!this.config.performanceMode) {
        this.handler.onPacket?.('outbound', dlv);
      }
      sock.write(dlv);
    }
    this.refreshCallbackIdleTimer(entry);
    return split.chunks.length;
  }
}
