import type { PacketField } from '@sms-lab/shared';
import { readFixedString, writeFixedString } from '../codec-helper.js';
import type { InspectedPacketMeta } from '../common.js';
import { SGIP_CMD, sgipCommandName, sgipResultText } from './constants.js';

export interface SgipSeqNum {
  nodeId: number;
  timestamp: number;
  seqId: number;
}

export interface SgipHeader {
  messageLength: number;
  commandId: number;
  seq: SgipSeqNum;
}

export interface SgipBindMsg {
  seq: SgipSeqNum;
  loginType: number; // 1 = SP->SMG, 2 = SMG->SP
  loginName: string;
  loginPassword: string;
  reserve: string;
}

export interface SgipResultRespMsg {
  seq: SgipSeqNum;
  result: number;
  reserve: string;
}

export interface SgipSubmitMsg {
  seq: SgipSeqNum;
  spNumber: string;
  chargeNumber: string;
  userNumbers: string[];
  corpId: string;
  serviceType: string;
  feeType: number;
  feeValue: string;
  givenValue: string;
  agentFlag: number;
  morelatetoMTFlag: number;
  priority: number;
  expireTime: string;
  scheduleTime: string;
  reportFlag: number;
  tpPid: number;
  tpUdhi: number;
  messageCoding: number;
  messageType: number;
  messageContent: Buffer;
  reserve: string;
}

export interface SgipReportMsg {
  seq: SgipSeqNum;
  submitSeq: SgipSeqNum;
  reportType: number;
  userNumber: string;
  state: number; // 0=成功, 1=等待, 2=失败
  errorCode: number;
  reserve: string;
}

export interface SgipDeliverMsg {
  seq: SgipSeqNum;
  userNumber: string;
  spNumber: string;
  tpPid: number;
  tpUdhi: number;
  messageCoding: number;
  messageContent: Buffer;
  reserve: string;
}

export function sgipSeqToKey(seq: SgipSeqNum): string {
  return `${seq.nodeId >>> 0}:${seq.timestamp >>> 0}:${seq.seqId >>> 0}`;
}

export function writeSgipHeader(
  buf: Buffer,
  commandId: number,
  seq: SgipSeqNum
): void {
  buf.writeUInt32BE(buf.length, 0);
  buf.writeUInt32BE(commandId >>> 0, 4);
  buf.writeUInt32BE(seq.nodeId >>> 0, 8);
  buf.writeUInt32BE(seq.timestamp >>> 0, 12);
  buf.writeUInt32BE(seq.seqId >>> 0, 16);
}

export function decodeSgipHeader(buf: Buffer): SgipHeader {
  return {
    messageLength: buf.readUInt32BE(0),
    commandId: buf.readUInt32BE(4),
    seq: {
      nodeId: buf.readUInt32BE(8),
      timestamp: buf.readUInt32BE(12),
      seqId: buf.readUInt32BE(16),
    },
  };
}

export function encodeSgipBind(msg: SgipBindMsg): Buffer {
  const buf = Buffer.alloc(20 + 41);
  writeSgipHeader(buf, SGIP_CMD.BIND, msg.seq);
  buf.writeUInt8(msg.loginType & 0xff, 20);
  writeFixedString(buf, 21, 16, msg.loginName);
  writeFixedString(buf, 37, 16, msg.loginPassword);
  writeFixedString(buf, 53, 8, msg.reserve);
  return buf;
}

export function decodeSgipBind(buf: Buffer): SgipBindMsg {
  if (buf.length < 61) {
    throw new Error(`Truncated SGIP_BIND frame: ${buf.length} < 61`);
  }
  const header = decodeSgipHeader(buf);
  return {
    seq: header.seq,
    loginType: buf.readUInt8(20),
    loginName: readFixedString(buf, 21, 16),
    loginPassword: readFixedString(buf, 37, 16),
    reserve: readFixedString(buf, 53, 8),
  };
}

export function encodeSgipResultResp(
  commandId: number,
  msg: SgipResultRespMsg
): Buffer {
  const buf = Buffer.alloc(20 + 9);
  writeSgipHeader(buf, commandId, msg.seq);
  buf.writeUInt8(msg.result & 0xff, 20);
  writeFixedString(buf, 21, 8, msg.reserve);
  return buf;
}

