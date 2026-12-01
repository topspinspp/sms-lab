import crypto from 'node:crypto';
import type { PacketField } from '@sms-lab/shared';
import {
  formatTimestampMMDDHHMMSS,
  readFixedString,
  writeFixedString,
} from '../codec-helper.js';
import type { InspectedPacketMeta } from '../common.js';
import {
  SMGP_CMD,
  SMGP_TLV_NAMES,
  SMGP_TLV_TAG,
  smgpCommandName,
  smgpStatusText,
} from './constants.js';

export interface SmgpHeader {
  packetLength: number;
  requestId: number;
  sequenceId: number;
}

export interface SmgpTlv {
  tag: number;
  value: Buffer;
}

export interface SmgpLoginMsg {
  sequenceId: number;
  clientId: string;
  authenticatorClient: Buffer;
  loginMode: number;
  timestamp: number;
  clientVersion: number;
}

export interface SmgpLoginRespMsg {
  sequenceId: number;
  status: number;
  authenticatorServer: Buffer;
  serverVersion: number;
}

export interface SmgpSubmitMsg {
  sequenceId: number;
  msgType: number;
  needReport: number;
  priority: number;
  serviceId: string;
  feeType: string;
  feeCode: string;
  fixedFee: string;
  msgFormat: number;
  validTime: string;
  atTime: string;
  srcTermId: string;
  chargeTermId: string;
  destTermIds: string[];
  msgContent: Buffer;
  reserve: string;
  tlvs: SmgpTlv[];
}

export interface SmgpSubmitRespMsg {
  sequenceId: number;
  msgId: Buffer; // 10 bytes
  status: number;
}

export interface SmgpStatusReport {
  msgIdHex: string;
  sub: string;
  dlvrd: string;
  submitDate: string;
  doneDate: string;
  stat: string;
  err: string;
  txt: string;
}

export interface SmgpDeliverMsg {
  sequenceId: number;
  msgId: Buffer; // 10 bytes
  isReport: number;
  msgFormat: number;
  recvTime: string;
  srcTermId: string;
  destTermId: string;
  msgContent: Buffer;
  reserve: string;
  tlvs: SmgpTlv[];
  report?: SmgpStatusReport;
}

export interface SmgpDeliverRespMsg {
  sequenceId: number;
  msgId: Buffer; // 10 bytes
  status: number;
}

export function computeSmgpAuthClient(
  clientId: string,
  sharedSecret: string,
  timestampStr: string
): Buffer {
  // SMGP uses 7 zero bytes between ClientID and SharedSecret
  return crypto
    .createHash('md5')
    .update(
      Buffer.concat([
        Buffer.from(clientId, 'utf8'),
        Buffer.alloc(7, 0),
        Buffer.from(sharedSecret, 'utf8'),
        Buffer.from(timestampStr.padStart(10, '0'), 'utf8'),
      ])
    )
    .digest();
}

export function computeSmgpAuthServer(
  status: number,
  authClient: Buffer,
  sharedSecret: string
): Buffer {
  const statusBuf = Buffer.alloc(4);
  statusBuf.writeUInt32BE(status >>> 0, 0);
  return crypto
    .createHash('md5')
    .update(Buffer.concat([statusBuf, authClient, Buffer.from(sharedSecret, 'utf8')]))
    .digest();
}

export function writeSmgpHeader(
  buf: Buffer,
  requestId: number,
  sequenceId: number
): void {
  buf.writeUInt32BE(buf.length, 0);
  buf.writeUInt32BE(requestId >>> 0, 4);
  buf.writeUInt32BE(sequenceId >>> 0, 8);
}

export function decodeSmgpHeader(buf: Buffer): SmgpHeader {
  return {
    packetLength: buf.readUInt32BE(0),
    requestId: buf.readUInt32BE(4),
    sequenceId: buf.readUInt32BE(8),
  };
}

