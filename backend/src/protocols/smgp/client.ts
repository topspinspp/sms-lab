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
  decodeSmgpDeliver,
  decodeSmgpHeader,
  decodeSmgpLoginResp,
  decodeSmgpSubmitResp,
  encodeSmgpDeliverResp,
  encodeSmgpEmptyBody,
  encodeSmgpLogin,
  encodeSmgpSubmit,
  getSmgpTlvUInt8,
  makeStringTlv,
  makeUInt8Tlv,
  type SmgpTlv,
} from './codec.js';
import { SMGP_CMD, SMGP_TLV_TAG, smgpStatusText } from './constants.js';

interface PendingSmgpSubmit {
  sentAtMs: number;
  resolve: (ack: SubmitAck) => void;
  reject: (err: Error) => void;
}

export class SmgpClient implements ISmsClient {
  readonly protocol = 'smgp3' as const;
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

  private readonly pendingSubmits = new Map<number, PendingSmgpSubmit>();
  private readonly windowWaiters = new WaiterQueue();
  private windowReserved = 0;
  private readonly submitTimeoutMs = 15_000;
  private loginWaiter: {
    seq: number;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  onReport?: (event: DeliveryReportEvent) => void;
  onDeliver?: (event: MoDeliverEvent) => void;
  onPacket?: (event: RawPacketEvent) => void;
  onClose?: (err?: Error) => void;

  constructor(config: ChannelConfig) {
    this.channelId = config.id;
    this.config = config;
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

  private startTimeoutSweep(): void {
    this.stopTimeoutSweep();
    this.timeoutSweepTimer = setInterval(() => {
      if (this.pendingSubmits.size === 0) return;
      const now = performance.now();
      for (const [seq, req] of this.pendingSubmits) {
        if (now - req.sentAtMs >= this.submitTimeoutMs) {
          this.pendingSubmits.delete(seq);
          this.notifyWindowWaiter();
          req.reject(new Error(`SMGP SUBMIT_RESP timeout (seq=${seq})`));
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
          this.loginWaiter = null;
          failEarly(new Error('SMGP LOGIN timeout'));
          socket.destroy();
        }
      }, 8000);
      connectTimer.unref();

      socket.on('error', (err) => failEarly(err));

      socket.once('connect', () => {
        const seq = this.seqGen.next();
        this.loginWaiter = {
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
          reject: (err) => failEarly(err),
          timer: connectTimer,
        };

        const pkt = encodeSmgpLogin({
          sequenceId: seq,
          clientId: this.config.account,
          sharedSecret: this.config.password,
          loginMode: 2,
          clientVersion: 0x30,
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
        if (this.loginWaiter) {
          clearTimeout(this.loginWaiter.timer);
          const lw = this.loginWaiter;
          this.loginWaiter = null;
          lw.reject(new Error('SMGP socket closed during LOGIN'));
        } else {
          failEarly(new Error('SMGP socket closed before LOGIN'));
        }
        for (const [seq, req] of this.pendingSubmits) {
          req.reject(new Error('SMGP socket closed before SUBMIT_RESP'));
          this.pendingSubmits.delete(seq);
        }
        this.windowReserved = 0;
        this.drainWindowWaiters();

        if (wasConnected) {
          this.onClose?.(hadError ? new Error('SMGP socket error') : undefined);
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
        this.openConnection().catch(() => {});
      }
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = Math.max(3000, this.config.heartbeatIntervalMs || 15000);
    this.heartbeatTimer = setInterval(() => {
      if (this.connected && this.socket && !this.socket.destroyed) {
        this.sendFrame(encodeSmgpEmptyBody(SMGP_CMD.ACTIVE_TEST, this.seqGen.next()));
      }
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendFrame(frame: Buffer): void {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('SMGP socket is not connected');
    }
    this.onPacket?.({
      protocol: 'smgp3',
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
        protocol: 'smgp3',
        channelId: this.channelId,
        channelName: this.config.name,
        direction: 'inbound',
        source: 'client',
        frame: Buffer.from(frame),
      });
    }

    const header = decodeSmgpHeader(frame);
    switch (header.requestId) {
      case SMGP_CMD.LOGIN_RESP: {
        const resp = decodeSmgpLoginResp(frame);
        if (this.loginWaiter && this.loginWaiter.seq === header.sequenceId) {
          clearTimeout(this.loginWaiter.timer);
          const lw = this.loginWaiter;
          this.loginWaiter = null;
          if (resp.status === 0) {
            lw.resolve();
          } else {
            lw.reject(
              new Error(`SMGP LOGIN rejected (${resp.status}: ${smgpStatusText(resp.status)})`)
            );
          }
        }
        break;
      }
      case SMGP_CMD.SUBMIT_RESP: {
        const resp = decodeSmgpSubmitResp(frame);
        const pending = this.pendingSubmits.get(header.sequenceId);
        if (pending) {
          this.pendingSubmits.delete(header.sequenceId);
          this.notifyWindowWaiter();
          pending.resolve({
            sequenceId: header.sequenceId,
            msgId: resp.msgId.toString('hex'),
            result: resp.status,
            resultMessage: smgpStatusText(resp.status),
            latencyMs: performance.now() - pending.sentAtMs,
          });
        }
        break;
      }
      case SMGP_CMD.DELIVER: {
        const dlv = decodeSmgpDeliver(frame);
        try {
          this.sendFrame(
            encodeSmgpDeliverResp({
              sequenceId: dlv.sequenceId,
              msgId: dlv.msgId,
              status: 0,
            })
          );
        } catch {
          // ignore
        }
        if (dlv.isReport === 1 && dlv.report) {
          const isDelivered = dlv.report.stat === 'DELIVRD';
          this.onReport?.({
            protocol: 'smgp3',
            channelId: this.channelId,
            msgId: dlv.report.msgIdHex,
            destPhone: dlv.srcTermId,
            srcId: dlv.destTermId,
            stat: dlv.report.stat,
            errCode: Number.parseInt(dlv.report.err, 10) || (isDelivered ? 0 : 1),
            isDelivered,
            submitTime: dlv.report.submitDate,
            doneTime: dlv.report.doneDate,
          });
        } else {
          const udhi = getSmgpTlvUInt8(dlv.tlvs, SMGP_TLV_TAG.TP_UDHI) ?? 0;
          this.onDeliver?.({
            protocol: 'smgp3',
            channelId: this.channelId,
            msgId: dlv.msgId.toString('hex'),
            srcPhone: dlv.srcTermId,
            destId: dlv.destTermId,
            msgFmt: dlv.msgFormat,
            tpUdhi: udhi,
            text: decodeSmsBody(dlv.msgContent, dlv.msgFormat),
            rawPayload: new Uint8Array(dlv.msgContent),
          });
        }
        break;
      }
      case SMGP_CMD.ACTIVE_TEST: {
        try {
          this.sendFrame(encodeSmgpEmptyBody(SMGP_CMD.ACTIVE_TEST_RESP, header.sequenceId));
        } catch {
          // ignore
        }
        break;
      }
      case SMGP_CMD.EXIT: {
        try {
          this.sendFrame(encodeSmgpEmptyBody(SMGP_CMD.EXIT_RESP, header.sequenceId));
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
      await new Promise<void>((resolve) => this.windowWaiters.push(resolve));
      if (!this.connected) {
        throw new Error('SMGP connection lost while waiting for window');
      }
    }
    this.windowReserved++;
  }

  private notifyWindowWaiter(): void {
    this.windowWaiters.shift()?.();
  }

  private drainWindowWaiters(): void {
    this.windowWaiters.drain();
  }

  async submit(input: SubmitSegmentInput): Promise<SubmitAck> {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      throw new Error('SMGP client is not connected');
    }

    await this.acquireWindow();
    let transferredToPending = false;
    try {
      if (!this.connected || !this.socket || this.socket.destroyed) {
        throw new Error('SMGP client is not connected');
      }

      const phones = (
        input.destPhones && input.destPhones.length > 0
          ? input.destPhones
          : [input.destPhone]
      ).map((p) => normalizeDestPhone(p, this.config.autoPrefix86));
      const srcTermId = composeSrcId(input.srcId || this.config.spId, this.config.extCode);

      const seq = this.seqGen.next();
      const tlvs: SmgpTlv[] = [
        makeUInt8Tlv(SMGP_TLV_TAG.TP_PID, 0),
        makeUInt8Tlv(SMGP_TLV_TAG.TP_UDHI, input.tpUdhi),
        makeUInt8Tlv(SMGP_TLV_TAG.SUBMIT_MSG_TYPE, 0),
        makeStringTlv(SMGP_TLV_TAG.MSG_SRC, this.config.account, 8),
      ];
      if (input.pkTotal > 1) {
        tlvs.push(
          makeUInt8Tlv(SMGP_TLV_TAG.PK_TOTAL, input.pkTotal),
          makeUInt8Tlv(SMGP_TLV_TAG.PK_NUMBER, input.pkNumber)
        );
      }
      if (input.linkId) {
        tlvs.push(makeStringTlv(SMGP_TLV_TAG.LINK_ID, input.linkId, 20));
      }

      const pkt = encodeSmgpSubmit({
        sequenceId: seq,
        msgType: 6,
        needReport: 1,
        priority: 1,
        serviceId: input.serviceId || this.config.serviceId,
        feeType: '00',
        feeCode: '000000',
        fixedFee: '000000',
        msgFormat: input.msgFmt,
        validTime: '',
        atTime: '',
        srcTermId,
        chargeTermId: '',
        destTermIds: phones,
        msgContent: Buffer.isBuffer(input.payloadBytes)
          ? input.payloadBytes
          : Buffer.from(
              input.payloadBytes.buffer,
              input.payloadBytes.byteOffset,
              input.payloadBytes.byteLength
            ),
        reserve: '',
        tlvs,
      });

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
        this.sendFrame(encodeSmgpEmptyBody(SMGP_CMD.EXIT, this.seqGen.next()));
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
