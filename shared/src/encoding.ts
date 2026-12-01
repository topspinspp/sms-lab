import type {
  EncodingMode,
  EncodingPreviewResult,
  SmsSegmentPreview,
  UdhMode,
} from './types.js';
import { buildUdh } from './udh.js';

export const MAX_PDU_BYTES = 140;

export const MSG_FMT = {
  ASCII: 0,
  UCS2: 8,
  GBK: 15,
  GB18030: 15,
} as const;

export type CustomCharsetEncoder = (
  text: string,
  encoding: 'gbk' | 'gb18030'
) => {
  bytes: Uint8Array;
  unmappableChars: string[];
};

export interface SplitSmsOptions {
  encodingMode?: EncodingMode;
  udhMode?: UdhMode;
  normalizeCrlf?: boolean;
  refNum?: number;
  customEncoder?: CustomCharsetEncoder;
}

export interface SplitSmsChunk {
  index: number;
  total: number;
  text: string;
  udh: Uint8Array | null;
  bodyBytes: Uint8Array;
  payloadBytes: Uint8Array; // udh + bodyBytes
  msgFmt: number;
  encodingName: string;
  graphemeCount: number;
  hasEmoji: boolean;
  hasSurrogate: boolean;
}

export interface SplitSmsOutput {
  preview: EncodingPreviewResult;
  chunks: SplitSmsChunk[];
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
    : null;

export function segmentGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/**
 * Pure Big-Endian UTF-16 (UCS-2 / UTF-16BE) encoder.
 * Never uses utf16le; preserves surrogate pairs for Emoji & CJK Extension B+.
 */
export function encodeUtf16BE(str: string): Uint8Array {
  const bytes = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    bytes[i * 2] = (code >> 8) & 0xff;
    bytes[i * 2 + 1] = code & 0xff;
  }
  return bytes;
}

/**
 * Pure Big-Endian UTF-16 (UCS-2 / UTF-16BE) decoder.
 */
export function decodeUtf16BE(bytes: Uint8Array): string {
  const len = bytes.length - (bytes.length % 2);
  let out = '';
  // Process in chunks to avoid call-stack overflow on large buffers
  const codeUnits: number[] = [];
  for (let i = 0; i < len; i += 2) {
    codeUnits.push((bytes[i] << 8) | bytes[i + 1]);
    if (codeUnits.length >= 4096) {
      out += String.fromCharCode(...codeUnits);
      codeUnits.length = 0;
    }
  }
  if (codeUnits.length > 0) {
    out += String.fromCharCode(...codeUnits);
  }
  return out;
}

export function encodeAscii(str: string): { bytes: Uint8Array; unmappableChars: string[] } {
  const bytes: number[] = [];
  const unmappable = new Set<string>();
  for (const ch of str) {
    const cp = ch.codePointAt(0) ?? 0x3f;
    if (cp <= 0x7f) {
      bytes.push(cp);
    } else {
      bytes.push(0x3f); // '?'
      unmappable.add(ch);
    }
  }
  return { bytes: new Uint8Array(bytes), unmappableChars: Array.from(unmappable) };
}

export function decodeAscii(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const len = Math.floor(clean.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

const EMOJI_REGEX = /\p{Extended_Pictographic}/u;

export function hasEmojiChar(text: string): boolean {
  return EMOJI_REGEX.test(text);
}

export function hasSurrogatePair(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) return true;
  }
  return false;
}

function encodeCluster(
  cluster: string,
  encoding: Exclude<EncodingMode, 'auto'>,
  customEncoder?: CustomCharsetEncoder
): { bytes: Uint8Array; unmappableChars: string[] } {
  if (encoding === 'ucs2') {
    return { bytes: encodeUtf16BE(cluster), unmappableChars: [] };
  }
  if (encoding === 'ascii') {
    return encodeAscii(cluster);
  }
  if (customEncoder) {
    return customEncoder(cluster, encoding);
  }
  // Browser fallback when GBK/GB18030 encoder isn't supplied: estimate with UTF-8/2B fallback and warn
  const fallbackBytes: number[] = [];
  for (const cpStr of Array.from(cluster)) {
    const cp = cpStr.codePointAt(0) ?? 0x3f;
    if (cp <= 0x7f) fallbackBytes.push(cp);
    else if (cp <= 0xffff) fallbackBytes.push(0xa1, 0xa1);
    else fallbackBytes.push(0x81, 0x30, 0x81, 0x30);
  }
  return { bytes: new Uint8Array(fallbackBytes), unmappableChars: [] };
}

export function msgFmtForEncoding(encoding: Exclude<EncodingMode, 'auto'>): number {
  switch (encoding) {
    case 'ascii':
      return MSG_FMT.ASCII;
    case 'gbk':
    case 'gb18030':
      return MSG_FMT.GBK;
    case 'ucs2':
    default:
      return MSG_FMT.UCS2;
  }
}

