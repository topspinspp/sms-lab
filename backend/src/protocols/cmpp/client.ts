import net from 'node:net';
import type { ChannelConfig } from '@sms-lab/shared';
import { decodeSmsBody, SequenceGenerator } from '../codec-helper.js';
import {
  WaiterQueue,
  composeSrcId,
  normalizeDestPhone,
  type DeliveryReportEvent,
  type ISmsClient,
  type MoDeliverEvent,
  type RawPacketEvent,
  type SubmitAck,
  type SubmitSegmentInput,
} from '../common.js';
import { LengthPrefixedFrameParser } from '../frame-parser.js';
import {
  decodeCmppConnectResp,
  decodeCmppDeliver,
  decodeCmppHeader,
  decodeCmppSubmitResp,
  encodeCmppActiveTestResp,
  encodeCmppConnect,
  encodeCmppDeliverResp,
  encodeCmppEmptyBody,
  encodeCmppSubmit,
} from './codec.js';
import {
  CMPP_CMD,
  cmppConnectStatusText,
  cmppSubmitResultText,
  type CmppVersion,
} from './constants.js';

const ZERO_CMPP_MSG_ID = Buffer.alloc(8, 0);

interface PendingRequest {
  sentAtMs: number;
  resolve: (ack: SubmitAck) => void;
  reject: (err: Error) => void;
}

export class CmppClient implements ISmsClient {
  readonly protocol: CmppVersion;
  readonly channelId: string;
  private readonly config: ChannelConfig;
  private readonly seqGen = new SequenceGenerator();
  private readonly parser = new LengthPrefixedFrameParser();
  private socket: net.Socket | null = null;
  private connected = false;
  private manuallyClosed = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private timeoutSweepTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;

  private readonly pendingSubmits = new Map<number, PendingRequest>();
  private readonly windowWaiters = new WaiterQueue();
  private windowReserved = 0;
  private readonly submitTimeoutMs: number;
  private connectWaiter: {
    seq: number;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  onReport?: (event: DeliveryReportEvent) => void;
  onDeliver?: (event: MoDeliverEvent) => void;
  onPacket?: (event: RawPacketEvent) => void;
  onClose?: (err?: Error) => void;

  constructor(config: ChannelConfig, options?: { submitTimeoutMs?: number }) {
    if (config.protocol !== 'cmpp2' && config.protocol !== 'cmpp3') {
      throw new Error(`Invalid CMPP protocol: ${config.protocol}`);
    }
    this.protocol = config.protocol;
    this.channelId = config.id;
    this.config = config;
    this.submitTimeoutMs = Math.max(50, options?.submitTimeoutMs ?? 15_000);
  }

  isConnected(): boolean {
    return this.connected;
  }

  getInFlight(): number {
    return this.pendingSubmits.size;
  }

  getWindowSize(): number {
    return Math.max(1, this.config.windowSize || 32);
  }

  cork(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.cork();
    }
  }

