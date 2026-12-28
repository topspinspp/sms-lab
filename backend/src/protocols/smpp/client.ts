import net from 'node:net';
import { parseUdh, type ChannelConfig } from '@sms-lab/shared';
import { decodeSmsBody, SequenceGenerator } from '../codec-helper.js';
import {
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
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import {
  decodeSmppHeader,
  decodeSmppSm,
  decodeSmppSubmitSmResp,
  encodeSmppBindTransceiver,
  encodeSmppDeliverSmResp,
  encodeSmppHeaderOnly,
  encodeSmppSubmitSm,
  parseSmppReceiptText,
  SMPP_CMD,
} from './codec.js';

interface PendingSmppSubmit {
  sentAtMs: number;
  resolve: (ack: SubmitAck) => void;
  reject: (err: Error) => void;
}

export class SmppClient implements ISmsClient {
  readonly protocol = 'smpp34' as const;
  readonly channelId: string;
  private readonly config: ChannelConfig;
  private socket: net.Socket | null = null;
  private readonly parser = new LengthPrefixedFrameParser(16, 65536);
  private readonly seqGen = new SequenceGenerator();
  private connected = false;
  private manuallyClosed = false;
  private bindWaiter: {
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;
  private readonly pendingSubmits = new Map<number, PendingSmppSubmit>();
  private readonly windowWaiters = new WaiterQueue();
  private windowReserved = 0;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private timeoutSweepTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private readonly submitTimeoutMs = 15_000;

  onReport?: (event: DeliveryReportEvent) => void;
  onDeliver?: (event: MoDeliverEvent) => void;
  onPacket?: (event: RawPacketEvent) => void;
  onClose?: (err?: Error) => void;

  constructor(config: ChannelConfig) {
    this.config = config;
    this.channelId = config.id;
  }

  isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  getInFlight(): number {
    return this.pendingSubmits.size + this.windowReserved;
  }

  getWindowSize(): number {
    return Math.max(1, this.config.windowSize || 32);
  }

  cork(): void {
    if (this.socket && !this.socket.destroyed) this.socket.cork();
  }

  uncork(): void {
    if (this.socket && !this.socket.destroyed) this.socket.uncork();
  }

  private emitPacket(direction: 'outbound' | 'inbound', frame: Buffer): void {
    if (!this.onPacket) return;
    this.onPacket({
      protocol: 'smpp34',
      channelId: this.channelId,
      channelName: this.config.name,
      direction,
      source: 'client',
      frame,
    });
  }

  async connect(): Promise<void> {
    this.manuallyClosed = false;
    return this.openConnection();
  }

  private openConnection(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.socket) {
        this.socket.destroy();
        this.socket = null;
      }
      this.parser.reset();

      const socket = net.createConnection({
        host: this.config.host,
        port: this.config.port,
      });
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 30_000);
      this.socket = socket;

      let settled = false;
      const failEarly = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          reject(err);
        }
      };

      const connectTimer = setTimeout(() => {
        if (!settled) {
          this.bindWaiter = null;
          failEarly(new Error('SMPP BIND_TRANSCEIVER timeout'));
          socket.destroy();
        }
      }, 8000);
      connectTimer.unref?.();

      socket.on('error', (err) => failEarly(err));

      socket.once('connect', () => {
        this.bindWaiter = {
          resolve: () => {
            if (!settled) {
              settled = true;
              clearTimeout(connectTimer);
              this.connected = true;
              this.reconnectAttempts = 0;
              this.startHeartbeat();
              this.startTimeoutSweep();
              resolve();
            }
          },
          reject: (err) => failEarly(err),
        };
        const pdu = encodeSmppBindTransceiver({
          sequenceNumber: this.seqGen.next(),
          systemId: this.config.account,
          password: this.config.password,
          systemType: this.config.smppSystemType || this.config.serviceId || 'SMSLAB',
        });
        this.emitPacket('outbound', pdu);
        socket.write(pdu);
      });

      socket.on('data', (chunk) => {
        try {
          this.parser.pushInto(chunk, (frame) => {
            this.emitPacket('inbound', frame);
            this.handleFrame(frame);
          });
        } catch (err) {
          socket.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      });

      socket.on('close', (hadError) => {
        if (this.socket !== socket) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.stopHeartbeat();
        this.stopTimeoutSweep();
        if (this.bindWaiter) {
          const bw = this.bindWaiter;
          this.bindWaiter = null;
          bw.reject(new Error('SMPP socket closed before BIND_TRANSCEIVER_RESP'));
        } else {
          failEarly(new Error(hadError ? 'SMPP socket closed with error' : 'SMPP socket closed'));
        }
        this.failAllPending(new Error('SMPP connection closed'));
        if (wasConnected) {
          this.onClose?.(hadError ? new Error('SMPP socket closed with error') : undefined);
        }
        if (!this.manuallyClosed && this.config.reconnectEnabled) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.manuallyClosed) return;
    const delay = Math.min(10_000, 500 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manuallyClosed) return;
      this.openConnection().catch(() => {
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = Math.max(3000, this.config.heartbeatIntervalMs || 15000);
    this.heartbeatTimer = setInterval(() => {
      if (this.isConnected() && this.socket) {
        const pkt = encodeSmppHeaderOnly(SMPP_CMD.ENQUIRE_LINK, this.seqGen.next());
        this.emitPacket('outbound', pkt);
        this.socket.write(pkt);
      }
    }, interval);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startTimeoutSweep(): void {
    this.stopTimeoutSweep();
    this.timeoutSweepTimer = setInterval(() => {
      if (this.pendingSubmits.size === 0) return;
      const now = performance.now();
      for (const [seq, req] of this.pendingSubmits) {
        if (now - req.sentAtMs >= this.submitTimeoutMs) {
          this.pendingSubmits.delete(seq);
          this.notifyWindowWaiter();
          req.reject(new Error(`SMPP SUBMIT_SM_RESP timeout (seq=${seq})`));
        }
      }
    }, 500);
    this.timeoutSweepTimer.unref?.();
  }

  private stopTimeoutSweep(): void {
    if (this.timeoutSweepTimer) {
      clearInterval(this.timeoutSweepTimer);
      this.timeoutSweepTimer = null;
    }
  }

  private failAllPending(err: Error): void {
    for (const req of this.pendingSubmits.values()) {
      req.reject(err);
    }
    this.pendingSubmits.clear();
    this.windowWaiters.drain();
  }

  private notifyWindowWaiter(): void {
    const next = this.windowWaiters.shift();
    if (next) next();
  }

  private async waitForWindowSlot(): Promise<void> {
    const win = this.getWindowSize();
    while (this.pendingSubmits.size + this.windowReserved >= win) {
      if (!this.isConnected()) throw new Error('SMPP channel disconnected');
      await new Promise<void>((resolve) => this.windowWaiters.push(resolve));
    }
    this.windowReserved++;
  }

  private handleFrame(frame: Buffer): void {
    const header = decodeSmppHeader(frame);
    switch (header.commandId) {
      case SMPP_CMD.BIND_TRANSCEIVER_RESP:
      case SMPP_CMD.BIND_TRANSMITTER_RESP:
      case SMPP_CMD.BIND_RECEIVER_RESP: {
        const bw = this.bindWaiter;
        this.bindWaiter = null;
        if (!bw) return;
        if (header.commandStatus === 0) {
          bw.resolve();
        } else {
          bw.reject(new Error(`SMPP BIND failed (status=0x${header.commandStatus.toString(16)})`));
        }
        break;
      }
      case SMPP_CMD.SUBMIT_SM_RESP: {
        const resp = decodeSmppSubmitSmResp(frame);
        const pending = this.pendingSubmits.get(header.sequenceNumber);
        if (pending) {
          this.pendingSubmits.delete(header.sequenceNumber);
          this.notifyWindowWaiter();
          const latencyMs = Number((performance.now() - pending.sentAtMs).toFixed(2));
          pending.resolve({
            sequenceId: header.sequenceNumber,
            msgId: resp.messageId,
            result: header.commandStatus,
            resultMessage:
              header.commandStatus === 0
                ? 'ESME_ROK'
                : `SMPP_ERR_0x${header.commandStatus.toString(16)}`,
            latencyMs,
          });
        }
        break;
      }
      case SMPP_CMD.DELIVER_SM: {
        const sm = decodeSmppSm(frame);
        const ack = encodeSmppDeliverSmResp(header.sequenceNumber, 0);
        this.emitPacket('outbound', ack);
        this.socket?.write(ack);

        const isReceipt = (sm.esmClass & 0x04) !== 0;
        if (isReceipt) {
          const text = sm.shortMessage.toString('ascii');
          const parsed = parseSmppReceiptText(text);
          if (parsed) {
            this.onReport?.({
              protocol: 'smpp34',
              channelId: this.channelId,
              msgId: parsed.msgId,
              destPhone: sm.sourceAddr,
              srcId: sm.destAddr,
              stat: parsed.stat,
              errCode: parsed.errCode,
              isDelivered: parsed.stat.toUpperCase() === 'DELIVRD',
              submitTime: parsed.submitDate,
              doneTime: parsed.doneDate,
            });
          }
        } else {
          const tpUdhi = (sm.esmClass & 0x40) !== 0 ? 1 : 0;
          const rawBytes = new Uint8Array(sm.shortMessage);
          const parsedUdh = tpUdhi === 1 ? parseUdh(rawBytes) : null;
          const bodyOnly = parsedUdh ? parsedUdh.bodyBytes : rawBytes;
          this.onDeliver?.({
            protocol: 'smpp34',
            channelId: this.channelId,
            msgId: `smpp-mo-${header.sequenceNumber}`,
            srcPhone: sm.sourceAddr,
            destId: sm.destAddr,
            msgFmt: sm.dataCoding,
            tpUdhi,
            text: decodeSmsBody(bodyOnly, sm.dataCoding),
            rawPayload: rawBytes,
          });
        }
        break;
      }
      case SMPP_CMD.ENQUIRE_LINK: {
        const resp = encodeSmppHeaderOnly(SMPP_CMD.ENQUIRE_LINK_RESP, header.sequenceNumber, 0);
        this.emitPacket('outbound', resp);
        this.socket?.write(resp);
        break;
      }
      case SMPP_CMD.UNBIND: {
        const resp = encodeSmppHeaderOnly(SMPP_CMD.UNBIND_RESP, header.sequenceNumber, 0);
        this.emitPacket('outbound', resp);
        this.socket?.write(resp);
        this.socket?.end();
        break;
      }
      default:
        break;
    }
  }

  async submit(input: SubmitSegmentInput): Promise<SubmitAck> {
    if (!this.isConnected() || !this.socket) {
      throw new Error('SMPP 3.4 通道未连接');
    }
    if ((input.destPhones?.length ?? 0) > 1) {
      throw new Error('SMPP submit_sm 仅支持单个收件人');
    }
    await this.waitForWindowSlot();
    if (!this.isConnected() || !this.socket) {
      this.windowReserved--;
      this.notifyWindowWaiter();
      throw new Error('SMPP 3.4 通道已断开');
    }
    const seq = this.seqGen.next();
    const dest = normalizeDestPhone(
      (input.destPhones && input.destPhones[0]) || input.destPhone,
      this.config.autoPrefix86
    );
    const src = composeSrcId(input.srcId || this.config.spId, this.config.extCode);
    const pdu = encodeSmppSubmitSm({
      sequenceNumber: seq,
      serviceType: input.serviceId || this.config.serviceId || '',
      sourceAddr: src,
      destAddr: dest,
      esmClass: input.tpUdhi === 1 ? 0x40 : 0x00,
      dataCoding: input.msgFmt,
      registeredDelivery: 1,
      shortMessage: input.payloadBytes,
    });

    return new Promise<SubmitAck>((resolve, reject) => {
      this.pendingSubmits.set(seq, {
        sentAtMs: performance.now(),
        resolve,
        reject,
      });
      this.windowReserved--;
      this.emitPacket('outbound', pdu);
      this.socket!.write(pdu, (err) => {
        if (err) {
          const p = this.pendingSubmits.get(seq);
          if (p) {
            this.pendingSubmits.delete(seq);
            this.notifyWindowWaiter();
            p.reject(err);
          }
        }
      });
    });
  }

  async disconnect(): Promise<void> {
    this.manuallyClosed = true;
    this.stopHeartbeat();
    this.stopTimeoutSweep();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    try {
      if (!sock.destroyed) {
        const pdu = encodeSmppHeaderOnly(SMPP_CMD.UNBIND, this.seqGen.next());
        this.emitPacket('outbound', pdu);
        sock.write(pdu);
        sock.end();
      }
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        sock.destroy();
        resolve();
      }, 250);
      t.unref?.();
      sock.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.failAllPending(new Error('SMPP manually disconnected'));
  }
}
