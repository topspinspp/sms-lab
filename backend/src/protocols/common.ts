import type { PacketField, ProtocolType } from '@sms-lab/shared';

export interface SubmitSegmentInput {
  destPhone: string;
  destPhones?: string[];
  srcId: string;
  serviceId: string;
  msgFmt: number;
  tpUdhi: number;
  pkTotal: number;
  pkNumber: number;
  payloadBytes: Uint8Array;
  linkId?: string;
}

export function normalizeDestPhone(phone: string, autoPrefix86?: boolean): string {
  const trimmed = phone.trim();
  if (!autoPrefix86 || !trimmed) return trimmed;
  return trimmed.startsWith('86') || trimmed.startsWith('+86')
    ? trimmed.replace(/^\+/, '')
    : `86${trimmed}`;
}

export function composeSrcId(spId: string, extCode?: string): string {
  const base = spId ?? '';
  const ext = (extCode ?? '').trim();
  return ext ? `${base}${ext}` : base;
}

export interface SubmitAck {
  sequenceId: number;
  msgId: string;
  result: number;
  resultMessage: string;
  latencyMs: number;
}

export interface DeliveryReportEvent {
  protocol: ProtocolType;
  channelId: string;
  msgId: string;
  destPhone: string;
  srcId: string;
  stat: string;
  errCode: number;
  isDelivered: boolean;
  submitTime?: string;
  doneTime?: string;
}

export interface MoDeliverEvent {
  protocol: ProtocolType;
  channelId: string;
  msgId: string;
  srcPhone: string;
  destId: string;
  msgFmt: number;
  tpUdhi: number;
  text: string;
  rawPayload: Uint8Array;
}

export interface RawPacketEvent {
  protocol: ProtocolType;
  channelId?: string;
  channelName?: string;
  direction: 'outbound' | 'inbound';
  source: 'client' | 'mock';
  frame: Buffer;
}

/**
 * O(1) FIFO waiter queue avoiding Array.prototype.shift() O(N) memmoves under full sliding windows.
 */
export class WaiterQueue {
  private items: Array<(() => void) | undefined> = [];
  private head = 0;

  push(fn: () => void): void {
    this.items.push(fn);
  }

  shift(): (() => void) | undefined {
    if (this.head >= this.items.length) return undefined;
    const fn = this.items[this.head];
    this.items[this.head] = undefined;
    this.head++;
    if (this.head >= this.items.length) {
      this.items.length = 0;
      this.head = 0;
    } else if (this.head > 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return fn;
  }

  drain(): void {
    while (this.head < this.items.length) {
      const fn = this.items[this.head];
      this.items[this.head] = undefined;
      this.head++;
      fn?.();
    }
    this.items.length = 0;
    this.head = 0;
  }
}

export interface ISmsClient {
  readonly protocol: ProtocolType;
  readonly channelId: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  submit(input: SubmitSegmentInput): Promise<SubmitAck>;
  isConnected(): boolean;
  getInFlight(): number;
  getWindowSize(): number;
  cork?(): void;
  uncork?(): void;
  onReport?: (event: DeliveryReportEvent) => void;
  onDeliver?: (event: MoDeliverEvent) => void;
  onPacket?: (event: RawPacketEvent) => void;
  onClose?: (err?: Error) => void;
}

export interface InspectedPacketMeta {
  commandId: number;
  commandName: string;
  sequenceId: number;
  summary: string;
  fields: PacketField[];
}