export function encodeSmgpTlvs(tlvs: SmgpTlv[]): Buffer {
  if (tlvs.length === 0) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  for (const tlv of tlvs) {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16BE(tlv.tag & 0xffff, 0);
    hdr.writeUInt16BE(tlv.value.length & 0xffff, 2);
    parts.push(hdr, tlv.value);
  }
  return Buffer.concat(parts);
}

export function decodeSmgpTlvs(buf: Buffer, startOffset: number): SmgpTlv[] {
  const tlvs: SmgpTlv[] = [];
  let off = startOffset;
  while (off + 4 <= buf.length) {
    const tag = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    off += 4;
    if (off + len > buf.length) break;
    tlvs.push({
      tag,
      value: Buffer.from(buf.subarray(off, off + len)),
    });
    off += len;
  }
  return tlvs;
}

export function getSmgpTlvUInt8(tlvs: SmgpTlv[], tag: number): number | undefined {
  const found = tlvs.find((t) => t.tag === tag);
  if (!found || found.value.length < 1) return undefined;
  return found.value.readUInt8(0);
}

export function getSmgpTlvString(tlvs: SmgpTlv[], tag: number): string | undefined {
  const found = tlvs.find((t) => t.tag === tag);
  if (!found) return undefined;
  return readFixedString(found.value, 0, found.value.length);
}

export function makeUInt8Tlv(tag: number, val: number): SmgpTlv {
  const value = Buffer.alloc(1);
  value.writeUInt8(val & 0xff, 0);
  return { tag, value };
}

export function makeStringTlv(tag: number, val: string, fixedLen?: number): SmgpTlv {
  const raw = Buffer.from(val, 'utf8');
  const len = fixedLen ?? raw.length;
  const value = Buffer.alloc(len);
  raw.copy(value, 0, 0, Math.min(raw.length, len));
  return { tag, value };
}

export function encodeSmgpLogin(params: {
  sequenceId: number;
  clientId: string;
  sharedSecret: string;
  loginMode?: number;
  clientVersion?: number;
  timestampStr?: string;
  timestampNum?: number;
}): Buffer {
  const ts =
    params.timestampStr && params.timestampNum !== undefined
      ? { str: params.timestampStr, num: params.timestampNum }
      : formatTimestampMMDDHHMMSS();
  const auth = computeSmgpAuthClient(params.clientId, params.sharedSecret, ts.str);
  const buf = Buffer.alloc(12 + 30);
  writeSmgpHeader(buf, SMGP_CMD.LOGIN, params.sequenceId);
  writeFixedString(buf, 12, 8, params.clientId);
  auth.copy(buf, 20, 0, 16);
  buf.writeUInt8((params.loginMode ?? 2) & 0xff, 36);
  buf.writeUInt32BE(ts.num >>> 0, 37);
  buf.writeUInt8((params.clientVersion ?? 0x30) & 0xff, 41);
  return buf;
}

export function decodeSmgpLogin(buf: Buffer): SmgpLoginMsg {
  if (buf.length < 42) {
    throw new Error(`Truncated SMGP_LOGIN frame: ${buf.length} < 42`);
  }
  return {
    sequenceId: buf.readUInt32BE(8),
    clientId: readFixedString(buf, 12, 8),
    authenticatorClient: Buffer.from(buf.subarray(20, 36)),
    loginMode: buf.readUInt8(36),
    timestamp: buf.readUInt32BE(37),
    clientVersion: buf.readUInt8(41),
  };
}

export function encodeSmgpLoginResp(msg: SmgpLoginRespMsg): Buffer {
  const buf = Buffer.alloc(12 + 21);
  writeSmgpHeader(buf, SMGP_CMD.LOGIN_RESP, msg.sequenceId);
  buf.writeUInt32BE(msg.status >>> 0, 12);
  msg.authenticatorServer.copy(buf, 16, 0, 16);
  buf.writeUInt8(msg.serverVersion & 0xff, 32);
  return buf;
}

