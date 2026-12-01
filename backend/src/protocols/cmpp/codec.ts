import crypto from 'node:crypto';
import type { PacketField } from '@sms-lab/shared';
import {
  formatTimestampMMDDHHMMSS,
  readFixedString,
  writeFixedString,
} from '../codec-helper.js';
import type { InspectedPacketMeta } from '../common.js';
import {
  CMPP_CMD,
  cmppCommandName,
  cmppConnectStatusText,
  cmppSubmitResultText,
  type CmppVersion,
} from './constants.js';

export interface CmppHeader {
  totalLength: number;
  commandId: number;
  sequenceId: number;
}

export interface CmppConnectMsg {
  sequenceId: number;
  sourceAddr: string;
  authenticatorSource: Buffer;
  version: number;
  timestamp: number;
}

export interface CmppConnectRespMsg {
  sequenceId: number;
  status: number;
  authenticatorISMG: Buffer;
  version: number;
}

export interface CmppSubmitMsg {
  sequenceId: number;
  msgId: Buffer; // 8 bytes
  pkTotal: number;
  pkNumber: number;
  registeredDelivery: number;
  msgLevel: number;
  serviceId: string;
  feeUserType: number;
  feeTerminalId: string;
  feeTerminalType?: number;
  tpPid: number;
  tpUdhi: number;
  msgFmt: number;
  msgSrc: string;
  feeType: string;
  feeCode: string;
  validTime: string;
  atTime: string;
  srcId: string;
  destTerminalIds: string[];
  destTerminalType?: number;
  msgContent: Buffer;
  reserveOrLinkId: string;
}

export interface CmppSubmitRespMsg {
  sequenceId: number;
  msgId: Buffer; // 8 bytes
  result: number;
}

export interface CmppStatusReport {
  msgId: Buffer; // 8 bytes
  stat: string;
  submitTime: string;
  doneTime: string;
  destTerminalId: string;
  smscSequence: number;
}

export interface CmppDeliverMsg {
  sequenceId: number;
  msgId: Buffer; // 8 bytes
  destId: string;
  serviceId: string;
  tpPid: number;
  tpUdhi: number;
  msgFmt: number;
  srcTerminalId: string;
  srcTerminalType?: number;
  registeredDelivery: number;
  msgContent: Buffer;
  report?: CmppStatusReport;
  reserveOrLinkId: string;
}

export interface CmppDeliverRespMsg {
  sequenceId: number;
  msgId: Buffer; // 8 bytes
  result: number;
}

export function computeCmppAuthSource(
  sourceAddr: string,
  sharedSecret: string,
  timestampStr: string
): Buffer {
  const srcBuf = Buffer.from(sourceAddr, 'utf8');
  const zeros = Buffer.alloc(9, 0);
  const secretBuf = Buffer.from(sharedSecret, 'utf8');
  const tsBuf = Buffer.from(timestampStr.padStart(10, '0'), 'utf8');
  return crypto
    .createHash('md5')
    .update(Buffer.concat([srcBuf, zeros, secretBuf, tsBuf]))
    .digest();
}

export function computeCmppAuthIsmg(
  status: number,
  authSource: Buffer,
  sharedSecret: string,
  version: CmppVersion
): Buffer {
  const statusBuf = Buffer.alloc(version === 'cmpp3' ? 4 : 1);
  if (version === 'cmpp3') {
    statusBuf.writeUInt32BE(status >>> 0, 0);
  } else {
    statusBuf.writeUInt8(status & 0xff, 0);
  }
  return crypto
    .createHash('md5')
    .update(Buffer.concat([statusBuf, authSource, Buffer.from(sharedSecret, 'utf8')]))
    .digest();
}

export function writeCmppHeader(
  buf: Buffer,
  commandId: number,
  sequenceId: number
): void {
  buf.writeUInt32BE(buf.length, 0);
  buf.writeUInt32BE(commandId >>> 0, 4);
  buf.writeUInt32BE(sequenceId >>> 0, 8);
}