export function decodeSgipResultResp(buf: Buffer): SgipResultRespMsg {
  const header = decodeSgipHeader(buf);
  return {
    seq: header.seq,
    result: buf.readUInt8(20),
    reserve: readFixedString(buf, 21, 8),
  };
}

export function encodeSgipHeaderOnly(commandId: number, seq: SgipSeqNum): Buffer {
  const buf = Buffer.alloc(20);
  writeSgipHeader(buf, commandId, seq);
  return buf;
}

export function encodeSgipSubmit(msg: SgipSubmitMsg): Buffer {
  const userCount = Math.min(100, Math.max(1, msg.userNumbers.length));
  const contentLen = msg.messageContent.length;
  const bodyLen = 21 + 21 + 1 + 21 * userCount + 5 + 10 + 1 + 6 + 6 + 3 + 16 + 16 + 5 + 4 + contentLen + 8;
  const buf = Buffer.alloc(20 + bodyLen);
  writeSgipHeader(buf, SGIP_CMD.SUBMIT, msg.seq);

  let off = 20;
  writeFixedString(buf, off, 21, msg.spNumber);
  off += 21;
  writeFixedString(buf, off, 21, msg.chargeNumber);
  off += 21;
  buf.writeUInt8(userCount & 0xff, off++);
  for (let i = 0; i < userCount; i++) {
    writeFixedString(buf, off, 21, msg.userNumbers[i] ?? '');
    off += 21;
  }
  writeFixedString(buf, off, 5, msg.corpId);
  off += 5;
  writeFixedString(buf, off, 10, msg.serviceType);
  off += 10;
  buf.writeUInt8(msg.feeType & 0xff, off++);
  writeFixedString(buf, off, 6, msg.feeValue);
  off += 6;
  writeFixedString(buf, off, 6, msg.givenValue);
  off += 6;
  buf.writeUInt8(msg.agentFlag & 0xff, off++);
  buf.writeUInt8(msg.morelatetoMTFlag & 0xff, off++);
  buf.writeUInt8(msg.priority & 0xff, off++);
  writeFixedString(buf, off, 16, msg.expireTime);
  off += 16;
  writeFixedString(buf, off, 16, msg.scheduleTime);
  off += 16;
  buf.writeUInt8(msg.reportFlag & 0xff, off++);
  buf.writeUInt8(msg.tpPid & 0xff, off++);
  buf.writeUInt8(msg.tpUdhi & 0xff, off++);
  buf.writeUInt8(msg.messageCoding & 0xff, off++);
  buf.writeUInt8(msg.messageType & 0xff, off++);
  buf.writeUInt32BE(contentLen >>> 0, off);
  off += 4;
  msg.messageContent.copy(buf, off, 0, contentLen);
  off += contentLen;
  writeFixedString(buf, off, 8, msg.reserve);
  return buf;
}

export function decodeSgipSubmit(buf: Buffer): SgipSubmitMsg {
  if (buf.length < 143) {
    throw new Error(`Truncated SGIP_SUBMIT frame: ${buf.length} < 143`);
  }
  const header = decodeSgipHeader(buf);
  let off = 20;
  const spNumber = readFixedString(buf, off, 21);
  off += 21;
  const chargeNumber = readFixedString(buf, off, 21);
  off += 21;
  const userCount = buf.readUInt8(off++);
  if (off + userCount * 21 + 80 > buf.length) {
    throw new Error(`Truncated SGIP_SUBMIT userNumbers: buf=${buf.length}, userCount=${userCount}`);
  }
  const userNumbers: string[] = [];
  for (let i = 0; i < userCount; i++) {
    userNumbers.push(readFixedString(buf, off, 21));
    off += 21;
  }
  const corpId = readFixedString(buf, off, 5);
  off += 5;
  const serviceType = readFixedString(buf, off, 10);
  off += 10;
  const feeType = buf.readUInt8(off++);
  const feeValue = readFixedString(buf, off, 6);
  off += 6;
  const givenValue = readFixedString(buf, off, 6);
  off += 6;
  const agentFlag = buf.readUInt8(off++);
  const morelatetoMTFlag = buf.readUInt8(off++);
  const priority = buf.readUInt8(off++);
  const expireTime = readFixedString(buf, off, 16);
  off += 16;
  const scheduleTime = readFixedString(buf, off, 16);
  off += 16;
  const reportFlag = buf.readUInt8(off++);
  const tpPid = buf.readUInt8(off++);
  const tpUdhi = buf.readUInt8(off++);
  const messageCoding = buf.readUInt8(off++);
  const messageType = buf.readUInt8(off++);
  const msgLen = buf.readUInt32BE(off);
  off += 4;
  if (off + msgLen + 8 > buf.length) {
    throw new Error(`Truncated SGIP_SUBMIT body: buf=${buf.length}, need=${off + msgLen + 8}`);
  }
  const messageContent = Buffer.from(buf.subarray(off, off + msgLen));
  off += msgLen;
  const reserve = readFixedString(buf, off, 8);

  return {
    seq: header.seq,
    spNumber,
    chargeNumber,
    userNumbers,
    corpId,
    serviceType,
    feeType,
    feeValue,
    givenValue,
    agentFlag,
    morelatetoMTFlag,
    priority,
    expireTime,
    scheduleTime,
    reportFlag,
    tpPid,
    tpUdhi,
    messageCoding,
    messageType,
    messageContent,
    reserve,
  };
}