export function decodeSmgpLoginResp(buf: Buffer): SmgpLoginRespMsg {
  return {
    sequenceId: buf.readUInt32BE(8),
    status: buf.readUInt32BE(12),
    authenticatorServer: Buffer.from(buf.subarray(16, 32)),
    serverVersion: buf.readUInt8(32),
  };
}

export function encodeSmgpSubmit(msg: SmgpSubmitMsg): Buffer {
  const destCount = Math.min(100, Math.max(1, msg.destTermIds.length));
  const msgLen = Math.min(255, msg.msgContent.length);
  const tlvBuf = encodeSmgpTlvs(msg.tlvs);
  const fixedBodyLen = 1 + 1 + 1 + 10 + 2 + 6 + 6 + 1 + 17 + 17 + 21 + 21 + 1 + 21 * destCount + 1 + msgLen + 8;
  const buf = Buffer.alloc(12 + fixedBodyLen + tlvBuf.length);
  writeSmgpHeader(buf, SMGP_CMD.SUBMIT, msg.sequenceId);

  let off = 12;
  buf.writeUInt8(msg.msgType & 0xff, off++);
  buf.writeUInt8(msg.needReport & 0xff, off++);
  buf.writeUInt8(msg.priority & 0xff, off++);
  writeFixedString(buf, off, 10, msg.serviceId);
  off += 10;
  writeFixedString(buf, off, 2, msg.feeType);
  off += 2;
  writeFixedString(buf, off, 6, msg.feeCode);
  off += 6;
  writeFixedString(buf, off, 6, msg.fixedFee);
  off += 6;
  buf.writeUInt8(msg.msgFormat & 0xff, off++);
  writeFixedString(buf, off, 17, msg.validTime);
  off += 17;
  writeFixedString(buf, off, 17, msg.atTime);
  off += 17;
  writeFixedString(buf, off, 21, msg.srcTermId);
  off += 21;
  writeFixedString(buf, off, 21, msg.chargeTermId);
  off += 21;
  buf.writeUInt8(destCount & 0xff, off++);
  for (let i = 0; i < destCount; i++) {
    writeFixedString(buf, off, 21, msg.destTermIds[i] ?? '');
    off += 21;
  }
  buf.writeUInt8(msgLen & 0xff, off++);
  msg.msgContent.copy(buf, off, 0, msgLen);
  off += msgLen;
  writeFixedString(buf, off, 8, msg.reserve);
  off += 8;
  tlvBuf.copy(buf, off);
  return buf;
}

export function decodeSmgpSubmit(buf: Buffer): SmgpSubmitMsg {
  const sequenceId = buf.readUInt32BE(8);
  let off = 12;
  const msgType = buf.readUInt8(off++);
  const needReport = buf.readUInt8(off++);
  const priority = buf.readUInt8(off++);
  const serviceId = readFixedString(buf, off, 10);
  off += 10;
  const feeType = readFixedString(buf, off, 2);
  off += 2;
  const feeCode = readFixedString(buf, off, 6);
  off += 6;
  const fixedFee = readFixedString(buf, off, 6);
  off += 6;
  const msgFormat = buf.readUInt8(off++);
  const validTime = readFixedString(buf, off, 17);
  off += 17;
  const atTime = readFixedString(buf, off, 17);
  off += 17;
  const srcTermId = readFixedString(buf, off, 21);
  off += 21;
  const chargeTermId = readFixedString(buf, off, 21);
  off += 21;
  const destCount = buf.readUInt8(off++);
  if (off + destCount * 21 + 9 > buf.length) {
    throw new Error(`Truncated SMGP_SUBMIT destinations: buf=${buf.length}, destCount=${destCount}`);
  }
  const destTermIds: string[] = [];
  for (let i = 0; i < destCount; i++) {
    destTermIds.push(readFixedString(buf, off, 21));
    off += 21;
  }
  const msgLen = buf.readUInt8(off++);
  if (off + msgLen + 8 > buf.length) {
    throw new Error(`Truncated SMGP_SUBMIT body: buf=${buf.length}, need=${off + msgLen + 8}`);
  }
  const msgContent = Buffer.from(buf.subarray(off, off + msgLen));
  off += msgLen;
  const reserve = readFixedString(buf, off, 8);
  off += 8;
  const tlvs = decodeSmgpTlvs(buf, off);

  return {
    sequenceId,
    msgType,
    needReport,
    priority,
    serviceId,
    feeType,
    feeCode,
    fixedFee,
    msgFormat,
    validTime,
    atTime,
    srcTermId,
    chargeTermId,
    destTermIds,
    msgContent,
    reserve,
    tlvs,
  };
}

