import iconv from 'iconv-lite';
import {
  LongSmsReassembler,
  bytesToHex,
  decodeAscii,
  decodeUtf16BE,
  parseUdh,
  splitSmsContent,
  type CustomCharsetEncoder,
  type EncodingMode,
  type MockInboxItem,
  type ProtocolType,
  type SplitSmsOutput,
  type UdhMode,
} from '@sms-lab/shared';

/**
 * Encode text into GBK or GB18030 using iconv-lite with accurate unmappable character detection.
 */
export const iconvCharsetEncoder: CustomCharsetEncoder = (text, encoding) => {
  const enc = encoding === 'gb18030' ? 'gb18030' : 'gbk';
  const chunks: Buffer[] = [];
  const unmappable = new Set<string>();

  for (const cp of Array.from(text)) {
    const encoded = iconv.encode(cp, enc);
    const decoded = iconv.decode(encoded, enc);
    if (cp !== '?' && (decoded !== cp || (encoded.length === 1 && encoded[0] === 0x3f))) {
      unmappable.add(cp);
    }
    chunks.push(encoded);
  }

  return {
    bytes: new Uint8Array(Buffer.concat(chunks)),
    unmappableChars: Array.from(unmappable),
  };
};

export interface FastPreparedChunk {
  index: number;
  msgFmt: number;
  payloadBytes: Buffer;
}

export interface FastPreparedSms {
  chunks: FastPreparedChunk[];
  udhMode: UdhMode;
}

function isPureAsciiFast(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * High-speed SMS segment preparation for load generation.
 * Uses native single-call Buffer encoding for single-segment ASCII/UCS-2 SMS (avoiding
 * Intl.Segmenter + per-character Uint8Array + UI hex string allocations), and falls back
 * to full grapheme-safe splitSmsContent() for multi-part SMS or GBK/GB18030.
 */
export function prepareSmsSegmentsFast(
  text: string,
  options: {
    encodingMode?: EncodingMode;
    udhMode?: UdhMode;
    normalizeCrlf?: boolean;
    refNum?: number;
  } = {}
): FastPreparedSms {
  const encodingMode = options.encodingMode ?? 'auto';
  const udhMode = options.udhMode ?? '6byte';
  const normalized = options.normalizeCrlf
    ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    : text;

  if (encodingMode === 'ascii' || (encodingMode === 'auto' && isPureAsciiFast(normalized))) {
    if (normalized.length <= 140) {
      return {
        udhMode,
        chunks: [{ index: 1, msgFmt: 0, payloadBytes: Buffer.from(normalized, 'ascii') }],
      };
    }
  } else if (encodingMode === 'auto' || encodingMode === 'ucs2') {
    if (normalized.length <= 70) {
      const buf = Buffer.from(normalized, 'utf16le');
      buf.swap16();
      return {
        udhMode,
        chunks: [{ index: 1, msgFmt: 8, payloadBytes: buf }],
      };
    }
  }

  const full = prepareSmsSegments(normalized, options);
  return {
    udhMode,
    chunks: full.chunks.map((c) => ({
      index: c.index,
      msgFmt: c.msgFmt,
      payloadBytes: Buffer.from(c.payloadBytes),
    })),
  };
}

/**
 * Clone precompiled multi-part chunks with an updated UDH reference number,
 * or return the precompiled single-segment array zero-copy.
 */
export function materializePreparedSms(
  precompiled: FastPreparedSms,
  refNum: number
): FastPreparedChunk[] {
  if (precompiled.chunks.length <= 1) {
    return precompiled.chunks;
  }
  const is7Byte = precompiled.udhMode === '7byte';
  return precompiled.chunks.map((c) => {
    const copy = Buffer.from(c.payloadBytes);
    if (is7Byte && copy.length >= 5) {
      copy[3] = (refNum >> 8) & 0xff;
      copy[4] = refNum & 0xff;
    } else if (!is7Byte && copy.length >= 4) {
      copy[3] = refNum & 0xff;
    }
    return {
      index: c.index,
      msgFmt: c.msgFmt,
      payloadBytes: copy,
    };
  });
}

export function prepareSmsSegments(
  text: string,
  options: {
    encodingMode?: EncodingMode;
    udhMode?: UdhMode;
    normalizeCrlf?: boolean;
    refNum?: number;
  } = {}
): SplitSmsOutput {
  return splitSmsContent(text, {
    ...options,
    customEncoder: iconvCharsetEncoder,
  });
}

export function decodeSmsBody(bytes: Uint8Array, msgFmt: number): string {
  const buf = Buffer.from(bytes);
  switch (msgFmt) {
    case 0:
      return decodeAscii(bytes);
    case 8:
      return decodeUtf16BE(bytes);
    case 15:
      // GB18030 is a strict superset of GBK
      return iconv.decode(buf, 'gb18030');
    case 3:
    case 4:
      return buf.toString('hex');
    default:
      return buf.toString('utf8');
  }
}

export function writeFixedString(
  buf: Buffer,
  offset: number,
  length: number,
  str: string
): void {
  buf.fill(0, offset, offset + length);
  if (str) {
    buf.write(str, offset, length, 'utf8');
  }
}

export function readFixedString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nullIdx = slice.indexOf(0);
  const end = nullIdx === -1 ? slice.length : nullIdx;
  return slice.subarray(0, end).toString('utf8');
}

