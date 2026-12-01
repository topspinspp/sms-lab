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
  formatSubmitTimeYYMMDDHHMM,
  prepareSmsSegments,
  SequenceGenerator,
} from '../codec-helper.js';
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import {
  computeCmppAuthIsmg,
  decodeCmppConnect,
  decodeCmppHeader,
  decodeCmppSubmit,
  encodeCmppActiveTestResp,
  encodeCmppConnectResp,
  encodeCmppDeliver,
  encodeCmppEmptyBody,
  encodeCmppSubmitResp,
  generateCmppMsgId,
} from './codec.js';
import { CMPP_CMD, type CmppVersion } from './constants.js';

export interface MockInboxHandler {
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (dir: 'inbound' | 'outbound', frame: Buffer) => void;
}

export class CmppMockServer {
  private readonly version: CmppVersion;
  private config: MockGatewayConfig;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly reassembler = new LongSmsReassembler();
  private readonly seqGen = new SequenceGenerator();
  private readonly timers = new Set<NodeJS.Timeout>();
  private rateWindowStartMs = Date.now();
  private rateWindowCount = 0;
  private handler: MockInboxHandler;

  constructor(
    version: CmppVersion,
    initialConfig: MockGatewayConfig,
    handler: MockInboxHandler
  ) {
    this.version = version;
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
    this.config = { ...this.config, ...patch };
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
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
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

  private sendFrame(socket: net.Socket, frame: Buffer): void {
    if (socket.destroyed) return;
    this.handler.onPacket?.('outbound', frame);
    socket.write(frame);
  }

  private handleConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    this.sockets.add(socket);
    const parser = new LengthPrefixedFrameParser();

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

    socket.on('close', () => {
      this.sockets.delete(socket);
    });
    socket.on('error', () => {
      this.sockets.delete(socket);
    });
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

  private handleFrame(socket: net.Socket, frame: Buffer): void {
    const header = decodeCmppHeader(frame);

    switch (header.commandId) {
      case CMPP_CMD.CONNECT: {
        const req = decodeCmppConnect(frame);
        const authIsmg = computeCmppAuthIsmg(
          0,
          req.authenticatorSource,
          'mock-secret',
          this.version
        );
        const resp = encodeCmppConnectResp(
          {
            sequenceId: req.sequenceId,
            status: 0,
            authenticatorISMG: authIsmg,
            version: this.version === 'cmpp3' ? 0x30 : 0x20,
          },
          this.version
        );
        this.sendFrame(socket, resp);
        break;
      }

      case CMPP_CMD.SUBMIT: {
        const sub = decodeCmppSubmit(frame, this.version);
        this.config.totalReceived++;

        let resultCode = 0;
        if (!this.checkRateLimit()) {
          resultCode = 8; // 流量控制错
        } else if (
          this.config.submitFailRate > 0 &&
          Math.random() < this.config.submitFailRate
        ) {
          resultCode = this.config.submitErrorCode || 8;
        }
        if (resultCode !== 0) {
          this.config.totalFailed++;
        }

        const msgId = generateCmppMsgId(this.version === 'cmpp3' ? 3 : 2);
        const msgIdHex = msgId.toString('hex');

        const sendSubmitResp = () => {
          const resp = encodeCmppSubmitResp(
            {
              sequenceId: sub.sequenceId,
              msgId,
              result: resultCode,
            },
            this.version
          );
          this.sendFrame(socket, resp);
        };

        if (this.config.submitDelayMs > 0) {
          this.scheduleTimer(sendSubmitResp, this.config.submitDelayMs);
        } else {
          sendSubmitResp();
        }

        if (resultCode === 0) {
          this.recordInbox(sub, msgIdHex);

          if (sub.registeredDelivery === 1) {
            const reportDelay = Math.max(0, this.config.reportDelayMs);
            const phones = sub.destTerminalIds.length > 0 ? sub.destTerminalIds : [''];
            const sendReport = () => {
              if (socket.destroyed) return;
              const ts = formatSubmitTimeYYMMDDHHMM();
              for (const destPhone of phones) {
                const failReport =
                  this.config.reportFailRate > 0 &&
                  Math.random() < this.config.reportFailRate;
                const stat = failReport
                  ? (this.config.reportErrorStat || 'UNDELIV').slice(0, 7)
                  : 'DELIVRD';
                const deliver = encodeCmppDeliver(
                  {
                    sequenceId: this.seqGen.next(),
                    msgId: generateCmppMsgId(9),
                    destId: sub.srcId,
                    serviceId: sub.serviceId,
                    tpPid: 0,
                    tpUdhi: 0,
                    msgFmt: 0,
                    srcTerminalId: destPhone,
                    srcTerminalType: 0,
                    registeredDelivery: 1,
                    msgContent: Buffer.alloc(0),
                    report: {
                      msgId,
                      stat,
                      submitTime: ts,
                      doneTime: ts,
                      destTerminalId: destPhone,
                      smscSequence: sub.sequenceId,
                    },
                    reserveOrLinkId: '',
                  },
                  this.version
                );
                this.config.totalReportsSent++;
                this.sendFrame(socket, deliver);
              }
            };
            this.scheduleTimer(sendReport, reportDelay);
          }
        }
        break;
      }

      case CMPP_CMD.ACTIVE_TEST: {
        this.sendFrame(socket, encodeCmppActiveTestResp(header.sequenceId, 0));
        break;
      }

      case CMPP_CMD.TERMINATE: {
        this.sendFrame(
          socket,
          encodeCmppEmptyBody(CMPP_CMD.TERMINATE_RESP, header.sequenceId)
        );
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
  }): number {
    const targetSocket = Array.from(this.sockets).find((s) => !s.destroyed);
    if (!targetSocket) {
      throw new Error(`${this.version.toUpperCase()} Mock 网关当前无活动客户端连接`);
    }
    const refNum = Math.floor(1 + Math.random() * 250);
    const split = prepareSmsSegments(params.content, {
      encodingMode: params.encodingMode ?? 'auto',
      udhMode: params.udhMode ?? '6byte',
      refNum,
    });
    const tpUdhi = split.chunks.length > 1 ? 1 : 0;
    for (const chunk of split.chunks) {
      const deliver = encodeCmppDeliver(
        {
          sequenceId: this.seqGen.next(),
          msgId: generateCmppMsgId(7),
          destId: params.destId,
          serviceId: 'SMSLAB',
          tpPid: 0,
          tpUdhi,
          msgFmt: chunk.msgFmt,
          srcTerminalId: params.srcPhone,
          srcTerminalType: 0,
          registeredDelivery: 0,
          msgContent: Buffer.from(chunk.payloadBytes),
          reserveOrLinkId: '',
        },
        this.version
      );
      this.sendFrame(targetSocket, deliver);
    }
    return split.chunks.length;
  }

  private recordInbox(sub: ReturnType<typeof decodeCmppSubmit>, msgIdHex: string): void {
    const phones = sub.destTerminalIds.length > 0 ? sub.destTerminalIds : [''];
    for (const phone of phones) {
      const item = buildMockInboxItem({
        protocol: this.version,
        phone,
        spId: sub.srcId,
        msgId: msgIdHex,
        msgFmt: sub.msgFmt,
        tpUdhi: sub.tpUdhi,
        rawPayload: new Uint8Array(sub.msgContent),
        reassembler: this.reassembler,
        pkTotalHint: sub.pkTotal,
        pkNumberHint: sub.pkNumber,
      });
      this.handler.onInboxItem(item);
    }
  }
}