export interface SmgpSubmitFast {
  sequenceId: number;
  needReport: number;
  msgFormat: number;
  srcTermId: string;
  destTermIds: string[];
  udhi: number;
  contentOffset: number;
  contentLength: number;
}

/**
 * Zero-copy fast decoder for SMGP 3.0 stub hot path.
 * Avoids decoding billing/time strings and parses TP_UDHI TLV inline.
 */
export function decodeSmgpSubmitFast(buf: Buffer): SmgpSubmitFast {
  if (buf.length < 126) {
    throw new Error(`Truncated SMGP_SUBMIT frame: ${buf.length} < 126`);
  }
  const sequenceId = buf.readUInt32BE(8);
  const needReport = buf.readUInt8(13);
  const msgFormat = buf.readUInt8(39);
  const srcTermId = readFixedString(buf, 74, 21);
  let off = 116; // 74 + srcTermId(21) + chargeTermId(21)
  const destCount = buf.readUInt8(off++);
  if (off + destCount * 21 + 9 > buf.length) {
    throw new Error(`Truncated SMGP_SUBMIT destinations: buf=${buf.length}, destCount=${destCount}`);
  }
  const destTermIds: string[] = [];
  for (let i = 0; i < destCount; i++) {
    destTermIds.push(readFixedString(buf, off, 21));
    off += 21;
  }
  const contentLength = buf.readUInt8(off++);
  const contentOffset = off;
  if (contentOffset + contentLength + 8 > buf.length) {
    throw new Error(
      `Truncated SMGP_SUBMIT body: buf=${buf.length}, need=${contentOffset + contentLength + 8}`
    );
  }
  off += contentLength + 8; // skip msgContent + reserve

  let udhi = 0;
  while (off + 4 <= buf.length) {
    const tag = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    off += 4;
    if (off + len > buf.length) break;
    if (tag === SMGP_TLV_TAG.TP_UDHI && len >= 1) {
      udhi = buf.readUInt8(off);
      break;
    }
    off += len;
  }

  return {
    sequenceId,
    needReport,
    msgFormat,
    srcTermId,
    destTermIds,
    udhi,
    contentOffset,
    contentLength,
  };
}

export function encodeSmgpSubmitResp(msg: SmgpSubmitRespMsg): Buffer {
  const buf = Buffer.alloc(12 + 14);
  writeSmgpHeader(buf, SMGP_CMD.SUBMIT_RESP, msg.sequenceId);
  msg.msgId.copy(buf, 12, 0, 10);
  buf.writeUInt32BE(msg.status >>> 0, 22);
  return buf;
}

export function decodeSmgpSubmitResp(buf: Buffer): SmgpSubmitRespMsg {
  return {
    sequenceId: buf.readUInt32BE(8),
    msgId: Buffer.from(buf.subarray(12, 22)),
    status: buf.readUInt32BE(22),
  };
}

/**
 * Encode SMGP 3.0 status report content with raw 10-byte binary MsgID after `id:`.
 */