export function decodeCmppHeader(buf: Buffer): CmppHeader {
  return {
    totalLength: buf.readUInt32BE(0),
    commandId: buf.readUInt32BE(4),
    sequenceId: buf.readUInt32BE(8),
  };
}

export function encodeCmppConnect(params: {
  sequenceId: number;
  sourceAddr: string;
  sharedSecret: string;
  version: CmppVersion;
  timestampStr?: string;
  timestampNum?: number;
}): Buffer {
  const ts =
    params.timestampStr && params.timestampNum !== undefined
      ? { str: params.timestampStr, num: params.timestampNum }
      : formatTimestampMMDDHHMMSS();

  const auth = computeCmppAuthSource(params.sourceAddr, params.sharedSecret, ts.str);
  const buf = Buffer.alloc(12 + 27);
  writeCmppHeader(buf, CMPP_CMD.CONNECT, params.sequenceId);
  writeFixedString(buf, 12, 6, params.sourceAddr);
  auth.copy(buf, 18, 0, 16);
  buf.writeUInt8(params.version === 'cmpp3' ? 0x30 : 0x20, 34);
  buf.writeUInt32BE(ts.num >>> 0, 35);
  return buf;
}

export function decodeCmppConnect(buf: Buffer): CmppConnectMsg {
  if (buf.length < 39) {
    throw new Error(`Truncated CMPP_CONNECT frame: ${buf.length} < 39`);
  }
  return {
    sequenceId: buf.readUInt32BE(8),
    sourceAddr: readFixedString(buf, 12, 6),
    authenticatorSource: Buffer.from(buf.subarray(18, 34)),
    version: buf.readUInt8(34),
    timestamp: buf.readUInt32BE(35),
  };
}

export function encodeCmppConnectResp(
  params: CmppConnectRespMsg,
  version: CmppVersion
): Buffer {
  const statusLen = version === 'cmpp3' ? 4 : 1;
  const buf = Buffer.alloc(12 + statusLen + 17);
  writeCmppHeader(buf, CMPP_CMD.CONNECT_RESP, params.sequenceId);
  if (version === 'cmpp3') {
    buf.writeUInt32BE(params.status >>> 0, 12);
  } else {
    buf.writeUInt8(params.status & 0xff, 12);
  }
  params.authenticatorISMG.copy(buf, 12 + statusLen, 0, 16);
  buf.writeUInt8(params.version & 0xff, 12 + statusLen + 16);
  return buf;
}

export function decodeCmppConnectResp(
  buf: Buffer,
  version: CmppVersion
): CmppConnectRespMsg {
  const isV3 = version === 'cmpp3' || buf.length >= 33;
  const statusLen = isV3 ? 4 : 1;
  return {
    sequenceId: buf.readUInt32BE(8),
    status: isV3 ? buf.readUInt32BE(12) : buf.readUInt8(12),
    authenticatorISMG: Buffer.from(buf.subarray(12 + statusLen, 12 + statusLen + 16)),
    version: buf.readUInt8(12 + statusLen + 16),
  };
}