  uncork(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.uncork();
    }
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
          this.connectWaiter = null;
          failEarly(new Error(`${this.protocol.toUpperCase()} CONNECT timeout`));
          socket.destroy();
        }
      }, 8000);
      connectTimer.unref();

      socket.on('error', (err) => {
        failEarly(err);
      });

      socket.once('connect', () => {
        const seq = this.seqGen.next();
        this.connectWaiter = {
          seq,
          resolve: () => {
            settled = true;
            clearTimeout(connectTimer);
            this.connected = true;
            this.reconnectAttempts = 0;
            this.startHeartbeat();
            this.startTimeoutSweep();
            resolve();
          },
          reject: (err) => {
            failEarly(err);
          },
          timer: connectTimer,
        };

        const pkt = encodeCmppConnect({
          sequenceId: seq,
          sourceAddr: this.config.account,
          sharedSecret: this.config.password,
          version: this.protocol,
        });
        this.sendFrame(pkt);
      });

      socket.on('data', (chunk) => {
        if (this.socket !== socket) return;
        if (!socket.destroyed) socket.cork();
        try {
          this.parser.pushInto(chunk, (frame) => {
            this.handleFrame(frame);
          });
        } catch (err) {
          socket.destroy(err instanceof Error ? err : new Error(String(err)));
        } finally {
          if (!socket.destroyed) socket.uncork();
        }
      });

      socket.on('close', (hadError) => {
        if (this.socket !== socket) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.stopHeartbeat();
        this.stopTimeoutSweep();
        if (this.connectWaiter) {
          clearTimeout(this.connectWaiter.timer);
          const cw = this.connectWaiter;
          this.connectWaiter = null;
          cw.reject(new Error('Connection closed during handshake'));
        } else {
          failEarly(new Error('Connection closed before handshake'));
        }
        for (const [seq, req] of this.pendingSubmits) {
          req.reject(new Error('Socket closed before CMPP_SUBMIT_RESP'));
          this.pendingSubmits.delete(seq);
        }
        this.windowReserved = 0;
        this.drainWindowWaiters();

        if (wasConnected) {
          this.onClose?.(hadError ? new Error('Socket closed with error') : undefined);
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
      if (!this.manuallyClosed && !this.connected) {
        this.openConnection().catch(() => {
          // Will reschedule via close handler
        });
      }
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = Math.max(3000, this.config.heartbeatIntervalMs || 15000);
    this.heartbeatTimer = setInterval(() => {
      if (this.connected && this.socket && !this.socket.destroyed) {
        const pkt = encodeCmppEmptyBody(CMPP_CMD.ACTIVE_TEST, this.seqGen.next());
        this.sendFrame(pkt);
      }
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startTimeoutSweep(): void {
    this.stopTimeoutSweep();
    const sweepMs = Math.min(500, Math.max(25, Math.floor(this.submitTimeoutMs / 2)));
    this.timeoutSweepTimer = setInterval(() => {
      if (this.pendingSubmits.size === 0) return;
      const now = performance.now();
      for (const [seq, req] of this.pendingSubmits) {
        if (now - req.sentAtMs >= this.submitTimeoutMs) {
          this.pendingSubmits.delete(seq);
          this.notifyWindowWaiter();
          req.reject(new Error(`${this.protocol.toUpperCase()} SUBMIT_RESP timeout (seq=${seq})`));
        }
      }
    }, sweepMs);
    this.timeoutSweepTimer.unref?.();
  }

  private stopTimeoutSweep(): void {
    if (this.timeoutSweepTimer) {
      clearInterval(this.timeoutSweepTimer);
      this.timeoutSweepTimer = null;
    }
  }

  private sendFrame(frame: Buffer): void {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('CMPP socket is not connected');
    }
    this.onPacket?.({
      protocol: this.protocol,
      channelId: this.channelId,
      channelName: this.config.name,
      direction: 'outbound',
      source: 'client',
      frame,
    });
    this.socket.write(frame);
  }

  private handleFrame(frame: Buffer): void {
    if (this.onPacket) {
      this.onPacket({
        protocol: this.protocol,
        channelId: this.channelId,
        channelName: this.config.name,
        direction: 'inbound',
        source: 'client',
        frame: Buffer.from(frame),
      });
    }

    const header = decodeCmppHeader(frame);
    switch (header.commandId) {
      case CMPP_CMD.CONNECT_RESP: {
        const resp = decodeCmppConnectResp(frame, this.protocol);
        if (this.connectWaiter && this.connectWaiter.seq === header.sequenceId) {
          clearTimeout(this.connectWaiter.timer);
          const cw = this.connectWaiter;
          this.connectWaiter = null;
          if (resp.status === 0) {
            cw.resolve();
          } else {
            cw.reject(
              new Error(
                `CMPP CONNECT rejected (${resp.status}: ${cmppConnectStatusText(resp.status)})`
              )
            );
          }
        }
        break;
      }
      case CMPP_CMD.SUBMIT_RESP: {
        const resp = decodeCmppSubmitResp(frame, this.protocol);
        const pending = this.pendingSubmits.get(header.sequenceId);
        if (pending) {
          this.pendingSubmits.delete(header.sequenceId);
          this.notifyWindowWaiter();
          pending.resolve({
            sequenceId: header.sequenceId,
            msgId: resp.msgId.toString('hex'),
            result: resp.result,
            resultMessage: cmppSubmitResultText(resp.result),
            latencyMs: performance.now() - pending.sentAtMs,
          });
        }
        break;
      }
      case CMPP_CMD.DELIVER: {
        const deliver = decodeCmppDeliver(frame, this.protocol);
        const respFrame = encodeCmppDeliverResp(
          {
            sequenceId: deliver.sequenceId,
            msgId: deliver.msgId,
            result: 0,
          },
          this.protocol
        );
        try {
          this.sendFrame(respFrame);
        } catch {
          // ignore if closing
        }
        if (deliver.registeredDelivery === 1 && deliver.report) {
          const stat = deliver.report.stat;
          const isDelivered = stat === 'DELIVRD';
          this.onReport?.({
            protocol: this.protocol,
            channelId: this.channelId,
            msgId: deliver.report.msgId.toString('hex'),
            destPhone: deliver.report.destTerminalId,
            srcId: deliver.destId,
            stat,
            errCode: isDelivered ? 0 : 1,
            isDelivered,
            submitTime: deliver.report.submitTime,
            doneTime: deliver.report.doneTime,
          });
        } else {
          this.onDeliver?.({
            protocol: this.protocol,
            channelId: this.channelId,
            msgId: deliver.msgId.toString('hex'),
            srcPhone: deliver.srcTerminalId,
            destId: deliver.destId,
            msgFmt: deliver.msgFmt,
            tpUdhi: deliver.tpUdhi,
            text: decodeSmsBody(deliver.msgContent, deliver.msgFmt),
            rawPayload: new Uint8Array(deliver.msgContent),
          });
        }
        break;
      }
      case CMPP_CMD.ACTIVE_TEST: {
        const resp = encodeCmppActiveTestResp(header.sequenceId, 0);
        try {
          this.sendFrame(resp);
        } catch {
          // ignore
        }
        break;
      }
      case CMPP_CMD.TERMINATE: {
        const resp = encodeCmppEmptyBody(CMPP_CMD.TERMINATE_RESP, header.sequenceId);
        try {
          this.sendFrame(resp);
        } catch {
          // ignore
        }
        this.socket?.end();
        break;
      }
    }
  }

  private async acquireWindow(): Promise<void> {
    const win = this.getWindowSize();
    while (this.pendingSubmits.size + this.windowReserved >= win) {
      await new Promise<void>((resolve) => {
        this.windowWaiters.push(resolve);
      });
      if (!this.connected) {
        throw new Error('Connection lost while waiting for sliding window');
      }
    }
    this.windowReserved++;
  }

  private notifyWindowWaiter(): void {
    const waiter = this.windowWaiters.shift();
    if (waiter) waiter();
  }

  private drainWindowWaiters(): void {
    this.windowWaiters.drain();
  }

  async submit(input: SubmitSegmentInput): Promise<SubmitAck> {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      throw new Error(`${this.protocol.toUpperCase()} client is not connected`);
    }

    await this.acquireWindow();
    let transferredToPending = false;
    try {
      if (!this.connected || !this.socket || this.socket.destroyed) {
        throw new Error(`${this.protocol.toUpperCase()} client is not connected`);
      }

      const phones = (
        input.destPhones && input.destPhones.length > 0
          ? input.destPhones
          : [input.destPhone]
      ).map((p) => normalizeDestPhone(p, this.config.autoPrefix86));
      const srcId = composeSrcId(input.srcId || this.config.spId, this.config.extCode);

      const seq = this.seqGen.next();
      const pkt = encodeCmppSubmit(
        {
          sequenceId: seq,
          msgId: ZERO_CMPP_MSG_ID,
          pkTotal: input.pkTotal,
          pkNumber: input.pkNumber,
          registeredDelivery: 1,
          msgLevel: 1,
          serviceId: input.serviceId || this.config.serviceId,
          feeUserType: 2,
          feeTerminalId: '',
          feeTerminalType: 0,
          tpPid: 0,
          tpUdhi: input.tpUdhi,
          msgFmt: input.msgFmt,
          msgSrc: this.config.account,
          feeType: '01',
          feeCode: '000000',
          validTime: '',
          atTime: '',
          srcId,
          destTerminalIds: phones,
          destTerminalType: 0,
          msgContent: Buffer.isBuffer(input.payloadBytes)
            ? input.payloadBytes
            : Buffer.from(
                input.payloadBytes.buffer,
                input.payloadBytes.byteOffset,
                input.payloadBytes.byteLength
              ),
          reserveOrLinkId: input.linkId ?? '',
        },
        this.protocol
      );

      return await new Promise<SubmitAck>((resolve, reject) => {
        this.windowReserved = Math.max(0, this.windowReserved - 1);
        transferredToPending = true;
        this.pendingSubmits.set(seq, {
          sentAtMs: performance.now(),
          resolve,
          reject,
        });

        try {
          this.sendFrame(pkt);
        } catch (err) {
          this.pendingSubmits.delete(seq);
          this.notifyWindowWaiter();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } finally {
      if (!transferredToPending) {
        this.windowReserved = Math.max(0, this.windowReserved - 1);
        this.notifyWindowWaiter();
      }
    }
  }

  async disconnect(): Promise<void> {
    this.manuallyClosed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.stopTimeoutSweep();
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      this.connected = false;
      return;
    }
    try {
      if (this.connected) {
        this.sendFrame(encodeCmppEmptyBody(CMPP_CMD.TERMINATE, this.seqGen.next()));
      }
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        sock.destroy();
        resolve();
      }, 400);
      sock.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      sock.end();
    });
    this.connected = false;
  }
}