export interface SgipSubmitFast {
  seq: SgipSeqNum;
  spNumber: string;
  userNumbers: string[];
  reportFlag: number;
  tpUdhi: number;
  messageCoding: number;
  contentOffset: number;
  contentLength: number;
}

/**
 * Zero-copy fast decoder for high-throughput SGIP stub hot path.
 */
export function decodeSgipSubmitFast(buf: Buffer): SgipSubmitFast {
  if (buf.length < 143) {
    throw new Error(`Truncated SGIP_SUBMIT frame: ${buf.length} < 143`);
  }
  const seq: SgipSeqNum = {
    nodeId: buf.readUInt32BE(8),
    timestamp: buf.readUInt32BE(12),
    seqId: buf.readUInt32BE(16),
  };
  let off = 20;
  const spNumber = readFixedString(buf, off, 21);
  off += 42; // spNumber (21) + chargeNumber (21)
  const userCount = buf.readUInt8(off++);
  if (off + userCount * 21 + 80 > buf.length) {
    throw new Error(`Truncated SGIP_SUBMIT userNumbers: buf=${buf.length}, userCount=${userCount}`);
  }
  const userNumbers: string[] = [];
  for (let i = 0; i < userCount; i++) {
    userNumbers.push(readFixedString(buf, off, 21));
    off += 21;
  }
  // Skip corpId(5)+serviceType(10)+feeType(1)+feeValue(6)+givenValue(6)+agentFlag(1)+morelatetoMTFlag(1)+priority(1)+expireTime(16)+scheduleTime(16)
  off += 63;
  const reportFlag = buf.readUInt8(off++);
  off++; // tpPid
  const tpUdhi = buf.readUInt8(off++);
  const messageCoding = buf.readUInt8(off++);
  off++; // messageType
  const contentLength = buf.readUInt32BE(off);
  off += 4;
  if (off + contentLength + 8 > buf.length) {
    throw new Error(`Truncated SGIP_SUBMIT body: buf=${buf.length}, need=${off + contentLength + 8}`);
  }
  return {
    seq,
    spNumber,
    userNumbers,
    reportFlag,
    tpUdhi,
    messageCoding,
    contentOffset: off,
    contentLength,
  };
}

export function encodeSgipReport(msg: SgipReportMsg): Buffer {
  const buf = Buffer.alloc(20 + 44);
  writeSgipHeader(buf, SGIP_CMD.REPORT, msg.seq);
  let off = 20;
  buf.writeUInt32BE(msg.submitSeq.nodeId >>> 0, off);
  buf.writeUInt32BE(msg.submitSeq.timestamp >>> 0, off + 4);
  buf.writeUInt32BE(msg.submitSeq.seqId >>> 0, off + 8);
  off += 12;
  buf.writeUInt8(msg.reportType & 0xff, off++);
  writeFixedString(buf, off, 21, msg.userNumber);
  off += 21;
  buf.writeUInt8(msg.state & 0xff, off++);
  buf.writeUInt8(msg.errorCode & 0xff, off++);
  writeFixedString(buf, off, 8, msg.reserve);
  return buf;
}