export function encodeSmgpStatusReportContent(params: {
  msgId: Buffer; // 10 bytes
  sub?: string;
  dlvrd?: string;
  submitDate: string;
  doneDate: string;
  stat: string;
  err: string;
  txt?: string;
}): Buffer {
  const prefix = Buffer.from('id:', 'ascii');
  const idBuf = Buffer.alloc(10, 0);
  params.msgId.copy(idBuf, 0, 0, 10);
  const rest = Buffer.from(
    ` sub:${(params.sub ?? '001').padEnd(3, ' ').slice(0, 3)}` +
      ` dlvrd:${(params.dlvrd ?? '001').padEnd(3, ' ').slice(0, 3)}` +
      ` submit date:${params.submitDate.padEnd(10, '0').slice(0, 10)}` +
      ` done date:${params.doneDate.padEnd(10, '0').slice(0, 10)}` +
      ` stat:${params.stat.padEnd(7, ' ').slice(0, 7)}` +
      ` err:${params.err.padEnd(3, '0').slice(0, 3)}` +
      ` text:${(params.txt ?? '').slice(0, 20)}`,
    'ascii'
  );
  return Buffer.concat([prefix, idBuf, rest]);
}

/**
 * Decode SMGP 3.0 status report supporting standard 10-byte binary MsgID and 20-char ASCII hex fallback.
 */
export function decodeSmgpStatusReportContent(content: Buffer): SmgpStatusReport | undefined {
  const idIdx = content.indexOf(Buffer.from('id:', 'ascii'));
  if (idIdx === -1) return undefined;
  const afterId = idIdx + 3;
  if (afterId + 10 > content.length) return undefined;

  let msgIdHex = '';
  let tailStart = afterId + 10;

  // Check if external gateway encoded MsgID as 20 ASCII hex characters instead of 10 raw bytes
  if (afterId + 20 <= content.length) {
    const maybeHex = content.subarray(afterId, afterId + 20).toString('ascii');
    const afterHex = content.subarray(afterId + 20, afterId + 25).toString('ascii');
    if (/^[0-9a-fA-F]{20}$/.test(maybeHex) && afterHex.includes('sub:')) {
      msgIdHex = maybeHex.toLowerCase();
      tailStart = afterId + 20;
    }
  }

  if (!msgIdHex) {
    msgIdHex = content.subarray(afterId, afterId + 10).toString('hex');
  }

  const tail = content.subarray(tailStart).toString('ascii');
  const extract = (label: string): string => {
    const m = tail.match(new RegExp(`${label}:([^\\s]+)`));
    return m ? m[1] : '';
  };
  const submitMatch = tail.match(/submit date:([^\s]+)/);
  const doneMatch = tail.match(/done date:([^\s]+)/);
  const textMatch = tail.match(/text:(.*)$/);

  return {
    msgIdHex,
    sub: extract('sub'),
    dlvrd: extract('dlvrd'),
    submitDate: submitMatch ? submitMatch[1] : '',
    doneDate: doneMatch ? doneMatch[1] : '',
    stat: extract('stat'),
    err: extract('err'),
    txt: textMatch ? textMatch[1].trim() : '',
  };
}

export function encodeSmgpDeliver(msg: SmgpDeliverMsg): Buffer {
  const msgLen = Math.min(255, msg.msgContent.length);
  const tlvBuf = encodeSmgpTlvs(msg.tlvs);
  const fixedBodyLen = 10 + 1 + 1 + 14 + 21 + 21 + 1 + msgLen + 8;
  const buf = Buffer.alloc(12 + fixedBodyLen + tlvBuf.length);
  writeSmgpHeader(buf, SMGP_CMD.DELIVER, msg.sequenceId);

  let off = 12;
  msg.msgId.copy(buf, off, 0, 10);
  off += 10;
  buf.writeUInt8(msg.isReport & 0xff, off++);
  buf.writeUInt8(msg.msgFormat & 0xff, off++);
  writeFixedString(buf, off, 14, msg.recvTime);
  off += 14;
  writeFixedString(buf, off, 21, msg.srcTermId);
  off += 21;
  writeFixedString(buf, off, 21, msg.destTermId);
  off += 21;
  buf.writeUInt8(msgLen & 0xff, off++);
  msg.msgContent.copy(buf, off, 0, msgLen);
  off += msgLen;
  writeFixedString(buf, off, 8, msg.reserve);
  off += 8;
  tlvBuf.copy(buf, off);
  return buf;
}

