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
  computeSmgpAuthServer,
  decodeSmgpHeader,
  decodeSmgpLogin,
  decodeSmgpSubmit,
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

export class SmgpMockServer {
  private config: MockGatewayConfig;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly reassembler = new LongSmsReassembler();
  private readonly seqGen = new SequenceGenerator();
  private readonly timers = new Set<NodeJS.Timeout>();
  private rateWindowStartMs = Date.now();
  private rateWindowCount = 0;
  private handler: SmgpMockHandler;

  constructor(initialConfig: MockGatewayConfig, handler: SmgpMockHandler) {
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
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => this.sockets.delete(socket));
  }

  private handleFrame(socket: net.Socket, frame: Buffer): void {
    const header = decodeSmgpHeader(frame);

    switch (header.requestId) {
      case SMGP_CMD.LOGIN: {
        const req = decodeSmgpLogin(frame);
        const authSrv = computeSmgpAuthServer(0, req.authenticatorClient, 'mock-secret');
        this.sendFrame(
          socket,
          encodeSmgpLoginResp({
            sequenceId: req.sequenceId,
            status: 0,
            authenticatorServer: authSrv,
            serverVersion: 0x30,
          })
        );
        break;
      }

      case SMGP_CMD.SUBMIT: {
        const sub = decodeSmgpSubmit(frame);
        this.config.totalReceived++;

        let status = 0;
        if (!this.checkRateLimit()) {
          status = 1; // 系统忙 / 流控
        } else if (
          this.config.submitFailRate > 0 &&
          Math.random() < this.config.submitFailRate
        ) {
          status = this.config.submitErrorCode || 1;
        }
        if (status !== 0) this.config.totalFailed++;

        const msgId = generateSmgpMsgId(1);
        const msgIdHex = msgId.toString('hex');

        const sendResp = () => {
          this.sendFrame(
            socket,
            encodeSmgpSubmitResp({
              sequenceId: sub.sequenceId,
              msgId,
              status,
            })
          );
        };

        if (this.config.submitDelayMs > 0) {
          this.scheduleTimer(sendResp, this.config.submitDelayMs);
        } else {
          sendResp();
        }

        if (status === 0) {
          const udhi = getSmgpTlvUInt8(sub.tlvs, SMGP_TLV_TAG.TP_UDHI) ?? 0;
          const pkTotal = getSmgpTlvUInt8(sub.tlvs, SMGP_TLV_TAG.PK_TOTAL) ?? 1;
          const pkNumber = getSmgpTlvUInt8(sub.tlvs, SMGP_TLV_TAG.PK_NUMBER) ?? 1;
          const phones = sub.destTermIds.length > 0 ? sub.destTermIds : [''];

          for (const phone of phones) {
            const item = buildMockInboxItem({
              protocol: 'smgp3',
              phone,
              spId: sub.srcTermId,
              msgId: msgIdHex,
              msgFmt: sub.msgFormat,
              tpUdhi: udhi,
              rawPayload: new Uint8Array(sub.msgContent),
              reassembler: this.reassembler,
              pkTotalHint: pkTotal,
              pkNumberHint: pkNumber,
            });
            this.handler.onInboxItem(item);
          }

          if (sub.needReport === 1) {
            const delay = Math.max(0, this.config.reportDelayMs);
            this.scheduleTimer(() => {
              if (socket.destroyed) return;
              const ts = formatSubmitTimeYYMMDDHHMM();
              const nowFull = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
              for (const phone of phones) {
                const fail =
                  this.config.reportFailRate > 0 &&
                  Math.random() < this.config.reportFailRate;
                const stat = fail
                  ? (this.config.reportErrorStat || 'UNDELIV').slice(0, 7)
                  : 'DELIVRD';
                const reportContent = encodeSmgpStatusReportContent({
                  msgId,
                  submitDate: ts,
                  doneDate: ts,
                  stat,
                  err: fail ? '005' : '000',
                });
                const deliver = encodeSmgpDeliver({
                  sequenceId: this.seqGen.next(),
                  msgId: generateSmgpMsgId(9),
                  isReport: 1,
                  msgFormat: 0,
                  recvTime: nowFull,
                  srcTermId: phone,
                  destTermId: sub.srcTermId,
                  msgContent: reportContent,
                  reserve: '',
                  tlvs: [],
                });
                this.config.totalReportsSent++;
                this.sendFrame(socket, deliver);
              }
            }, delay);
          }
        }
        break;
      }

      case SMGP_CMD.ACTIVE_TEST: {
        this.sendFrame(
          socket,
          encodeSmgpEmptyBody(SMGP_CMD.ACTIVE_TEST_RESP, header.sequenceId)
        );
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
  }): number {
    const targetSocket = Array.from(this.sockets).find((s) => !s.destroyed);
    if (!targetSocket) {
      throw new Error('SMGP 3.0 Mock 网关当前无活动客户端连接');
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
