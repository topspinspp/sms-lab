import type { ProtocolType, UdhMode } from './types.js';

export interface ParsedUdh {
  udhLength: number; // total UDH bytes including the UDHL byte
  mode: UdhMode;
  iei: number;
  refNum: number;
  total: number;
  seq: number;
  bodyBytes: Uint8Array;
}

/**
 * Build GSM 03.40 User Data Header (UDH) for concatenated SMS.
 * - 6byte: [0x05, 0x00, 0x03, ref(1B), total(1B), seq(1B)]
 * - 7byte: [0x06, 0x08, 0x04, refHi(1B), refLo(1B), total(1B), seq(1B)]
 */
export function buildUdh(
  refNum: number,
  total: number,
  seq: number,
  mode: UdhMode = '6byte'
): Uint8Array {
  if (total < 1 || total > 255) {
    throw new RangeError(`UDH total parts must be 1..255, got ${total}`);
  }
  if (seq < 1 || seq > total) {
    throw new RangeError(`UDH seq must be 1..${total}, got ${seq}`);
  }
  if (mode === '7byte') {
    const r = refNum & 0xffff;
    return new Uint8Array([0x06, 0x08, 0x04, (r >> 8) & 0xff, r & 0xff, total & 0xff, seq & 0xff]);
  }
  return new Uint8Array([0x05, 0x00, 0x03, refNum & 0xff, total & 0xff, seq & 0xff]);
}

/**
 * Parse GSM 03.40 UDH header from a PDU payload when TP-UDHI = 1.
 * Supports 6-byte (IEI=0x00) and 7-byte (IEI=0x08) concat headers, including chained IEs.
 */
export function parseUdh(bytes: Uint8Array): ParsedUdh | null {
  if (bytes.length < 6) return null;
  const udhl = bytes[0];
  const totalUdhLen = udhl + 1;
  if (udhl < 5 || totalUdhLen > bytes.length) {
    return null;
  }

  let offset = 1;
  while (offset + 1 < totalUdhLen) {
    const iei = bytes[offset];
    const ieLen = bytes[offset + 1];
    const ieStart = offset + 2;
    const ieEnd = ieStart + ieLen;
    if (ieEnd > totalUdhLen) break;

    if (iei === 0x00 && ieLen === 3) {
      return {
        udhLength: totalUdhLen,
        mode: '6byte',
        iei,
        refNum: bytes[ieStart],
        total: bytes[ieStart + 1],
        seq: bytes[ieStart + 2],
        bodyBytes: bytes.subarray(totalUdhLen),
      };
    }

    if (iei === 0x08 && ieLen === 4) {
      return {
        udhLength: totalUdhLen,
        mode: '7byte',
        iei,
        refNum: (bytes[ieStart] << 8) | bytes[ieStart + 1],
        total: bytes[ieStart + 2],
        seq: bytes[ieStart + 3],
        bodyBytes: bytes.subarray(totalUdhLen),
      };
    }

    offset = ieEnd;
  }

  return null;
}

/**
 * Per-phone bucket reference number generator to avoid concurrent ref collisions.
 */
export class RefNumGenerator {
  private readonly counters = new Map<string, number>();
  private readonly maxBuckets: number;

  constructor(maxBuckets = 10000) {
    this.maxBuckets = maxBuckets;
  }

  next(phone: string, mode: UdhMode): number {
    const maxVal = mode === '7byte' ? 65535 : 255;
    let cur = this.counters.get(phone) ?? 0;
    cur = (cur % maxVal) + 1;
    if (!this.counters.has(phone) && this.counters.size >= this.maxBuckets) {
      const oldest = this.counters.keys().next().value;
      if (oldest !== undefined) this.counters.delete(oldest);
    }
    this.counters.set(phone, cur);
    return cur;
  }

  reset(): void {
    this.counters.clear();
  }
}

export interface ReassemblyPartInput {
  protocol: ProtocolType;
  phone: string;
  refNum: number;
  total: number;
  seq: number;
  bodyBytes: Uint8Array;
  msgFmt: number;
  udhHex?: string;
  bodyHex?: string;
  rawLength?: number;
  msgId?: string;
  spId?: string;
}

