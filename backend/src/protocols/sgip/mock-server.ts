import net from 'node:net';
import {
  LongSmsReassembler,
  type EncodingMode,
  type MockGatewayConfig,
  type MockInboxItem,
  type UdhMode,
} from '@sms-lab/shared';
import {
  buildMockInboxItem,
  formatTimestampMMDDHHMMSS,
  prepareSmsSegments,
  SequenceGenerator,
} from '../codec-helper.js';
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import {
  decodeSgipBind,
  decodeSgipHeader,
  decodeSgipSubmit,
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

export class SgipMockServer {
  private config: MockGatewayConfig;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly reassembler = new LongSmsReassembler();
  private readonly seqGen = new SequenceGenerator();
  private readonly timers = new Set<NodeJS.Timeout>();
  private rateWindowStartMs = Date.now();
  private rateWindowCount = 0;
  private handler: SgipMockHandler;

  // Persistent reverse connection to SP callback server for pushing SGIP_REPORT
  private callbackSocket: net.Socket | null = null;
  private callbackBound = false;
  private callbackConnecting: Promise<net.Socket> | null = null;
  private callbackIdleTimer: NodeJS.Timeout | null = null;

  constructor(initialConfig: MockGatewayConfig, handler: SgipMockHandler) {
    this.config = { ...initialConfig };
    this.handler = handler;
  }

  getConfig(): MockGatewayConfig {
    return {
      ...this.config,
      activeSessions: this.sockets.size,
    };
  }

  updateConfig(patch: Partial<MockGatewayConfig>): MockGatewayConfig {
    const hostChanged =
      (patch.sgipCallbackHost && patch.sgipCallbackHost !== this.config.sgipCallbackHost) ||
      (patch.sgipCallbackPort && patch.sgipCallbackPort !== this.config.sgipCallbackPort);
    this.config = { ...this.config, ...patch };
    if (hostChanged && this.callbackSocket) {
      this.callbackSocket.destroy();
      this.callbackSocket = null;
      this.callbackBound = false;
    }
    return this.getConfig();
  }

  async start(): Promise<void> {
    if (this.server) return;
    await new Promise<void>((resolve, reject) => {
      const srv = net.createServer((socket) => this.handleConnection(socket));
      srv.once('error', (err) => {
        this.config.running = false;
        this.config.lastError = err.message;
        reject(err);
      });
      srv.listen(this.config.port, this.config.host, () => {
        this.server = srv;
        this.config.running = true;
        this.config.lastError = undefined;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.callbackIdleTimer) {
      clearTimeout(this.callbackIdleTimer);
      this.callbackIdleTimer = null;
    }
    if (this.callbackSocket) {
      this.callbackSocket.destroy();
      this.callbackSocket = null;
      this.callbackBound = false;
    }
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.config.running = false;
    this.reassembler.clear();
  }

  private scheduleTimer(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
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
    this.sockets.add(socket);
    const parser = new LengthPrefixedFrameParser(20, 65536);

    socket.on('data', (chunk) => {
      try {
        const frames = parser.push(chunk);
        for (const frame of frames) {
          this.handler.onPacket?.('inbound', frame);
          this.handleFrame(socket, frame);
        }
      } catch {
        socket.destroy();
      }
    });
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => this.sockets.delete(socket));
  }

  private sendFrame(socket: net.Socket, frame: Buffer): void {
    if (socket.destroyed) return;
    this.handler.onPacket?.('outbound', frame);
    socket.write(frame);
  }

  private handleFrame(socket: net.Socket, frame: Buffer): void {
    const header = decodeSgipHeader(frame);

    switch (header.commandId) {
      case SGIP_CMD.BIND: {
        decodeSgipBind(frame);
        this.sendFrame(
          socket,
          encodeSgipResultResp(SGIP_CMD.BIND_RESP, {
            seq: header.seq,
            result: 0,
            reserve: '',
          })
        );
        break;
      }

      case SGIP_CMD.SUBMIT: {
        const sub = decodeSgipSubmit(frame);
        this.config.totalReceived++;

        let resultCode = 0;
        if (!this.checkRateLimit()) {
          resultCode = 11; // 节点忙
        } else if (
          this.config.submitFailRate > 0 &&
          Math.random() < this.config.submitFailRate
        ) {
          resultCode = this.config.submitErrorCode || 11;
        }
        if (resultCode !== 0) this.config.totalFailed++;

        const sendResp = () => {
          this.sendFrame(
            socket,
            encodeSgipResultResp(SGIP_CMD.SUBMIT_RESP, {
              seq: sub.seq,
              result: resultCode,
              reserve: '',
            })
          );
        };

        if (this.config.submitDelayMs > 0) {
          this.scheduleTimer(sendResp, this.config.submitDelayMs);
        } else {
          sendResp();
        }

        if (resultCode === 0) {
          const msgId = sgipSeqToKey(sub.seq);
          const phones = sub.userNumbers.length > 0 ? sub.userNumbers : [''];
          for (const phone of phones) {
            const item = buildMockInboxItem({
              protocol: 'sgip12',
              phone,
              spId: sub.spNumber,
              msgId,
              msgFmt: sub.messageCoding,
              tpUdhi: sub.tpUdhi,
              rawPayload: new Uint8Array(sub.messageContent),
              reassembler: this.reassembler,
            });
            this.handler.onInboxItem(item);
          }

          if (sub.reportFlag !== 2 && this.config.sgipCallbackPort) {
            const delay = Math.max(0, this.config.reportDelayMs);
            this.scheduleTimer(() => {
              for (const phone of phones) {
                this.pushReport(sub.seq, phone).catch(() => {});
              }
            }, delay);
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

  private async ensureCallbackConnection(): Promise<net.Socket> {
    if (this.callbackSocket && !this.callbackSocket.destroyed && this.callbackBound) {
      return this.callbackSocket;
    }
    if (this.callbackConnecting) {
      return this.callbackConnecting;
    }

    const cbHost = this.config.sgipCallbackHost || '127.0.0.1';
    const cbPort = this.config.sgipCallbackPort || 8802;

    this.callbackConnecting = new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: cbHost, port: cbPort });
      sock.setNoDelay(true);
      const parser = new LengthPrefixedFrameParser(20, 65536);
      let resolved = false;

      const timer = setTimeout(() => {
        if (!resolved) {
          sock.destroy();
          reject(new Error('SGIP reverse callback BIND timeout'));
        }
      }, 5000);

      sock.once('error', (err) => {
        clearTimeout(timer);
        this.callbackSocket = null;
        this.callbackBound = false;
        if (!resolved) reject(err);
      });

      sock.on('close', () => {
        clearTimeout(timer);
        if (this.callbackSocket === sock) {
          this.callbackSocket = null;
          this.callbackBound = false;
        }
      });

      sock.once('connect', () => {
        const bindPkt = encodeSgipBind({
          seq: this.nextSeq(),
          loginType: 2, // SMG -> SP
          loginName: 'sgip-smg',
          loginPassword: 'mock',
          reserve: '',
        });
        this.handler.onPacket?.('outbound', bindPkt);
        sock.write(bindPkt);
      });

      sock.on('data', (chunk) => {
        try {
          const frames = parser.push(chunk);
          for (const frame of frames) {
            this.handler.onPacket?.('inbound', frame);
            const hdr = decodeSgipHeader(frame);
            if (hdr.commandId === SGIP_CMD.BIND_RESP && !resolved) {
              clearTimeout(timer);
              resolved = true;
              this.callbackSocket = sock;
              this.callbackBound = true;
              resolve(sock);
            }
          }
        } catch {
          sock.destroy();
        }
      });
    }).finally(() => {
      this.callbackConnecting = null;
    });

    return this.callbackConnecting;
  }

  private async pushReport(submitSeq: SgipSeqNum, phone: string): Promise<void> {
    if (!this.config.running) return;
    const sock = await this.ensureCallbackConnection();
    if (sock.destroyed) return;

    const fail =
      this.config.reportFailRate > 0 && Math.random() < this.config.reportFailRate;

    const rpt = encodeSgipReport({
      seq: this.nextSeq(),
      submitSeq,
      reportType: 0,
      userNumber: phone,
      state: fail ? 2 : 0,
      errorCode: fail ? 28 : 0,
      reserve: '',
    });
    this.config.totalReportsSent++;
    this.handler.onPacket?.('outbound', rpt);
    sock.write(rpt);

    // Close idle reverse socket after 5s of inactivity so tests exit cleanly
    if (this.callbackIdleTimer) clearTimeout(this.callbackIdleTimer);
    this.callbackIdleTimer = setTimeout(() => {
      if (this.callbackSocket && !this.callbackSocket.destroyed) {
        this.callbackSocket.end();
        this.callbackSocket = null;
        this.callbackBound = false;
      }
    }, 5000);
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
  }): Promise<number> {
    if (!this.config.running) {
      throw new Error('SGIP 1.2 Mock 网关未运行');
    }
    const sock = await this.ensureCallbackConnection();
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
      this.handler.onPacket?.('outbound', dlv);
      sock.write(dlv);
    }
    if (this.callbackIdleTimer) clearTimeout(this.callbackIdleTimer);
    this.callbackIdleTimer = setTimeout(() => {
      if (this.callbackSocket && !this.callbackSocket.destroyed) {
        this.callbackSocket.end();
        this.callbackSocket = null;
        this.callbackBound = false;
      }
    }, 5000);
    return split.chunks.length;
  }
}
