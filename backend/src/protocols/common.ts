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

export interface ISmsClient {
  readonly protocol: ProtocolType;
  readonly channelId: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  submit(input: SubmitSegmentInput): Promise<SubmitAck>;
  isConnected(): boolean;
  getInFlight(): number;
  getWindowSize(): number;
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