export function encodeCmppSubmit(
  msg: CmppSubmitMsg,
  version: CmppVersion
): Buffer {
  const destCount = Math.min(100, Math.max(1, msg.destTerminalIds.length));
  const msgLen = Math.min(255, msg.msgContent.length);
  const bodyLen =
    version === 'cmpp3'
      ? 129 + 32 * destCount + 1 + 1 + msgLen + 20
      : 117 + 21 * destCount + 1 + msgLen + 8;

  const buf = Buffer.alloc(12 + bodyLen);
  writeCmppHeader(buf, CMPP_CMD.SUBMIT, msg.sequenceId);

  let off = 12;
  msg.msgId.copy(buf, off, 0, 8);
  off += 8;
  buf.writeUInt8(msg.pkTotal & 0xff, off++);
  buf.writeUInt8(msg.pkNumber & 0xff, off++);
  buf.writeUInt8(msg.registeredDelivery & 0xff, off++);
  buf.writeUInt8(msg.msgLevel & 0xff, off++);
  writeFixedString(buf, off, 10, msg.serviceId);
  off += 10;
  buf.writeUInt8(msg.feeUserType & 0xff, off++);

  if (version === 'cmpp3') {
    writeFixedString(buf, off, 32, msg.feeTerminalId);
    off += 32;
    buf.writeUInt8((msg.feeTerminalType ?? 0) & 0xff, off++);
  } else {
    writeFixedString(buf, off, 21, msg.feeTerminalId);
    off += 21;
  }

  buf.writeUInt8(msg.tpPid & 0xff, off++);
  buf.writeUInt8(msg.tpUdhi & 0xff, off++);
  buf.writeUInt8(msg.msgFmt & 0xff, off++);
  writeFixedString(buf, off, 6, msg.msgSrc);
  off += 6;
  writeFixedString(buf, off, 2, msg.feeType);
  off += 2;
  writeFixedString(buf, off, 6, msg.feeCode);
  off += 6;
  writeFixedString(buf, off, 17, msg.validTime);
  off += 17;
  writeFixedString(buf, off, 17, msg.atTime);
  off += 17;
  writeFixedString(buf, off, 21, msg.srcId);
  off += 21;
  buf.writeUInt8(destCount & 0xff, off++);

  const destWidth = version === 'cmpp3' ? 32 : 21;
  for (let i = 0; i < destCount; i++) {
    writeFixedString(buf, off, destWidth, msg.destTerminalIds[i] ?? '');
    off += destWidth;
  }
  if (version === 'cmpp3') {
    buf.writeUInt8((msg.destTerminalType ?? 0) & 0xff, off++);
  }

  buf.writeUInt8(msgLen & 0xff, off++);
  msg.msgContent.copy(buf, off, 0, msgLen);
  off += msgLen;

  if (version === 'cmpp3') {
    writeFixedString(buf, off, 20, msg.reserveOrLinkId);
  } else {
    writeFixedString(buf, off, 8, msg.reserveOrLinkId);
  }

  return buf;
}

export function decodeCmppSubmit(
  buf: Buffer,
  version: CmppVersion
): CmppSubmitMsg {
  const sequenceId = buf.readUInt32BE(8);
  let off = 12;
  const msgId = Buffer.from(buf.subarray(off, off + 8));
  off += 8;
  const pkTotal = buf.readUInt8(off++);
  const pkNumber = buf.readUInt8(off++);
  const registeredDelivery = buf.readUInt8(off++);
  const msgLevel = buf.readUInt8(off++);
  const serviceId = readFixedString(buf, off, 10);
  off += 10;
  const feeUserType = buf.readUInt8(off++);

  let feeTerminalId = '';
  let feeTerminalType: number | undefined;
  if (version === 'cmpp3') {
    feeTerminalId = readFixedString(buf, off, 32);
    off += 32;
    feeTerminalType = buf.readUInt8(off++);
  } else {
    feeTerminalId = readFixedString(buf, off, 21);
    off += 21;
  }

  const tpPid = buf.readUInt8(off++);
  const tpUdhi = buf.readUInt8(off++);
  const msgFmt = buf.readUInt8(off++);
  const msgSrc = readFixedString(buf, off, 6);
  off += 6;
  const feeType = readFixedString(buf, off, 2);
  off += 2;
  const feeCode = readFixedString(buf, off, 6);
  off += 6;
  const validTime = readFixedString(buf, off, 17);
  off += 17;
  const atTime = readFixedString(buf, off, 17);
  off += 17;
  const srcId = readFixedString(buf, off, 21);
  off += 21;
  const destCount = buf.readUInt8(off++);

  const destWidth = version === 'cmpp3' ? 32 : 21;
  const tailAfterDests = (version === 'cmpp3' ? 1 + 1 + 20 : 1 + 8);
  if (off + destCount * destWidth + tailAfterDests > buf.length) {
    throw new Error(`Truncated CMPP_SUBMIT destinations: buf=${buf.length}, destCount=${destCount}`);
  }
  const destTerminalIds: string[] = [];
  for (let i = 0; i < destCount; i++) {
    destTerminalIds.push(readFixedString(buf, off, destWidth));
    off += destWidth;
  }
  let destTerminalType: number | undefined;
  if (version === 'cmpp3') {
    destTerminalType = buf.readUInt8(off++);
  }

  const msgLen = buf.readUInt8(off++);
  const reserveLen = version === 'cmpp3' ? 20 : 8;
  if (off + msgLen + reserveLen > buf.length) {
    throw new Error(`Truncated CMPP_SUBMIT body: buf=${buf.length}, need=${off + msgLen + reserveLen}`);
  }
  const msgContent = Buffer.from(buf.subarray(off, off + msgLen));
  off += msgLen;

  const reserveOrLinkId =
    version === 'cmpp3'
      ? readFixedString(buf, off, 20)
      : readFixedString(buf, off, 8);

  return {
    sequenceId,
    msgId,
    pkTotal,
    pkNumber,
    registeredDelivery,
    msgLevel,
    serviceId,
    feeUserType,
    feeTerminalId,
    feeTerminalType,
    tpPid,
    tpUdhi,
    msgFmt,
    msgSrc,
    feeType,
    feeCode,
    validTime,
    atTime,
    srcId,
    destTerminalIds,
    destTerminalType,
    msgContent,
    reserveOrLinkId,
  };
}

