import type { CapturedPacket, PacketField, ProtocolType } from '@sms-lab/shared';
import type { RawPacketEvent } from '../protocols/common.js';
import { inspectProtocolPacket } from '../protocols/inspector.js';

function matchFields(fields: PacketField[], query: string): boolean {
  for (const f of fields) {
    if (String(f.value).toLowerCase().includes(query)) return true;
    if (f.rawHex && f.rawHex.toLowerCase().includes(query)) return true;
    if (f.children && matchFields(f.children, query)) return true;
  }
  return false;
}

export class PacketCaptureBuffer {
  private readonly maxItems: number;
  private readonly ring: Array<CapturedPacket | undefined>;
  private writeIndex = 0;
  private count = 0;
  private seq = 0;
  private readonly listeners = new Set<(pkt: CapturedPacket) => void>();

  constructor(maxItems = 500) {
    this.maxItems = Math.max(1, maxItems);
    this.ring = new Array<CapturedPacket | undefined>(this.maxItems);
  }

  subscribe(fn: (pkt: CapturedPacket) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  record(event: RawPacketEvent): CapturedPacket {
    const meta = inspectProtocolPacket(event.protocol, event.frame);
    const pkt: CapturedPacket = {
      id: `pkt-${++this.seq}`,
      timestamp: new Date().toISOString(),
      protocol: event.protocol,
      channelId: event.channelId,
      channelName: event.channelName,
      direction: event.direction,
      source: event.source,
      commandId: meta.commandId,
      commandName: meta.commandName,
      sequenceId: meta.sequenceId,
      length: event.frame.length,
      rawHex: event.frame.toString('hex'),
      fields: meta.fields,
      summary: meta.summary,
    };

    this.ring[this.writeIndex] = pkt;
    this.writeIndex = (this.writeIndex + 1) % this.maxItems;
    if (this.count < this.maxItems) {
      this.count++;
    }

    for (const fn of this.listeners) {
      fn(pkt);
    }

    return pkt;
  }

  private toNewestFirstArray(): CapturedPacket[] {
    const result: CapturedPacket[] = new Array(this.count);
    for (let i = 0; i < this.count; i++) {
      const idx = (this.writeIndex - 1 - i + this.maxItems) % this.maxItems;
      result[i] = this.ring[idx]!;
    }
    return result;
  }

  query(filters?: {
    protocol?: ProtocolType;
    direction?: 'outbound' | 'inbound';
    source?: 'client' | 'mock';
    channelId?: string;
    channelIds?: string[];
    command?: string;
    q?: string;
    limit?: number;
  }): CapturedPacket[] {
    let list = this.toNewestFirstArray();
    if (filters?.protocol) {
      list = list.filter((p) => p.protocol === filters.protocol);
    }
    if (filters?.direction) {
      list = list.filter((p) => p.direction === filters.direction);
    }
    if (filters?.source) {
      list = list.filter((p) => p.source === filters.source);
    }
    if (filters?.channelId) {
      const targetId = filters.channelId;
      list =
        targetId === '__mock__'
          ? list.filter((p) => p.source === 'mock')
          : list.filter((p) => p.channelId === targetId);
    } else if (filters?.channelIds && filters.channelIds.length > 0) {
      const set = new Set(filters.channelIds);
      const includeMock = set.has('__mock__');
      list = list.filter(
        (p) => (p.channelId ? set.has(p.channelId) : false) || (includeMock && p.source === 'mock')
      );
    }
    const term = (filters?.q || filters?.command || '').trim().toLowerCase();
    if (term) {
      list = list.filter(
        (p) =>
          p.commandName.toLowerCase().includes(term) ||
          p.summary.toLowerCase().includes(term) ||
          (p.channelName?.toLowerCase().includes(term) ?? false) ||
          String(p.sequenceId).includes(term) ||
          p.rawHex.toLowerCase().includes(term) ||
          matchFields(p.fields, term)
      );
    }
    const limit = Math.min(this.maxItems, filters?.limit ?? 150);
    return list.slice(0, limit);
  }

  exportPackets(
    format: 'json' | 'txt',
    filters?: Parameters<PacketCaptureBuffer['query']>[0]
  ): string {
    const items = this.query({ ...filters, limit: filters?.limit ?? this.maxItems });
    if (format === 'json') {
      return JSON.stringify(items, null, 2);
    }
    return items
      .map((p) => {
        const fieldLines = p.fields
          .map((f) => `  - ${f.name}: ${f.value} (${f.length}B)`)
          .join('\n');
        const chTag = p.channelName || p.channelId || p.source;
        return `[${p.timestamp}] [${p.protocol.toUpperCase()}] [${chTag}] [${p.source}:${p.direction}] ${p.commandName} seq=${p.sequenceId} len=${p.length}B\n  Summary: ${p.summary}\n${fieldLines}\n  Hex: ${p.rawHex}`;
      })
      .join('\n\n');
  }

  clear(): void {
    this.ring.fill(undefined);
    this.writeIndex = 0;
    this.count = 0;
  }
}