export interface ReassembledSegmentRecord {
  seq: number;
  total: number;
  refNum: number;
  udhHex: string;
  bodyHex: string;
  msgFmt: number;
  rawLength: number;
  bodyBytes: Uint8Array;
  receivedAt: string;
}

export interface ReassemblyEntry {
  key: string;
  protocol: ProtocolType;
  phone: string;
  spId: string;
  msgId: string;
  refNum: number;
  total: number;
  msgFmt: number;
  completed: boolean;
  segments: Map<number, ReassembledSegmentRecord>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ReassembledResult {
  key: string;
  completed: boolean;
  protocol: ProtocolType;
  phone: string;
  spId: string;
  msgId: string;
  refNum: number;
  total: number;
  receivedParts: number;
  msgFmt: number;
  combinedBytes: Uint8Array;
  segments: ReassembledSegmentRecord[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Reassembles concatenated long SMS segments in order by (protocol, phone, refNum, total).
 * Includes TTL cleanup to prevent memory leaks during sustained high-QPS load testing.
 */
export class LongSmsReassembler {
  private readonly entries = new Map<string, ReassemblyEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = 120_000, maxEntries = 5000) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  push(input: ReassemblyPartInput): ReassembledResult {
    const now = Date.now();
    this.cleanup(now);

    const key = `${input.protocol}:${input.phone}:${input.refNum}:${input.total}`;
    let entry = this.entries.get(key);

    if (!entry || (entry.completed && entry.segments.has(input.seq))) {
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
      entry = {
        key,
        protocol: input.protocol,
        phone: input.phone,
        spId: input.spId ?? '',
        msgId: input.msgId ?? '',
        refNum: input.refNum,
        total: input.total,
        msgFmt: input.msgFmt,
        completed: false,
        segments: new Map(),
        createdAtMs: now,
        updatedAtMs: now,
      };
      this.entries.set(key, entry);
    }

    entry.updatedAtMs = now;
    if (input.msgId) entry.msgId = input.msgId;
    if (input.spId) entry.spId = input.spId;

    entry.segments.set(input.seq, {
      seq: input.seq,
      total: input.total,
      refNum: input.refNum,
      udhHex: input.udhHex ?? '',
      bodyHex: input.bodyHex ?? '',
      msgFmt: input.msgFmt,
      rawLength: input.rawLength ?? input.bodyBytes.length,
      bodyBytes: input.bodyBytes,
      receivedAt: new Date(now).toISOString(),
    });

    let allPresent = entry.segments.size >= entry.total;
    if (allPresent) {
      for (let i = 1; i <= entry.total; i++) {
        if (!entry.segments.has(i)) {
          allPresent = false;
          break;
        }
      }
    }
    entry.completed = allPresent;

    const orderedSegments = Array.from(entry.segments.values()).sort((a, b) => a.seq - b.seq);
    const totalBytesLen = orderedSegments.reduce((acc, s) => acc + s.bodyBytes.length, 0);
    const combinedBytes = new Uint8Array(totalBytesLen);
    let offset = 0;
    for (const seg of orderedSegments) {
      combinedBytes.set(seg.bodyBytes, offset);
      offset += seg.bodyBytes.length;
    }

    if (entry.completed) {
      // Remove completed entry so future wrap-around refNum for the same phone starts fresh
      this.entries.delete(key);
    }

    return {
      key,
      completed: entry.completed,
      protocol: entry.protocol,
      phone: entry.phone,
      spId: entry.spId,
      msgId: entry.msgId,
      refNum: entry.refNum,
      total: entry.total,
      receivedParts: orderedSegments.length,
      msgFmt: entry.msgFmt,
      combinedBytes,
      segments: orderedSegments,
      createdAt: new Date(entry.createdAtMs).toISOString(),
      updatedAt: new Date(entry.updatedAtMs).toISOString(),
    };
  }

  cleanup(now = Date.now()): void {
    for (const [k, v] of this.entries) {
      if (now - v.updatedAtMs > this.ttlMs) {
        this.entries.delete(k);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get pendingCount(): number {
    return this.entries.size;
  }
}