export interface CmppSubmitFast {
  sequenceId: number;
  registeredDelivery: number;
  serviceId: string;
  srcId: string;
  destTerminalIds: string[];
  tpUdhi: number;
  msgFmt: number;
  contentOffset: number;
  contentLength: number;
}

/**
 * Zero-copy fast decoder for high-throughput stub hot path.
 * Skips Msg_Id, fee/validity strings, reserve and msgContent allocation.
 */
export function decodeCmppSubmitFast(
  buf: Buffer,
  version: CmppVersion
): CmppSubmitFast {
  const minPrefix = version === 'cmpp3' ? 141 : 129;
  if (buf.length < minPrefix) {
    throw new Error(`Truncated CMPP_SUBMIT frame: ${buf.length} < ${minPrefix}`);
  }
  const sequenceId = buf.readUInt32BE(8);
  const registeredDelivery = buf.readUInt8(22);
  const serviceId = readFixedString(buf, 24, 10);
  // Skip feeUserType (1) + feeTerminalId (32+1 or 21)
  let off = version === 'cmpp3' ? 68 : 56;
  off++; // tpPid
  const tpUdhi = buf.readUInt8(off++);
  const msgFmt = buf.readUInt8(off++);
  // Skip msgSrc(6) + feeType(2) + feeCode(6) + validTime(17) + atTime(17)
  off += 48;
  const srcId = readFixedString(buf, off, 21);
  off += 21;
  const destCount = buf.readUInt8(off++);
  const destWidth = version === 'cmpp3' ? 32 : 21;
  const reserveLen = version === 'cmpp3' ? 20 : 8;
  const tailMeta = version === 'cmpp3' ? 2 + reserveLen : 1 + reserveLen;
  if (off + destCount * destWidth + tailMeta > buf.length) {
    throw new Error(`Truncated CMPP_SUBMIT destinations: buf=${buf.length}, destCount=${destCount}`);
  }
  const destTerminalIds: string[] = [];
  for (let i = 0; i < destCount; i++) {
    destTerminalIds.push(readFixedString(buf, off, destWidth));
    off += destWidth;
  }
  if (version === 'cmpp3') {
    off++; // destTerminalType
  }
  const contentLength = buf.readUInt8(off++);
  if (off + contentLength + reserveLen > buf.length) {
    throw new Error(`Truncated CMPP_SUBMIT body: buf=${buf.length}, need=${off + contentLength + reserveLen}`);
  }
  return {
    sequenceId,
    registeredDelivery,
    serviceId,
    srcId,
    destTerminalIds,
    tpUdhi,
    msgFmt,
    contentOffset: off,
    contentLength,
  };
}