let cachedSecEpoch = -1;
let cachedMmDdResult: { str: string; num: number } = { str: '0101000000', num: 101000000 };
let cachedYyyyMmDdFull = '19700101000000';
let cachedMinEpoch = -1;
let cachedSubmitTimeStr = '7001010000';

export function formatTimestampMMDDHHMMSS(date?: Date): {
  str: string;
  num: number;
} {
  if (!date) {
    const secEpoch = Math.floor(Date.now() / 1000);
    if (secEpoch === cachedSecEpoch) {
      return cachedMmDdResult;
    }
    const d = new Date(secEpoch * 1000);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const yyyy = String(d.getFullYear());
    const str = `${mm}${dd}${hh}${mi}${ss}`;
    cachedSecEpoch = secEpoch;
    cachedMmDdResult = { str, num: Number.parseInt(str, 10) };
    cachedYyyyMmDdFull = `${yyyy}${str}`;
    return cachedMmDdResult;
  }
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const str = `${mm}${dd}${hh}${mi}${ss}`;
  return { str, num: Number.parseInt(str, 10) };
}

export function formatTimestampYYYYMMDDHHMMSS(date?: Date): string {
  if (!date) {
    formatTimestampMMDDHHMMSS();
    return cachedYyyyMmDdFull;
  }
  const yyyy = String(date.getFullYear());
  const mmdd = formatTimestampMMDDHHMMSS(date).str;
  return `${yyyy}${mmdd}`;
}

export function formatSubmitTimeYYMMDDHHMM(date?: Date): string {
  if (!date) {
    const minEpoch = Math.floor(Date.now() / 60000);
    if (minEpoch === cachedMinEpoch) {
      return cachedSubmitTimeStr;
    }
    const d = new Date(minEpoch * 60000);
    const yy = String(d.getFullYear() % 100).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    cachedMinEpoch = minEpoch;
    cachedSubmitTimeStr = `${yy}${mm}${dd}${hh}${mi}`;
    return cachedSubmitTimeStr;
  }
  const yy = String(date.getFullYear() % 100).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${yy}${mm}${dd}${hh}${mi}`;
}

export function encodingLabelForMsgFmt(msgFmt: number): string {
  switch (msgFmt) {
    case 0:
      return 'ASCII (0)';
    case 8:
      return 'UCS-2 / UTF-16BE (8)';
    case 15:
      return 'GBK/GB18030 (15)';
    default:
      return `Fmt(${msgFmt})`;
  }
}

export function buildMockInboxItem(params: {
  protocol: ProtocolType;
  phone: string;
  spId: string;
  msgId: string;
  msgFmt: number;
  tpUdhi: number;
  rawPayload: Uint8Array;
  reassembler: LongSmsReassembler;
  pkTotalHint?: number;
  pkNumberHint?: number;
}): MockInboxItem {
  const { protocol, phone, spId, msgId, msgFmt, tpUdhi, rawPayload, reassembler } = params;
  const parsedUdh = tpUdhi === 1 ? parseUdh(rawPayload) : null;

  if (parsedUdh && parsedUdh.total > 1) {
    const udhHex = bytesToHex(rawPayload.subarray(0, parsedUdh.udhLength));
    const bodyHex = bytesToHex(parsedUdh.bodyBytes);
    const res = reassembler.push({
      protocol,
      phone,
      refNum: parsedUdh.refNum,
      total: parsedUdh.total,
      seq: parsedUdh.seq,
      bodyBytes: parsedUdh.bodyBytes,
      msgFmt,
      udhHex,
      bodyHex,
      rawLength: rawPayload.length,
      msgId,
      spId,
    });

    return {
      id: `${protocol}:${phone}:${parsedUdh.refNum}:${parsedUdh.total}:${res.createdAt}`,
      protocol,
      phone,
      spId,
      msgId,
      isLongSms: true,
      refNum: parsedUdh.refNum,
      totalParts: parsedUdh.total,
      receivedParts: res.receivedParts,
      completed: res.completed,
      msgFmt,
      encodingName: encodingLabelForMsgFmt(msgFmt),
      text: decodeSmsBody(res.combinedBytes, msgFmt),
      segments: res.segments.map((s) => ({
        seq: s.seq,
        total: s.total,
        refNum: s.refNum,
        udhHex: s.udhHex,
        bodyHex: s.bodyHex,
        msgFmt: s.msgFmt,
        rawLength: s.rawLength,
        receivedAt: s.receivedAt,
      })),
      receivedAt: res.createdAt,
      updatedAt: res.updatedAt,
    };
  }

  const nowIso = new Date().toISOString();
  return {
    id: `${protocol}:${msgId}:${phone}`,
    protocol,
    phone,
    spId,
    msgId,
    isLongSms: false,
    refNum: 0,
    totalParts: params.pkTotalHint || 1,
    receivedParts: params.pkNumberHint || 1,
    completed: true,
    msgFmt,
    encodingName: encodingLabelForMsgFmt(msgFmt),
    text: decodeSmsBody(rawPayload, msgFmt),
    segments: [
      {
        seq: 1,
        total: 1,
        refNum: 0,
        udhHex: '',
        bodyHex: bytesToHex(rawPayload),
        msgFmt,
        rawLength: rawPayload.length,
        receivedAt: nowIso,
      },
    ],
    receivedAt: nowIso,
    updatedAt: nowIso,
  };
}

export class SequenceGenerator {
  private seq = 0;

  next(): number {
    this.seq = (this.seq + 1) >>> 0;
    if (this.seq === 0) this.seq = 1;
    return this.seq;
  }
}