export function encodingLabel(encoding: Exclude<EncodingMode, 'auto'>): string {
  switch (encoding) {
    case 'ascii':
      return 'ASCII (MsgFmt=0)';
    case 'gbk':
      return 'GBK (MsgFmt=15)';
    case 'gb18030':
      return 'GB18030 (MsgFmt=15)';
    case 'ucs2':
      return 'UCS-2 / UTF-16BE (MsgFmt=8)';
  }
}

export function computeBillingUnits(
  normalizedText: string,
  resolvedEncoding: Exclude<EncodingMode, 'auto'>,
  totalBytes: number
): number {
  if (resolvedEncoding === 'ascii') {
    return totalBytes <= 140 ? 1 : Math.ceil(totalBytes / 134);
  }
  const units = normalizedText.length;
  return units <= 70 ? 1 : Math.ceil(units / 67);
}

/**
 * Split SMS text into 140-byte compliant PDU segments without breaking grapheme clusters,
 * surrogate pairs, ZWJ emoji sequences, or multi-byte characters.
 */
export function splitSmsContent(text: string, options: SplitSmsOptions = {}): SplitSmsOutput {
  const encodingMode = options.encodingMode ?? 'auto';
  const udhMode = options.udhMode ?? '6byte';
  const normalizeCrlf = options.normalizeCrlf ?? false;
  const refNum = options.refNum ?? 1;

  const warnings: string[] = [];
  let normalizedText = text;
  if (normalizeCrlf) {
    normalizedText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  if (normalizedText.includes('\u0000')) {
    warnings.push('文本包含 NUL (\\u0000) 控制字符，部分网关会将其视为字符串结束符导致截断');
  }
  if (/[\u200B\u200C\uFEFF]/.test(normalizedText)) {
    warnings.push('文本包含零宽字符 (ZWSP/ZWNJ/BOM)，部分运营商网关可能过滤或按高风险内容拦截');
  }
  if (normalizedText.includes('\r\n') && !normalizeCrlf) {
    warnings.push('文本包含 \\r\\n 回车换行符，占用额外 2/4 字节并可能触发部分旧网关格式差异');
  }

  const resolvedEncoding: Exclude<EncodingMode, 'auto'> =
    encodingMode === 'auto'
      ? isPureAscii(normalizedText)
        ? 'ascii'
        : 'ucs2'
      : encodingMode;

  if (
    (resolvedEncoding === 'gbk' || resolvedEncoding === 'gb18030') &&
    !options.customEncoder
  ) {
    warnings.push('当前环境未注入 GBK/GB18030 编码器，预览字节数为估算值；后端实发将使用完整 iconv-lite 编码');
  }

  const msgFmt = msgFmtForEncoding(resolvedEncoding);
  const encName = encodingLabel(resolvedEncoding);
  const graphemes = segmentGraphemes(normalizedText);

  // Encode all graphemes once so we know exact total byte length
  const encodedUnits: Array<{
    text: string;
    bytes: Uint8Array;
  }> = [];
  const unmappableSet = new Set<string>();

  for (const g of graphemes) {
    const res = encodeCluster(g, resolvedEncoding, options.customEncoder);
    for (const ch of res.unmappableChars) unmappableSet.add(ch);
    encodedUnits.push({ text: g, bytes: res.bytes });
  }

  const totalBodyBytes = encodedUnits.reduce((sum, u) => sum + u.bytes.length, 0);
  const udhLen = udhMode === '7byte' ? 7 : 6;

  // Single SMS check
  const singleMaxBytes = MAX_PDU_BYTES;
  let maxSegmentBodyBytes = MAX_PDU_BYTES - udhLen;
  if (resolvedEncoding === 'ucs2' && maxSegmentBodyBytes % 2 !== 0) {
    // 7-byte UDH leaves 133 bytes -> floor to even 132 bytes for UTF-16BE code unit alignment
    maxSegmentBodyBytes -= 1;
  }

  interface RawSlice {
    text: string;
    bytes: Uint8Array;
    graphemeCount: number;
  }

  const slices: RawSlice[] = [];

  if (totalBodyBytes <= singleMaxBytes) {
    const combined = new Uint8Array(totalBodyBytes);
    let offset = 0;
    for (const u of encodedUnits) {
      combined.set(u.bytes, offset);
      offset += u.bytes.length;
    }
    slices.push({
      text: normalizedText,
      bytes: combined,
      graphemeCount: graphemes.length,
    });
  } else {
    let currentUnits: Array<{ text: string; bytes: Uint8Array }> = [];
    let currentBytes = 0;

    const flushCurrent = () => {
      if (currentUnits.length === 0) return;
      const buf = new Uint8Array(currentBytes);
      let offset = 0;
      let segText = '';
      for (const item of currentUnits) {
        segText += item.text;
        buf.set(item.bytes, offset);
        offset += item.bytes.length;
      }
      slices.push({
        text: segText,
        bytes: buf,
        graphemeCount: currentUnits.length,
      });
      currentUnits = [];
      currentBytes = 0;
    };

    for (const unit of encodedUnits) {
      if (unit.bytes.length > maxSegmentBodyBytes) {
        // Rare oversized grapheme cluster (e.g. massive ZWJ chain > 66 UTF-16 code units):
        // safely degrade to code-point splitting rather than breaking surrogate pairs.
        flushCurrent();
        const codePoints = Array.from(unit.text);
        let cpUnits: Array<{ text: string; bytes: Uint8Array }> = [];
        let cpBytes = 0;
        for (const cp of codePoints) {
          const cpRes = encodeCluster(cp, resolvedEncoding, options.customEncoder);
          if (cpBytes + cpRes.bytes.length > maxSegmentBodyBytes && cpUnits.length > 0) {
            const buf = new Uint8Array(cpBytes);
            let off = 0;
            let t = '';
            for (const item of cpUnits) {
              t += item.text;
              buf.set(item.bytes, off);
              off += item.bytes.length;
            }
            slices.push({ text: t, bytes: buf, graphemeCount: 1 });
            cpUnits = [];
            cpBytes = 0;
          }
          cpUnits.push({ text: cp, bytes: cpRes.bytes });
          cpBytes += cpRes.bytes.length;
        }
        if (cpUnits.length > 0) {
          currentUnits = cpUnits;
          currentBytes = cpBytes;
        }
        continue;
      }

      if (currentBytes + unit.bytes.length > maxSegmentBodyBytes) {
        flushCurrent();
      }
      currentUnits.push(unit);
      currentBytes += unit.bytes.length;
    }
    flushCurrent();
  }

  const total = slices.length;
  const isLongSms = total > 1;
  if (total > 10) {
    warnings.push(`长短信分片数达到 ${total} 条（超过常见运营商 10 条限制），部分网关或手机可能拒收或乱序`);
  }

  const unmappableChars = Array.from(unmappableSet);
  if (unmappableChars.length > 0) {
    warnings.push(
      `${resolvedEncoding.toUpperCase()} 编码无法表示 ${unmappableChars.length} 种字符 (${unmappableChars.slice(0, 8).join(' ')})，已替换为 '?'，建议切换为 UCS-2 或 Auto`
    );
  }

  const chunks: SplitSmsChunk[] = [];
  const segmentPreviews: SmsSegmentPreview[] = [];

  for (let i = 0; i < total; i++) {
    const s = slices[i];
    const udh = isLongSms ? buildUdh(refNum, total, i + 1, udhMode) : null;
    const udhBytesLen = udh ? udh.length : 0;
    const payloadBytes = new Uint8Array(udhBytesLen + s.bytes.length);
    if (udh) {
      payloadBytes.set(udh, 0);
    }
    payloadBytes.set(s.bytes, udhBytesLen);

    const udhHex = udh ? bytesToHex(udh) : '';
    const bodyHex = bytesToHex(s.bytes);
    const hasEmoji = hasEmojiChar(s.text);
    const hasSurrogate = hasSurrogatePair(s.text);

    chunks.push({
      index: i + 1,
      total,
      text: s.text,
      udh,
      bodyBytes: s.bytes,
      payloadBytes,
      msgFmt,
      encodingName: encName,
      graphemeCount: s.graphemeCount,
      hasEmoji,
      hasSurrogate,
    });

    segmentPreviews.push({
      index: i + 1,
      total,
      text: s.text,
      udhHex,
      bodyHex,
      totalBytes: payloadBytes.length,
      payloadBytes: s.bytes.length,
      udhBytes: udhBytesLen,
      msgFmt,
      encodingName: encName,
      graphemeCount: s.graphemeCount,
      hasEmoji,
      hasSurrogate,
    });
  }

  // Decode back body bytes to prove lossless round-trip on UCS-2 / ASCII
  let reassembledText = '';
  if (resolvedEncoding === 'ucs2') {
    const allBody = new Uint8Array(totalBodyBytes);
    let off = 0;
    for (const s of slices) {
      allBody.set(s.bytes, off);
      off += s.bytes.length;
    }
    reassembledText = decodeUtf16BE(allBody);
  } else if (resolvedEncoding === 'ascii') {
    const allBody = new Uint8Array(totalBodyBytes);
    let off = 0;
    for (const s of slices) {
      allBody.set(s.bytes, off);
      off += s.bytes.length;
    }
    reassembledText = decodeAscii(allBody);
  } else {
    reassembledText = slices.map((s) => s.text).join('');
  }

  return {
    preview: {
      originalText: text,
      normalizedText,
      resolvedEncoding,
      msgFmt,
      udhMode,
      isLongSms,
      totalSegments: total,
      billingUnits: computeBillingUnits(normalizedText, resolvedEncoding, totalBodyBytes),
      totalGraphemes: graphemes.length,
      totalCodePoints: Array.from(normalizedText).length,
      totalBytes: totalBodyBytes,
      unmappableChars,
      warnings,
      segments: segmentPreviews,
      reassembledText,
      losslessMatch: reassembledText === normalizedText && unmappableChars.length === 0,
    },
    chunks,
  };
}
