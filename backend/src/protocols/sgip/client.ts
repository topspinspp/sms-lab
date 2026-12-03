import net from 'node:net';
import type { ChannelConfig } from '@sms-lab/shared';
import {
  decodeSmsBody,
  formatTimestampMMDDHHMMSS,
  SequenceGenerator,
} from '../codec-helper.js';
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
  decodeSgipBind,
  decodeSgipDeliver,
  decodeSgipHeader,
  decodeSgipReport,
  decodeSgipResultResp,
  encodeSgipBind,
  encodeSgipHeaderOnly,
  encodeSgipResultResp,
  encodeSgipSubmit,
  sgipSeqToKey,
  type SgipSeqNum,
} from './codec.js';
import { SGIP_CMD, sgipResultText } from './constants.js';

const sgipSharedSeqGen = new SequenceGenerator();

interface SeqOwnerEntry {
  fn: (event: DeliveryReportEvent) => void;
  remaining: number;
}

/**
 * Shared SGIP 1.2 Callback Server (SP side) listening for SMG-initiated
 * reverse connections carrying SGIP_REPORT / SGIP_DELIVER frames.
 */
export class SgipCallbackServer {
  private readonly host: string;
  private readonly port: number;
  private server: net.Server | null = null;
  private startPromise: Promise<void> | null = null;
  private refCount = 0;
  private readonly sockets = new Set<net.Socket>();
  private readonly reportListeners = new Set<(event: DeliveryReportEvent) => void>();
  private readonly deliverListeners = new Set<(event: MoDeliverEvent) => void>();
  private readonly packetListeners = new Set<(event: RawPacketEvent) => void>();
  private readonly seqOwners = new Map<string, SeqOwnerEntry>();
  private readonly maxSeqOwners = 200_000;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }

  registerSeqOwner(
    seqKey: string,
    fn: (event: DeliveryReportEvent) => void,
    expectedReports = 1
  ): void {
    if (this.seqOwners.size >= this.maxSeqOwners) {
      const oldest = this.seqOwners.keys().next().value;
      if (oldest !== undefined) this.seqOwners.delete(oldest);
    }
    this.seqOwners.set(seqKey, { fn, remaining: Math.max(1, expectedReports) });
  }

  addListeners(opts: {
    onReport?: (e: DeliveryReportEvent) => void;
    onDeliver?: (e: MoDeliverEvent) => void;
    onPacket?: (e: RawPacketEvent) => void;
  }): () => void {
    if (opts.onReport) this.reportListeners.add(opts.onReport);
    if (opts.onDeliver) this.deliverListeners.add(opts.onDeliver);
    if (opts.onPacket) this.packetListeners.add(opts.onPacket);
    return () => {
      if (opts.onReport) {
        this.reportListeners.delete(opts.onReport);
        for (const [k, entry] of this.seqOwners) {
          if (entry.fn === opts.onReport) this.seqOwners.delete(k);
        }
      }
      if (opts.onDeliver) this.deliverListeners.delete(opts.onDeliver);
      if (opts.onPacket) this.packetListeners.delete(opts.onPacket);
    };
  }

  async retain(): Promise<void> {
    this.refCount++;
    if (this.server) return;
    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch (err) {
        this.refCount = Math.max(0, this.refCount - 1);
        throw err;
      }
      return;
    }
    this.startPromise = new Promise<void>((resolve, reject) => {
      const srv = net.createServer((socket) => this.handleConnection(socket));
      const onStartError = (err: Error) => {
        this.startPromise = null;
        this.refCount = Math.max(0, this.refCount - 1);
        reject(err);
      };
      srv.once('error', onStartError);
      srv.listen(this.port, this.host, () => {
        srv.off('error', onStartError);
        srv.on('error', (err) => {
          console.error(`[SGIP Callback Server ${this.host}:${this.port}]`, err.message);
        });
        this.server = srv;
        this.startPromise = null;
        resolve();
      });
    });
    return this.startPromise;
  }

  async release(): Promise<void> {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount > 0) return;
    await this.forceStop();
  }

  async forceStop(): Promise<void> {
    this.refCount = 0;
    this.startPromise = null;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private emitPacket(direction: 'inbound' | 'outbound', frame: Buffer): void {
    const primary = this.packetListeners.values().next().value;
    if (primary) {
      primary({
        protocol: 'sgip12',
        channelName: `SGIP-Callback:${this.port}`,
        direction,
        source: 'client',
        frame,
      });
    }
  }

  private handleConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    this.sockets.add(socket);
    const parser = new LengthPrefixedFrameParser(20, 65536);

    socket.on('data', (chunk) => {
      try {
        const frames = parser.push(chunk);
        for (const frame of frames) {
          this.emitPacket('inbound', frame);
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
    const header = decodeSgipHeader(frame);
    switch (header.commandId) {
      case SGIP_CMD.BIND: {
        decodeSgipBind(frame);
        const resp = encodeSgipResultResp(SGIP_CMD.BIND_RESP, {
          seq: header.seq,
          result: 0,
          reserve: '',
        });
        this.emitPacket('outbound', resp);
        socket.write(resp);
        break;
      }
      case SGIP_CMD.REPORT: {
        const rpt = decodeSgipReport(frame);
        const resp = encodeSgipResultResp(SGIP_CMD.REPORT_RESP, {
          seq: header.seq,
          result: 0,
          reserve: '',
        });
        this.emitPacket('outbound', resp);
        socket.write(resp);

        const msgId = sgipSeqToKey(rpt.submitSeq);
        const isDelivered = rpt.state === 0;
        const event: DeliveryReportEvent = {
          protocol: 'sgip12',
          channelId: '',
          msgId,
          destPhone: rpt.userNumber,
          srcId: '',
          stat: isDelivered ? 'DELIVRD' : rpt.state === 1 ? 'WAITING' : `ERR:${rpt.errorCode}`,
          errCode: rpt.errorCode,
          isDelivered,
        };
        const owner = this.seqOwners.get(msgId);
        if (owner) {
          owner.remaining--;
          if (owner.remaining <= 0) {
            this.seqOwners.delete(msgId);
          }
          owner.fn(event);
        } else {
          const primary = this.reportListeners.values().next().value;
          if (primary) primary(event);
        }
        break;
      }
      case SGIP_CMD.DELIVER: {
        const dlv = decodeSgipDeliver(frame);
        const resp = encodeSgipResultResp(SGIP_CMD.DELIVER_RESP, {
          seq: header.seq,
          result: 0,
          reserve: '',
        });
        this.emitPacket('outbound', resp);
        socket.write(resp);

        const event: MoDeliverEvent = {
          protocol: 'sgip12',
          channelId: '',
          msgId: sgipSeqToKey(dlv.seq),
          srcPhone: dlv.userNumber,
          destId: dlv.spNumber,
          msgFmt: dlv.messageCoding,
          tpUdhi: dlv.tpUdhi,
          text: decodeSmsBody(dlv.messageContent, dlv.messageCoding),
          rawPayload: new Uint8Array(dlv.messageContent),
        };
        const primaryDeliver = this.deliverListeners.values().next().value;
        if (primaryDeliver) {
          primaryDeliver(event);
        }
        break;
      }
      case SGIP_CMD.UNBIND: {
        const resp = encodeSgipHeaderOnly(SGIP_CMD.UNBIND_RESP, header.seq);
        this.emitPacket('outbound', resp);
        socket.write(resp);
        socket.end();
        break;
      }
    }
  }
}

const callbackRegistry = new Map<string, SgipCallbackServer>();

export function getSgipCallbackServer(host: string, port: number): SgipCallbackServer {
  const key = `${host}:${port}`;
  let srv = callbackRegistry.get(key);
  if (!srv) {
    srv = new SgipCallbackServer(host, port);
    callbackRegistry.set(key, srv);
  }
  return srv;
}

interface PendingSgipSubmit {
  seqKey: string;
  sentAtMs: number;
  resolve: (ack: SubmitAck) => void;
  reject: (err: Error) => void;
}

export class SgipClient implements ISmsClient {
  readonly protocol = 'sgip12' as const;
  readonly channelId: string;
  private readonly config: ChannelConfig;
  private readonly seqGen = new SequenceGenerator();
  private readonly parser = new LengthPrefixedFrameParser(20, 65536);
  private socket: net.Socket | null = null;
  private connected = false;
  private manuallyClosed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private timeoutSweepTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;

  private readonly pendingSubmits = new Map<string, PendingSgipSubmit>();
  private readonly windowWaiters = new WaiterQueue();
  private windowReserved = 0;
  private readonly submitTimeoutMs = 15_000;
  private bindWaiter: {
    seqKey: string;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  private callbackServer: SgipCallbackServer | null = null;
  private removeCallbackListeners: (() => void) | null = null;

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
      for (const [k, req] of this.pendingSubmits) {
        if (now - req.sentAtMs >= this.submitTimeoutMs) {
          this.pendingSubmits.delete(k);
          this.notifyWindowWaiter();
          req.reject(new Error(`SGIP SUBMIT_RESP timeout (seq=${k})`));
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

  private reportDispatchFn: ((e: DeliveryReportEvent) => void) | null = null;

  private nextSeq(): SgipSeqNum {
    const ts = formatTimestampMMDDHHMMSS();
    return {
      nodeId: this.config.nodeId || 3000000001,
      timestamp: ts.num,
      seqId: sgipSharedSeqGen.next(),
    };
  }

  async connect(): Promise<void> {
    this.manuallyClosed = false;
    if (this.config.sgipCallbackPort > 0) {
      this.callbackServer = getSgipCallbackServer(
        this.config.sgipCallbackHost || '127.0.0.1',
        this.config.sgipCallbackPort
      );
      await this.callbackServer.retain();
      this.reportDispatchFn = (e) => {
        this.onReport?.({ ...e, channelId: this.channelId });
      };
      this.removeCallbackListeners = this.callbackServer.addListeners({
        onReport: this.reportDispatchFn,
        onDeliver: (e) => {
          this.onDeliver?.({ ...e, channelId: this.channelId });
        },
        onPacket: (e) => {
          this.onPacket?.({ ...e, channelId: this.channelId, channelName: this.config.name });
        },
      });
    }
    try {
      await this.openConnection();
    } catch (err) {
      await this.releaseCallback();
      throw err;
    }
  }

  private async releaseCallback(): Promise<void> {
    this.removeCallbackListeners?.();
    this.removeCallbackListeners = null;
    if (this.callbackServer) {
      const srv = this.callbackServer;
      this.callbackServer = null;
      await srv.release();
    }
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
          failEarly(new Error('SGIP BIND timeout'));
          socket.destroy();
        }
      }, 8000);
      connectTimer.unref();

      socket.on('error', (err) => failEarly(err));

      socket.once('connect', () => {
        const seq = this.nextSeq();
        const seqKey = sgipSeqToKey(seq);
        this.bindWaiter = {
          seqKey,
          resolve: () => {
            settled = true;
            clearTimeout(connectTimer);
            this.connected = true;
            this.reconnectAttempts = 0;
            this.startTimeoutSweep();
            resolve();
          },
          reject: (err) => failEarly(err),
          timer: connectTimer,
        };

        const pkt = encodeSgipBind({
          seq,
          loginType: 1,
          loginName: this.config.account,
          loginPassword: this.config.password,
          reserve: '',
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
        this.stopTimeoutSweep();
        if (this.bindWaiter) {
          clearTimeout(this.bindWaiter.timer);
          const bw = this.bindWaiter;
          this.bindWaiter = null;
          bw.reject(new Error('SGIP socket closed during BIND'));
        } else {
          failEarly(new Error('SGIP socket closed before BIND'));
        }
        for (const [k, req] of this.pendingSubmits) {
          req.reject(new Error('SGIP socket closed before SUBMIT_RESP'));
          this.pendingSubmits.delete(k);
        }
        this.windowReserved = 0;
        this.drainWindowWaiters();

        if (wasConnected) {
          this.onClose?.(hadError ? new Error('SGIP socket error') : undefined);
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

  private sendFrame(frame: Buffer): void {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('SGIP socket is not connected');
    }
    this.onPacket?.({
      protocol: 'sgip12',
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
        protocol: 'sgip12',
        channelId: this.channelId,
        channelName: this.config.name,
        direction: 'inbound',
        source: 'client',
        frame: Buffer.from(frame),
      });
    }

    const header = decodeSgipHeader(frame);
    const seqKey = sgipSeqToKey(header.seq);

    switch (header.commandId) {
      case SGIP_CMD.BIND_RESP: {
        const resp = decodeSgipResultResp(frame);
        if (this.bindWaiter && this.bindWaiter.seqKey === seqKey) {
          clearTimeout(this.bindWaiter.timer);
          const bw = this.bindWaiter;
          this.bindWaiter = null;
          if (resp.result === 0) {
            bw.resolve();
          } else {
            bw.reject(new Error(`SGIP BIND rejected (${resp.result}: ${sgipResultText(resp.result)})`));
          }
        }
        break;
      }
      case SGIP_CMD.SUBMIT_RESP: {
        const resp = decodeSgipResultResp(frame);
        const pending = this.pendingSubmits.get(seqKey);
        if (pending) {
          this.pendingSubmits.delete(seqKey);
          this.notifyWindowWaiter();
          pending.resolve({
            sequenceId: header.seq.seqId,
            msgId: seqKey,
            result: resp.result,
            resultMessage: sgipResultText(resp.result),
            latencyMs: performance.now() - pending.sentAtMs,
          });
        }
        break;
      }
      case SGIP_CMD.UNBIND: {
        try {
          this.sendFrame(encodeSgipHeaderOnly(SGIP_CMD.UNBIND_RESP, header.seq));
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
        throw new Error('SGIP connection lost while waiting for window');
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
      throw new Error('SGIP client is not connected');
    }

    await this.acquireWindow();
    let transferredToPending = false;
    try {
      if (!this.connected || !this.socket || this.socket.destroyed) {
        throw new Error('SGIP client is not connected');
      }

      const phones = (
        input.destPhones && input.destPhones.length > 0
          ? input.destPhones
          : [input.destPhone]
      ).map((p) => normalizeDestPhone(p, this.config.autoPrefix86));
      const spNumber = composeSrcId(input.srcId || this.config.spId, this.config.extCode);

      const seq = this.nextSeq();
      const seqKey = sgipSeqToKey(seq);
      if (this.callbackServer && this.reportDispatchFn) {
        this.callbackServer.registerSeqOwner(seqKey, this.reportDispatchFn, phones.length);
      }
      const pkt = encodeSgipSubmit({
        seq,
        spNumber,
        chargeNumber: '000000000000000000000',
        userNumbers: phones,
        corpId: (this.config.account || '12345').slice(0, 5),
        serviceType: input.serviceId || this.config.serviceId,
        feeType: 1,
        feeValue: '0',
        givenValue: '0',
        agentFlag: 0,
        morelatetoMTFlag: 2,
        priority: 0,
        expireTime: '',
        scheduleTime: '',
        reportFlag: 1,
        tpPid: 0,
        tpUdhi: input.tpUdhi,
        messageCoding: input.msgFmt,
        messageType: 0,
        messageContent: Buffer.isBuffer(input.payloadBytes)
          ? input.payloadBytes
          : Buffer.from(
              input.payloadBytes.buffer,
              input.payloadBytes.byteOffset,
              input.payloadBytes.byteLength
            ),
        reserve: '',
      });

      return await new Promise<SubmitAck>((resolve, reject) => {
        this.windowReserved = Math.max(0, this.windowReserved - 1);
        transferredToPending = true;
        this.pendingSubmits.set(seqKey, {
          seqKey,
          sentAtMs: performance.now(),
          resolve,
          reject,
        });

        try {
          this.sendFrame(pkt);
        } catch (err) {
          this.pendingSubmits.delete(seqKey);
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
    this.stopTimeoutSweep();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const sock = this.socket;
    if (sock && !sock.destroyed) {
      try {
        if (this.connected) {
          this.sendFrame(encodeSgipHeaderOnly(SGIP_CMD.UNBIND, this.nextSeq()));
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
    }
    this.connected = false;
    await this.releaseCallback();
  }
}