export function decodeSmgpDeliver(buf: Buffer): SmgpDeliverMsg {
  const sequenceId = buf.readUInt32BE(8);
  let off = 12;
  const msgId = Buffer.from(buf.subarray(off, off + 10));
  off += 10;
  const isReport = buf.readUInt8(off++);
  const msgFormat = buf.readUInt8(off++);
  const recvTime = readFixedString(buf, off, 14);
  off += 14;
  const srcTermId = readFixedString(buf, off, 21);
  off += 21;
  const destTermId = readFixedString(buf, off, 21);
  off += 21;
  const msgLen = buf.readUInt8(off++);
  const msgContent = Buffer.from(buf.subarray(off, off + msgLen));
  off += msgLen;
  const reserve = readFixedString(buf, off, 8);
  off += 8;
  const tlvs = decodeSmgpTlvs(buf, off);
  const report = isReport === 1 ? decodeSmgpStatusReportContent(msgContent) : undefined;

  return {
    sequenceId,
    msgId,
    isReport,
    msgFormat,
    recvTime,
    srcTermId,
    destTermId,
    msgContent,
    reserve,
    tlvs,
    report,
  };
}

export function encodeSmgpDeliverResp(msg: SmgpDeliverRespMsg): Buffer {
  const buf = Buffer.alloc(12 + 14);
  writeSmgpHeader(buf, SMGP_CMD.DELIVER_RESP, msg.sequenceId);
  msg.msgId.copy(buf, 12, 0, 10);
  buf.writeUInt32BE(msg.status >>> 0, 22);
  return buf;
}

export function decodeSmgpDeliverResp(buf: Buffer): SmgpDeliverRespMsg {
  return {
    sequenceId: buf.readUInt32BE(8),
    msgId: Buffer.from(buf.subarray(12, 22)),
    status: buf.readUInt32BE(22),
  };
}

export function encodeSmgpEmptyBody(requestId: number, sequenceId: number): Buffer {
  const buf = Buffer.alloc(12);
  writeSmgpHeader(buf, requestId, sequenceId);
  return buf;
}

let smgpMsgSeq = 0;
let cachedSmgpMinEpoch = -1;
let cachedSmgpMm = 0;
let cachedSmgpDd = 0;
let cachedSmgpHh = 0;
let cachedSmgpMi = 0;

/**
 * Generate 10-byte BCD/binary SMGP MsgID:
 * [3B GW_Code(BCD/bytes)] + [4B MMDDHHMM(BCD)] + [3B Seq]
 */
export function generateSmgpMsgId(gwCode = 1): Buffer {
  const minEpoch = Math.floor(Date.now() / 60000);
  if (minEpoch !== cachedSmgpMinEpoch) {
    const now = new Date(minEpoch * 60000);
    const toBcd = (n: number) => (((Math.floor(n / 10) % 10) << 4) | (n % 10)) & 0xff;
    cachedSmgpMinEpoch = minEpoch;
    cachedSmgpMm = toBcd(now.getMonth() + 1);
    cachedSmgpDd = toBcd(now.getDate());
    cachedSmgpHh = toBcd(now.getHours());
    cachedSmgpMi = toBcd(now.getMinutes());
  }
  smgpMsgSeq = (smgpMsgSeq + 1) & 0xffffff;
  const buf = Buffer.allocUnsafe(10);
  buf.writeUInt8((gwCode >> 16) & 0xff, 0);
  buf.writeUInt8((gwCode >> 8) & 0xff, 1);
  buf.writeUInt8(gwCode & 0xff, 2);
  buf.writeUInt8(cachedSmgpMm, 3);
  buf.writeUInt8(cachedSmgpDd, 4);
  buf.writeUInt8(cachedSmgpHh, 5);
  buf.writeUInt8(cachedSmgpMi, 6);
  buf.writeUInt8((smgpMsgSeq >> 16) & 0xff, 7);
  buf.writeUInt8((smgpMsgSeq >> 8) & 0xff, 8);
  buf.writeUInt8(smgpMsgSeq & 0xff, 9);
  return buf;
}