export function decodeSgipReport(buf: Buffer): SgipReportMsg {
  const header = decodeSgipHeader(buf);
  let off = 20;
  const submitSeq: SgipSeqNum = {
    nodeId: buf.readUInt32BE(off),
    timestamp: buf.readUInt32BE(off + 4),
    seqId: buf.readUInt32BE(off + 8),
  };
  off += 12;
  const reportType = buf.readUInt8(off++);
  const userNumber = readFixedString(buf, off, 21);
  off += 21;
  const state = buf.readUInt8(off++);
  const errorCode = buf.readUInt8(off++);
  const reserve = readFixedString(buf, off, 8);
  return {
    seq: header.seq,
    submitSeq,
    reportType,
    userNumber,
    state,
    errorCode,
    reserve,
  };
}

export function encodeSgipDeliver(msg: SgipDeliverMsg): Buffer {
  const len = msg.messageContent.length;
  const buf = Buffer.alloc(20 + 21 + 21 + 3 + 4 + len + 8);
  writeSgipHeader(buf, SGIP_CMD.DELIVER, msg.seq);
  let off = 20;
  writeFixedString(buf, off, 21, msg.userNumber);
  off += 21;
  writeFixedString(buf, off, 21, msg.spNumber);
  off += 21;
  buf.writeUInt8(msg.tpPid & 0xff, off++);
  buf.writeUInt8(msg.tpUdhi & 0xff, off++);
  buf.writeUInt8(msg.messageCoding & 0xff, off++);
  buf.writeUInt32BE(len >>> 0, off);
  off += 4;
  msg.messageContent.copy(buf, off, 0, len);
  off += len;
  writeFixedString(buf, off, 8, msg.reserve);
  return buf;
}

export function decodeSgipDeliver(buf: Buffer): SgipDeliverMsg {
  const header = decodeSgipHeader(buf);
  let off = 20;
  const userNumber = readFixedString(buf, off, 21);
  off += 21;
  const spNumber = readFixedString(buf, off, 21);
  off += 21;
  const tpPid = buf.readUInt8(off++);
  const tpUdhi = buf.readUInt8(off++);
  const messageCoding = buf.readUInt8(off++);
  const len = buf.readUInt32BE(off);
  off += 4;
  const messageContent = Buffer.from(buf.subarray(off, off + len));
  off += len;
  const reserve = readFixedString(buf, off, 8);
  return {
    seq: header.seq,
    userNumber,
    spNumber,
    tpPid,
    tpUdhi,
    messageCoding,
    messageContent,
    reserve,
  };
}