export function encodeCmppSubmitResp(
  msg: CmppSubmitRespMsg,
  version: CmppVersion
): Buffer {
  const resultLen = version === 'cmpp3' ? 4 : 1;
  const buf = Buffer.alloc(12 + 8 + resultLen);
  writeCmppHeader(buf, CMPP_CMD.SUBMIT_RESP, msg.sequenceId);
  msg.msgId.copy(buf, 12, 0, 8);
  if (version === 'cmpp3') {
    buf.writeUInt32BE(msg.result >>> 0, 20);
  } else {
    buf.writeUInt8(msg.result & 0xff, 20);
  }
  return buf;
}

export function decodeCmppSubmitResp(
  buf: Buffer,
  version: CmppVersion
): CmppSubmitRespMsg {
  const isV3 = version === 'cmpp3' || buf.length >= 24;
  return {
    sequenceId: buf.readUInt32BE(8),
    msgId: Buffer.from(buf.subarray(12, 20)),
    result: isV3 ? buf.readUInt32BE(20) : buf.readUInt8(20),
  };
}

export function encodeCmppStatusReport(
  report: CmppStatusReport,
  version: CmppVersion
): Buffer {
  const destWidth = version === 'cmpp3' ? 32 : 21;
  const buf = Buffer.alloc(8 + 7 + 10 + 10 + destWidth + 4);
  let off = 0;
  report.msgId.copy(buf, off, 0, 8);
  off += 8;
  writeFixedString(buf, off, 7, report.stat);
  off += 7;
  writeFixedString(buf, off, 10, report.submitTime);
  off += 10;
  writeFixedString(buf, off, 10, report.doneTime);
  off += 10;
  writeFixedString(buf, off, destWidth, report.destTerminalId);
  off += destWidth;
  buf.writeUInt32BE(report.smscSequence >>> 0, off);
  return buf;
}

export function decodeCmppStatusReport(
  buf: Buffer,
  version: CmppVersion
): CmppStatusReport | undefined {
  const destWidth = version === 'cmpp3' ? 32 : 21;
  const expectedLen = 8 + 7 + 10 + 10 + destWidth + 4;
  if (buf.length < expectedLen) return undefined;
  let off = 0;
  const msgId = Buffer.from(buf.subarray(off, off + 8));
  off += 8;
  const stat = readFixedString(buf, off, 7);
  off += 7;
  const submitTime = readFixedString(buf, off, 10);
  off += 10;
  const doneTime = readFixedString(buf, off, 10);
  off += 10;
  const destTerminalId = readFixedString(buf, off, destWidth);
  off += destWidth;
  const smscSequence = buf.readUInt32BE(off);
  return { msgId, stat, submitTime, doneTime, destTerminalId, smscSequence };
}

export function encodeCmppDeliver(
  msg: CmppDeliverMsg,
  version: CmppVersion
): Buffer {
  const content = msg.report
    ? encodeCmppStatusReport(msg.report, version)
    : msg.msgContent;
  const msgLen = Math.min(255, content.length);
  const srcWidth = version === 'cmpp3' ? 32 : 21;
  const extraTypeLen = version === 'cmpp3' ? 1 : 0;
  const tailLen = version === 'cmpp3' ? 20 : 8;
  const bodyLen = 8 + 21 + 10 + 3 + srcWidth + extraTypeLen + 2 + msgLen + tailLen;
  const buf = Buffer.alloc(12 + bodyLen);
  writeCmppHeader(buf, CMPP_CMD.DELIVER, msg.sequenceId);

  let off = 12;
  msg.msgId.copy(buf, off, 0, 8);
  off += 8;
  writeFixedString(buf, off, 21, msg.destId);
  off += 21;
  writeFixedString(buf, off, 10, msg.serviceId);
  off += 10;
  buf.writeUInt8(msg.tpPid & 0xff, off++);
  buf.writeUInt8(msg.tpUdhi & 0xff, off++);
  buf.writeUInt8(msg.msgFmt & 0xff, off++);
  writeFixedString(buf, off, srcWidth, msg.srcTerminalId);
  off += srcWidth;
  if (version === 'cmpp3') {
    buf.writeUInt8((msg.srcTerminalType ?? 0) & 0xff, off++);
  }
  buf.writeUInt8(msg.registeredDelivery & 0xff, off++);
  buf.writeUInt8(msgLen & 0xff, off++);
  content.copy(buf, off, 0, msgLen);
  off += msgLen;
  writeFixedString(buf, off, tailLen, msg.reserveOrLinkId);
  return buf;
}

