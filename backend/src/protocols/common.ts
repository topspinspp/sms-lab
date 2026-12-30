import type { PacketField, ProtocolType } from '@sms-lab/shared';

// Message IDs are scoped to the channel that submitted them. Length-prefix
// the channel ID so separators inside either field cannot alias another pair.
export function messageKey(channelId: string, msgId: string): string {
  return `${channelId.length}:${channelId}${msgId}`;
}

export function callbackListener<T extends { channelId: string }>(
  listeners: Set<T>, path: string
): T | undefined {
  const query = path.indexOf('?');
  const id = query < 0 ? null : new URLSearchParams(path.slice(query + 1)).get('channel');
  let fallback: T | undefined;
  for (const listener of listeners) {
    if (id !== null) {
      if (listener.channelId === id) return listener;
    } else {
      // Older gateways may omit the query. Never guess between channels.
      if (fallback && listener.channelId !== fallback.channelId) return undefined;
      fallback = listener;
    }
  }
  return fallback;
}

export interface SubmitSegmentInput {
  destPhone: string;
  destPhones?: string[];
  recipientTexts?: string[]; // HTTP V3 body per destination, in destPhones order
  srcId: string;
  serviceId: string;
  msgFmt: number;
  tpUdhi: number;
  pkTotal: number;
  pkNumber: number;
  payloadBytes: Uint8Array;
  linkId?: string;
  rawText?: string; // Optional full unsplit UTF-8 text (e.g. HTTP V3 <=1000-char single-request send)
  customRequestId?: string; // Optional explicit requestId (e.g. idempotency replay test)
  timer?: string; // Optional scheduled time yyyy-MM-dd HH:mm:ss
  bizProperties?: string; // Optional passthrough bizProperties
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
  receiptTargets?: { id: string; phone: string }[];
  returnedSmsCount?: number; // Actual smsId count returned in customerResults (for 100% phone return check)
}

export interface DeliveryReportEvent {
  protocol: ProtocolType;
  channelId: string;
  msgId: string;
  smsId?: string; // Per-recipient smsId (for deduplication & duplicate-push rate)
  destPhone: string;
  srcId: string;
  stat: string;
  errCode: number;
  isDelivered: boolean;
  isDuplicate?: boolean;
  cost?: number; // Billing units from HTTP V3 callback `cost` field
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

export interface ClientSocketStats {
  activeSockets: number;
  freeSockets: number;
  queuedRequests: number;
  maxSockets: number;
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
  getSocketStats?(): ClientSocketStats;
  cork?(): void;
  uncork?(): void;
  persistReports?: (batch: DeliveryReportEvent[]) => Promise<void>;
  onReceipt?: (event: DeliveryReportEvent) => void;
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