export function inspectSgipPacket(buf: Buffer): InspectedPacketMeta {
  const header = decodeSgipHeader(buf);
  const commandName = sgipCommandName(header.commandId);
  const seqStr = sgipSeqToKey(header.seq);
  const fields: PacketField[] = [
    {
      name: 'MessageLength',
      offset: 0,
      length: 4,
      rawHex: buf.subarray(0, 4).toString('hex'),
      value: header.messageLength,
    },
    {
      name: 'CommandId',
      offset: 4,
      length: 4,
      rawHex: buf.subarray(4, 8).toString('hex'),
      value: `${commandName} (0x${header.commandId.toString(16).padStart(8, '0')})`,
    },
    {
      name: 'SequenceNumber (12B)',
      offset: 8,
      length: 12,
      rawHex: buf.subarray(8, 20).toString('hex'),
      value: seqStr,
      children: [
        { name: 'NodeId', offset: 8, length: 4, rawHex: buf.subarray(8, 12).toString('hex'), value: header.seq.nodeId },
        { name: 'Timestamp', offset: 12, length: 4, rawHex: buf.subarray(12, 16).toString('hex'), value: header.seq.timestamp },
        { name: 'SeqId', offset: 16, length: 4, rawHex: buf.subarray(16, 20).toString('hex'), value: header.seq.seqId },
      ],
    },
  ];

  let summary = `${commandName} seq=${seqStr}`;

  try {
    switch (header.commandId) {
      case SGIP_CMD.BIND: {
        const m = decodeSgipBind(buf);
        fields.push(
          { name: 'LoginType', offset: 20, length: 1, rawHex: buf.subarray(20, 21).toString('hex'), value: m.loginType === 1 ? '1 (SP->SMG)' : '2 (SMG->SP)' },
          { name: 'LoginName', offset: 21, length: 16, rawHex: buf.subarray(21, 37).toString('hex'), value: m.loginName }
        );
        summary = `BIND type=${m.loginType} user=${m.loginName}`;
        break;
      }
      case SGIP_CMD.BIND_RESP:
      case SGIP_CMD.SUBMIT_RESP:
      case SGIP_CMD.REPORT_RESP:
      case SGIP_CMD.DELIVER_RESP: {
        const m = decodeSgipResultResp(buf);
        fields.push({
          name: 'Result',
          offset: 20,
          length: 1,
          rawHex: buf.subarray(20, 21).toString('hex'),
          value: `${m.result} (${sgipResultText(m.result)})`,
        });
        summary = `${commandName} result=${m.result} seq=${seqStr}`;
        break;
      }
      case SGIP_CMD.SUBMIT: {
        const m = decodeSgipSubmit(buf);
        fields.push(
          { name: 'SPNumber', offset: 20, length: 21, rawHex: '', value: m.spNumber },
          { name: 'UserNumbers', offset: 63, length: 21 * m.userNumbers.length, rawHex: '', value: m.userNumbers.join(',') },
          { name: 'CorpId', offset: 0, length: 5, rawHex: '', value: m.corpId },
          { name: 'TP_udhi / Coding', offset: 0, length: 2, rawHex: '', value: `udhi=${m.tpUdhi}, coding=${m.messageCoding}` },
          { name: 'MessageLength (4B)', offset: 0, length: 4, rawHex: '', value: m.messageContent.length },
          { name: 'MessageContent', offset: 0, length: m.messageContent.length, rawHex: m.messageContent.toString('hex'), value: `${m.messageContent.length} bytes` }
        );
        summary = `SUBMIT to=${m.userNumbers[0] ?? ''} (udhi=${m.tpUdhi}, coding=${m.messageCoding}, ${m.messageContent.length}B)`;
        break;
      }
      case SGIP_CMD.REPORT: {
        const m = decodeSgipReport(buf);
        const subKey = sgipSeqToKey(m.submitSeq);
        fields.push(
          { name: 'SubmitSequenceNumber', offset: 20, length: 12, rawHex: buf.subarray(20, 32).toString('hex'), value: subKey },
          { name: 'ReportType', offset: 32, length: 1, rawHex: buf.subarray(32, 33).toString('hex'), value: m.reportType },
          { name: 'UserNumber', offset: 33, length: 21, rawHex: '', value: m.userNumber },
          { name: 'State', offset: 54, length: 1, rawHex: buf.subarray(54, 55).toString('hex'), value: m.state === 0 ? '0 (成功)' : m.state === 1 ? '1 (等待)' : '2 (失败)' },
          { name: 'ErrorCode', offset: 55, length: 1, rawHex: buf.subarray(55, 56).toString('hex'), value: m.errorCode }
        );
        summary = `REPORT submitSeq=${subKey} state=${m.state} err=${m.errorCode}`;
        break;
      }
      case SGIP_CMD.DELIVER: {
        const m = decodeSgipDeliver(buf);
        fields.push(
          { name: 'UserNumber', offset: 20, length: 21, rawHex: '', value: m.userNumber },
          { name: 'SPNumber', offset: 41, length: 21, rawHex: '', value: m.spNumber },
          { name: 'TP_udhi / Coding', offset: 63, length: 2, rawHex: '', value: `udhi=${m.tpUdhi}, coding=${m.messageCoding}` },
          { name: 'MessageLength (4B)', offset: 65, length: 4, rawHex: '', value: m.messageContent.length },
          { name: 'MessageContent', offset: 69, length: m.messageContent.length, rawHex: m.messageContent.toString('hex'), value: `${m.messageContent.length} bytes` }
        );
        summary = `DELIVER_MO from=${m.userNumber} (${m.messageContent.length}B)`;
        break;
      }
    }
  } catch {
    // ignore malformed
  }

  return {
    commandId: header.commandId,
    commandName,
    sequenceId: header.seq.seqId,
    summary,
    fields,
  };
}