export function decodeCmppDeliver(
  buf: Buffer,
  version: CmppVersion
): CmppDeliverMsg {
  const sequenceId = buf.readUInt32BE(8);
  let off = 12;
  const msgId = Buffer.from(buf.subarray(off, off + 8));
  off += 8;
  const destId = readFixedString(buf, off, 21);
  off += 21;
  const serviceId = readFixedString(buf, off, 10);
  off += 10;
  const tpPid = buf.readUInt8(off++);
  const tpUdhi = buf.readUInt8(off++);
  const msgFmt = buf.readUInt8(off++);
  const srcWidth = version === 'cmpp3' ? 32 : 21;
  const srcTerminalId = readFixedString(buf, off, srcWidth);
  off += srcWidth;
  let srcTerminalType: number | undefined;
  if (version === 'cmpp3') {
    srcTerminalType = buf.readUInt8(off++);
  }
  const registeredDelivery = buf.readUInt8(off++);
  const msgLen = buf.readUInt8(off++);
  const msgContent = Buffer.from(buf.subarray(off, off + msgLen));
  off += msgLen;
  const tailLen = version === 'cmpp3' ? 20 : 8;
  const reserveOrLinkId = readFixedString(buf, off, tailLen);

  const report =
    registeredDelivery === 1 ? decodeCmppStatusReport(msgContent, version) : undefined;

  return {
    sequenceId,
    msgId,
    destId,
    serviceId,
    tpPid,
    tpUdhi,
    msgFmt,
    srcTerminalId,
    srcTerminalType,
    registeredDelivery,
    msgContent,
    report,
    reserveOrLinkId,
  };
}

export function encodeCmppDeliverResp(
  msg: CmppDeliverRespMsg,
  version: CmppVersion
): Buffer {
  const resultLen = version === 'cmpp3' ? 4 : 1;
  const buf = Buffer.alloc(12 + 8 + resultLen);
  writeCmppHeader(buf, CMPP_CMD.DELIVER_RESP, msg.sequenceId);
  msg.msgId.copy(buf, 12, 0, 8);
  if (version === 'cmpp3') {
    buf.writeUInt32BE(msg.result >>> 0, 20);
  } else {
    buf.writeUInt8(msg.result & 0xff, 20);
  }
  return buf;
}

export function decodeCmppDeliverResp(
  buf: Buffer,
  version: CmppVersion
): CmppDeliverRespMsg {
  const isV3 = version === 'cmpp3' || buf.length >= 24;
  return {
    sequenceId: buf.readUInt32BE(8),
    msgId: Buffer.from(buf.subarray(12, 20)),
    result: isV3 ? buf.readUInt32BE(20) : buf.readUInt8(20),
  };
}

export function encodeCmppEmptyBody(commandId: number, sequenceId: number): Buffer {
  const buf = Buffer.alloc(12);
  writeCmppHeader(buf, commandId, sequenceId);
  return buf;
}

export function encodeCmppActiveTestResp(sequenceId: number, reserved = 0): Buffer {
  const buf = Buffer.alloc(13);
  writeCmppHeader(buf, CMPP_CMD.ACTIVE_TEST_RESP, sequenceId);
  buf.writeUInt8(reserved & 0xff, 12);
  return buf;
}

let msgIdSeqCounter = 0;
let cachedCmppSecEpoch = -1;
let cachedCmppDatePrefix = 0n;