export function inspectSmgpPacket(buf: Buffer): InspectedPacketMeta {
  const header = decodeSmgpHeader(buf);
  const commandName = smgpCommandName(header.requestId);
  const fields: PacketField[] = [
    {
      name: 'PacketLength',
      offset: 0,
      length: 4,
      rawHex: buf.subarray(0, 4).toString('hex'),
      value: header.packetLength,
    },
    {
      name: 'RequestID',
      offset: 4,
      length: 4,
      rawHex: buf.subarray(4, 8).toString('hex'),
      value: `${commandName} (0x${header.requestId.toString(16).padStart(8, '0')})`,
    },
    {
      name: 'SequenceID',
      offset: 8,
      length: 4,
      rawHex: buf.subarray(8, 12).toString('hex'),
      value: header.sequenceId,
    },
  ];

  let summary = `${commandName} seq=${header.sequenceId}`;

  try {
    switch (header.requestId) {
      case SMGP_CMD.LOGIN: {
        const m = decodeSmgpLogin(buf);
        fields.push(
          { name: 'ClientID', offset: 12, length: 8, rawHex: buf.subarray(12, 20).toString('hex'), value: m.clientId },
          { name: 'AuthenticatorClient', offset: 20, length: 16, rawHex: m.authenticatorClient.toString('hex'), value: m.authenticatorClient.toString('hex') },
          { name: 'LoginMode', offset: 36, length: 1, rawHex: buf.subarray(36, 37).toString('hex'), value: m.loginMode },
          { name: 'TimeStamp', offset: 37, length: 4, rawHex: buf.subarray(37, 41).toString('hex'), value: m.timestamp },
          { name: 'ClientVersion', offset: 41, length: 1, rawHex: buf.subarray(41, 42).toString('hex'), value: `0x${m.clientVersion.toString(16)}` }
        );
        summary = `LOGIN client=${m.clientId} mode=${m.loginMode}`;
        break;
      }
      case SMGP_CMD.LOGIN_RESP: {
        const m = decodeSmgpLoginResp(buf);
        fields.push(
          { name: 'Status', offset: 12, length: 4, rawHex: buf.subarray(12, 16).toString('hex'), value: `${m.status} (${smgpStatusText(m.status)})` },
          { name: 'AuthenticatorServer', offset: 16, length: 16, rawHex: m.authenticatorServer.toString('hex'), value: m.authenticatorServer.toString('hex') },
          { name: 'ServerVersion', offset: 32, length: 1, rawHex: buf.subarray(32, 33).toString('hex'), value: `0x${m.serverVersion.toString(16)}` }
        );
        summary = `LOGIN_RESP status=${m.status}`;
        break;
      }
      case SMGP_CMD.SUBMIT: {
        const m = decodeSmgpSubmit(buf);
        const pkTotal = getSmgpTlvUInt8(m.tlvs, SMGP_TLV_TAG.PK_TOTAL) ?? 1;
        const pkNum = getSmgpTlvUInt8(m.tlvs, SMGP_TLV_TAG.PK_NUMBER) ?? 1;
        const udhi = getSmgpTlvUInt8(m.tlvs, SMGP_TLV_TAG.TP_UDHI) ?? 0;
        fields.push(
          { name: 'ServiceID', offset: 15, length: 10, rawHex: '', value: m.serviceId },
          { name: 'MsgFormat', offset: 39, length: 1, rawHex: m.msgFormat.toString(16).padStart(2, '0'), value: m.msgFormat },
          { name: 'SrcTermID', offset: 74, length: 21, rawHex: '', value: m.srcTermId },
          { name: 'DestTermID', offset: 117, length: 21 * m.destTermIds.length, rawHex: '', value: m.destTermIds.join(',') },
          { name: 'MsgLength', offset: 0, length: 1, rawHex: m.msgContent.length.toString(16).padStart(2, '0'), value: m.msgContent.length },
          { name: 'MsgContent', offset: 0, length: m.msgContent.length, rawHex: m.msgContent.toString('hex'), value: `${m.msgContent.length} bytes` }
        );
        if (m.tlvs.length > 0) {
          fields.push({
            name: `TLV Extensions (${m.tlvs.length})`,
            offset: 0,
            length: 0,
            rawHex: '',
            value: m.tlvs.map((t) => `${SMGP_TLV_NAMES[t.tag] ?? `0x${t.tag.toString(16)}`}=${t.value.length === 1 ? t.value[0] : t.value.toString('hex')}`).join(', '),
            children: m.tlvs.map((t) => ({
              name: `${SMGP_TLV_NAMES[t.tag] ?? 'TLV'} (0x${t.tag.toString(16).padStart(4, '0')})`,
              offset: 0,
              length: t.value.length,
              rawHex: t.value.toString('hex'),
              value: t.value.length === 1 ? t.value.readUInt8(0) : readFixedString(t.value, 0, t.value.length),
            })),
          });
        }
        summary = `SUBMIT to=${m.destTermIds[0] ?? ''} (${pkNum}/${pkTotal}, udhi=${udhi}, fmt=${m.msgFormat}, ${m.msgContent.length}B)`;
        break;
      }
      case SMGP_CMD.SUBMIT_RESP: {
        const m = decodeSmgpSubmitResp(buf);
        fields.push(
          { name: 'MsgID (10B)', offset: 12, length: 10, rawHex: m.msgId.toString('hex'), value: m.msgId.toString('hex') },
          { name: 'Status', offset: 22, length: 4, rawHex: buf.subarray(22, 26).toString('hex'), value: `${m.status} (${smgpStatusText(m.status)})` }
        );
        summary = `SUBMIT_RESP msgId=${m.msgId.toString('hex')} status=${m.status}`;
        break;
      }
      case SMGP_CMD.DELIVER: {
        const m = decodeSmgpDeliver(buf);
        fields.push(
          { name: 'MsgID (10B)', offset: 12, length: 10, rawHex: m.msgId.toString('hex'), value: m.msgId.toString('hex') },
          { name: 'IsReport', offset: 22, length: 1, rawHex: m.isReport.toString(16).padStart(2, '0'), value: m.isReport === 1 ? '1 (状态报告)' : '0 (上行短信)' },
          { name: 'SrcTermID', offset: 38, length: 21, rawHex: '', value: m.srcTermId },
          { name: 'DestTermID', offset: 59, length: 21, rawHex: '', value: m.destTermId }
        );
        if (m.report) {
          fields.push(
            { name: 'Report.MsgID', offset: 0, length: 10, rawHex: m.report.msgIdHex, value: m.report.msgIdHex },
            { name: 'Report.Stat', offset: 0, length: 7, rawHex: '', value: m.report.stat },
            { name: 'Report.Err', offset: 0, length: 3, rawHex: '', value: m.report.err }
          );
          summary = `DELIVER_REPORT msgId=${m.report.msgIdHex} stat=${m.report.stat}`;
        } else {
          summary = `DELIVER_MO from=${m.srcTermId} (${m.msgContent.length}B)`;
        }
        break;
      }
      case SMGP_CMD.DELIVER_RESP: {
        const m = decodeSmgpDeliverResp(buf);
        fields.push(
          { name: 'MsgID (10B)', offset: 12, length: 10, rawHex: m.msgId.toString('hex'), value: m.msgId.toString('hex') },
          { name: 'Status', offset: 22, length: 4, rawHex: buf.subarray(22, 26).toString('hex'), value: m.status }
        );
        summary = `DELIVER_RESP msgId=${m.msgId.toString('hex')} status=${m.status}`;
        break;
      }
    }
  } catch {
    // ignore
  }

  return {
    commandId: header.requestId,
    commandName,
    sequenceId: header.sequenceId,
    summary,
    fields,
  };
}