export function generateCmppMsgId(ismgCode = 1): Buffer {
  const secEpoch = Math.floor(Date.now() / 1000);
  if (secEpoch !== cachedCmppSecEpoch) {
    const now = new Date(secEpoch * 1000);
    cachedCmppSecEpoch = secEpoch;
    cachedCmppDatePrefix =
      (BigInt((now.getMonth() + 1) & 0xf) << 60n) |
      (BigInt(now.getDate() & 0x1f) << 55n) |
      (BigInt(now.getHours() & 0x1f) << 50n) |
      (BigInt(now.getMinutes() & 0x3f) << 44n) |
      (BigInt(now.getSeconds() & 0x3f) << 38n);
  }
  msgIdSeqCounter = (msgIdSeqCounter + 1) & 0xffff;

  // Standard 64-bit CMPP Msg_Id packing:
  // bits 63..60: Month (4), 59..55: Day (5), 54..50: Hour (5), 49..44: Min (6), 43..38: Sec (6),
  // bits 37..16: ISMG_Code (22), bits 15..0: Seq (16)
  const val =
    cachedCmppDatePrefix |
    (BigInt(ismgCode & 0x3fffff) << 16n) |
    BigInt(msgIdSeqCounter);

  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(val, 0);
  return buf;
}

export function inspectCmppPacket(
  buf: Buffer,
  version: CmppVersion
): InspectedPacketMeta {
  const header = decodeCmppHeader(buf);
  const commandName = cmppCommandName(header.commandId);
  const fields: PacketField[] = [
    {
      name: 'Total_Length',
      offset: 0,
      length: 4,
      rawHex: buf.subarray(0, 4).toString('hex'),
      value: header.totalLength,
      description: '消息总长度(含头)',
    },
    {
      name: 'Command_Id',
      offset: 4,
      length: 4,
      rawHex: buf.subarray(4, 8).toString('hex'),
      value: `${commandName} (0x${header.commandId.toString(16).padStart(8, '0')})`,
    },
    {
      name: 'Sequence_Id',
      offset: 8,
      length: 4,
      rawHex: buf.subarray(8, 12).toString('hex'),
      value: header.sequenceId,
    },
  ];

  let summary = `${commandName} seq=${header.sequenceId}`;

  try {
    switch (header.commandId) {
      case CMPP_CMD.CONNECT: {
        const m = decodeCmppConnect(buf);
        fields.push(
          { name: 'Source_Addr', offset: 12, length: 6, rawHex: buf.subarray(12, 18).toString('hex'), value: m.sourceAddr },
          { name: 'AuthenticatorSource', offset: 18, length: 16, rawHex: m.authenticatorSource.toString('hex'), value: m.authenticatorSource.toString('hex') },
          { name: 'Version', offset: 34, length: 1, rawHex: buf.subarray(34, 35).toString('hex'), value: `0x${m.version.toString(16)}` },
          { name: 'Timestamp', offset: 35, length: 4, rawHex: buf.subarray(35, 39).toString('hex'), value: m.timestamp }
        );
        summary = `CONNECT account=${m.sourceAddr} ver=0x${m.version.toString(16)}`;
        break;
      }
      case CMPP_CMD.CONNECT_RESP: {
        const m = decodeCmppConnectResp(buf, version);
        const sLen = version === 'cmpp3' ? 4 : 1;
        fields.push(
          { name: 'Status', offset: 12, length: sLen, rawHex: buf.subarray(12, 12 + sLen).toString('hex'), value: `${m.status} (${cmppConnectStatusText(m.status)})` },
          { name: 'AuthenticatorISMG', offset: 12 + sLen, length: 16, rawHex: m.authenticatorISMG.toString('hex'), value: m.authenticatorISMG.toString('hex') },
          { name: 'Version', offset: 12 + sLen + 16, length: 1, rawHex: buf.subarray(12 + sLen + 16, 12 + sLen + 17).toString('hex'), value: `0x${m.version.toString(16)}` }
        );
        summary = `CONNECT_RESP status=${m.status}`;
        break;
      }
      case CMPP_CMD.SUBMIT: {
        const m = decodeCmppSubmit(buf, version);
        fields.push(
          { name: 'Pk_total / Pk_number', offset: 20, length: 2, rawHex: buf.subarray(20, 22).toString('hex'), value: `${m.pkNumber}/${m.pkTotal}` },
          { name: 'Service_Id', offset: 24, length: 10, rawHex: buf.subarray(24, 34).toString('hex'), value: m.serviceId },
          { name: 'TP_udhi / Msg_Fmt', offset: version === 'cmpp3' ? 69 : 56, length: 2, rawHex: '', value: `udhi=${m.tpUdhi}, fmt=${m.msgFmt}` },
          { name: 'Src_Id', offset: 0, length: 21, rawHex: '', value: m.srcId },
          { name: 'Dest_terminal_Id', offset: 0, length: version === 'cmpp3' ? 32 : 21, rawHex: '', value: m.destTerminalIds.join(',') },
          { name: 'Msg_Length', offset: 0, length: 1, rawHex: m.msgContent.length.toString(16).padStart(2, '0'), value: m.msgContent.length },
          { name: 'Msg_Content', offset: 0, length: m.msgContent.length, rawHex: m.msgContent.toString('hex'), value: `${m.msgContent.length} bytes` }
        );
        summary = `SUBMIT to=${m.destTerminalIds[0] ?? ''} (${m.pkNumber}/${m.pkTotal}, fmt=${m.msgFmt}, ${m.msgContent.length}B)`;
        break;
      }
      case CMPP_CMD.SUBMIT_RESP: {
        const m = decodeCmppSubmitResp(buf, version);
        const rLen = version === 'cmpp3' ? 4 : 1;
        fields.push(
          { name: 'Msg_Id', offset: 12, length: 8, rawHex: m.msgId.toString('hex'), value: m.msgId.toString('hex') },
          { name: 'Result', offset: 20, length: rLen, rawHex: buf.subarray(20, 20 + rLen).toString('hex'), value: `${m.result} (${cmppSubmitResultText(m.result)})` }
        );
        summary = `SUBMIT_RESP msgId=${m.msgId.toString('hex')} result=${m.result}`;
        break;
      }
      case CMPP_CMD.DELIVER: {
        const m = decodeCmppDeliver(buf, version);
        fields.push(
          { name: 'Msg_Id', offset: 12, length: 8, rawHex: m.msgId.toString('hex'), value: m.msgId.toString('hex') },
          { name: 'Dest_Id', offset: 20, length: 21, rawHex: '', value: m.destId },
          { name: 'Src_terminal_Id', offset: 0, length: version === 'cmpp3' ? 32 : 21, rawHex: '', value: m.srcTerminalId },
          { name: 'Registered_Delivery', offset: 0, length: 1, rawHex: m.registeredDelivery.toString(16).padStart(2, '0'), value: m.registeredDelivery === 1 ? '1 (状态报告)' : '0 (上行短信)' }
        );
        if (m.report) {
          fields.push(
            { name: 'Report.Msg_Id', offset: 0, length: 8, rawHex: m.report.msgId.toString('hex'), value: m.report.msgId.toString('hex') },
            { name: 'Report.Stat', offset: 0, length: 7, rawHex: '', value: m.report.stat },
            { name: 'Report.Dest_terminal_Id', offset: 0, length: version === 'cmpp3' ? 32 : 21, rawHex: '', value: m.report.destTerminalId }
          );
          summary = `DELIVER_REPORT msgId=${m.report.msgId.toString('hex')} stat=${m.report.stat}`;
        } else {
          summary = `DELIVER_MO from=${m.srcTerminalId} (${m.msgContent.length}B)`;
        }
        break;
      }
      case CMPP_CMD.DELIVER_RESP: {
        const m = decodeCmppDeliverResp(buf, version);
        fields.push(
          { name: 'Msg_Id', offset: 12, length: 8, rawHex: m.msgId.toString('hex'), value: m.msgId.toString('hex') },
          { name: 'Result', offset: 20, length: version === 'cmpp3' ? 4 : 1, rawHex: '', value: m.result }
        );
        summary = `DELIVER_RESP msgId=${m.msgId.toString('hex')} result=${m.result}`;
        break;
      }
    }
  } catch {
    // Fallback to header-only fields if malformed
  }

  return {
    commandId: header.commandId,
    commandName,
    sequenceId: header.sequenceId,
    summary,
    fields,
  };
}
