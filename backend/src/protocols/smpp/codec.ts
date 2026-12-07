import type { PacketField } from '@sms-lab/shared';
import type { InspectedPacketMeta } from '../common.js';

export const SMPP_CMD = {
  GENERIC_NACK: 0x80000000,
  BIND_RECEIVER: 0x00000001,
  BIND_RECEIVER_RESP: 0x80000001,
  BIND_TRANSMITTER: 0x00000002,
  BIND_TRANSMITTER_RESP: 0x80000002,
  SUBMIT_SM: 0x00000004,
  SUBMIT_SM_RESP: 0x80000004,
  DELIVER_SM: 0x00000005,
  DELIVER_SM_RESP: 0x80000005,
  UNBIND: 0x00000006,
  UNBIND_RESP: 0x80000006,
  BIND_TRANSCEIVER: 0x00000009,
  BIND_TRANSCEIVER_RESP: 0x80000009,
  ENQUIRE_LINK: 0x00000015,
  ENQUIRE_LINK_RESP: 0x80000015,
} as const;

export const SMPP_CMD_NAMES: Record<number, string> = {
  [SMPP_CMD.GENERIC_NACK]: 'SMPP_GENERIC_NACK',
  [SMPP_CMD.BIND_RECEIVER]: 'SMPP_BIND_RECEIVER',
  [SMPP_CMD.BIND_RECEIVER_RESP]: 'SMPP_BIND_RECEIVER_RESP',
  [SMPP_CMD.BIND_TRANSMITTER]: 'SMPP_BIND_TRANSMITTER',
  [SMPP_CMD.BIND_TRANSMITTER_RESP]: 'SMPP_BIND_TRANSMITTER_RESP',
  [SMPP_CMD.SUBMIT_SM]: 'SMPP_SUBMIT_SM',
  [SMPP_CMD.SUBMIT_SM_RESP]: 'SMPP_SUBMIT_SM_RESP',
  [SMPP_CMD.DELIVER_SM]: 'SMPP_DELIVER_SM',
  [SMPP_CMD.DELIVER_SM_RESP]: 'SMPP_DELIVER_SM_RESP',
  [SMPP_CMD.UNBIND]: 'SMPP_UNBIND',
  [SMPP_CMD.UNBIND_RESP]: 'SMPP_UNBIND_RESP',
  [SMPP_CMD.BIND_TRANSCEIVER]: 'SMPP_BIND_TRANSCEIVER',
  [SMPP_CMD.BIND_TRANSCEIVER_RESP]: 'SMPP_BIND_TRANSCEIVER_RESP',
  [SMPP_CMD.ENQUIRE_LINK]: 'SMPP_ENQUIRE_LINK',
  [SMPP_CMD.ENQUIRE_LINK_RESP]: 'SMPP_ENQUIRE_LINK_RESP',
};

export interface SmppHeader {
  commandLength: number;
  commandId: number;
  commandStatus: number;
  sequenceNumber: number;
}

function cstrBuf(str: string): Buffer {
  const b = Buffer.from(str ?? '', 'utf8');
  return Buffer.concat([b, Buffer.from([0])]);
}

function readCstr(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  const value = buf.subarray(offset, end).toString('utf8');
  return { value, nextOffset: Math.min(buf.length, end + 1) };
}

export function decodeSmppHeader(buf: Buffer): SmppHeader {
  if (buf.length < 16) throw new Error(`SMPP frame too short (${buf.length}B)`);
  return {
    commandLength: buf.readUInt32BE(0),
    commandId: buf.readUInt32BE(4),
    commandStatus: buf.readUInt32BE(8),
    sequenceNumber: buf.readUInt32BE(12),
  };
}

export function encodeSmppHeaderOnly(
  commandId: number,
  sequenceNumber: number,
  commandStatus = 0
): Buffer {
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(16, 0);
  buf.writeUInt32BE(commandId >>> 0, 4);
  buf.writeUInt32BE(commandStatus >>> 0, 8);
  buf.writeUInt32BE(sequenceNumber >>> 0, 12);
  return buf;
}

export function encodeSmppBindTransceiver(params: {
  sequenceNumber: number;
  systemId: string;
  password: string;
  systemType?: string;
}): Buffer {
  const body = Buffer.concat([
    cstrBuf(params.systemId),
    cstrBuf(params.password),
    cstrBuf(params.systemType ?? 'SMSLAB'),
    Buffer.from([0x34, 0x00, 0x00]), // interface_version 3.4, addr_ton, addr_npi
    cstrBuf(''), // address_range
  ]);
  const total = 16 + body.length;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.writeUInt32BE(SMPP_CMD.BIND_TRANSCEIVER, 4);
  buf.writeUInt32BE(0, 8);
  buf.writeUInt32BE(params.sequenceNumber >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

export function decodeSmppBind(buf: Buffer): {
  header: SmppHeader;
  systemId: string;
  password: string;
  systemType: string;
} {
  const header = decodeSmppHeader(buf);
  const s1 = readCstr(buf, 16);
  const s2 = readCstr(buf, s1.nextOffset);
  const s3 = readCstr(buf, s2.nextOffset);
  return {
    header,
    systemId: s1.value,
    password: s2.value,
    systemType: s3.value,
  };
}

export function encodeSmppBindResp(params: {
  commandId: number;
  sequenceNumber: number;
  commandStatus: number;
  systemId: string;
}): Buffer {
  const body = params.commandStatus === 0 ? cstrBuf(params.systemId) : Buffer.alloc(0);
  const total = 16 + body.length;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.writeUInt32BE(params.commandId >>> 0, 4);
  buf.writeUInt32BE(params.commandStatus >>> 0, 8);
  buf.writeUInt32BE(params.sequenceNumber >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

export function encodeSmppSubmitSm(params: {
  sequenceNumber: number;
  serviceType: string;
  sourceAddr: string;
  destAddr: string;
  esmClass: number;
  dataCoding: number;
  registeredDelivery: number;
  shortMessage: Uint8Array;
}): Buffer {
  const sm = Buffer.from(params.shortMessage);
  const body = Buffer.concat([
    cstrBuf(params.serviceType ?? ''),
    Buffer.from([0x05, 0x00]), // source_addr_ton, npi
    cstrBuf(params.sourceAddr ?? ''),
    Buffer.from([0x01, 0x01]), // dest_addr_ton, npi
    cstrBuf(params.destAddr ?? ''),
    Buffer.from([
      params.esmClass & 0xff,
      0x00, // protocol_id
      0x00, // priority_flag
    ]),
    cstrBuf(''), // schedule_delivery_time
    cstrBuf(''), // validity_period
    Buffer.from([
      params.registeredDelivery & 0xff,
      0x00, // replace_if_present_flag
      params.dataCoding & 0xff,
      0x00, // sm_default_msg_id
      Math.min(254, sm.length),
    ]),
    sm.subarray(0, 254),
  ]);
  const total = 16 + body.length;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.writeUInt32BE(SMPP_CMD.SUBMIT_SM, 4);
  buf.writeUInt32BE(0, 8);
  buf.writeUInt32BE(params.sequenceNumber >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

export interface DecodedSmppSm {
  header: SmppHeader;
  serviceType: string;
  sourceAddr: string;
  destAddr: string;
  esmClass: number;
  registeredDelivery: number;
  dataCoding: number;
  shortMessage: Buffer;
}

export function decodeSmppSm(buf: Buffer): DecodedSmppSm {
  const header = decodeSmppHeader(buf);
  let off = 16;
  const svc = readCstr(buf, off);
  off = svc.nextOffset + 2; // skip source ton/npi
  const src = readCstr(buf, Math.min(buf.length, off));
  off = src.nextOffset + 2; // skip dest ton/npi
  const dst = readCstr(buf, Math.min(buf.length, off));
  off = dst.nextOffset;
  const esmClass = off < buf.length ? buf[off] : 0;
  off += 3; // esm_class, protocol_id, priority_flag
  const sched = readCstr(buf, Math.min(buf.length, off));
  const valid = readCstr(buf, sched.nextOffset);
  off = valid.nextOffset;
  const registeredDelivery = off < buf.length ? buf[off] : 0;
  const dataCoding = off + 2 < buf.length ? buf[off + 2] : 0;
  const smLength = off + 4 < buf.length ? buf[off + 4] : 0;
  const smStart = Math.min(buf.length, off + 5);
  const shortMessage = buf.subarray(smStart, Math.min(buf.length, smStart + smLength));
  return {
    header,
    serviceType: svc.value,
    sourceAddr: src.value,
    destAddr: dst.value,
    esmClass,
    registeredDelivery,
    dataCoding,
    shortMessage,
  };
}

export function encodeSmppSubmitSmResp(params: {
  sequenceNumber: number;
  commandStatus: number;
  messageId: string;
}): Buffer {
  const body = params.commandStatus === 0 ? cstrBuf(params.messageId) : Buffer.alloc(0);
  const total = 16 + body.length;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.writeUInt32BE(SMPP_CMD.SUBMIT_SM_RESP, 4);
  buf.writeUInt32BE(params.commandStatus >>> 0, 8);
  buf.writeUInt32BE(params.sequenceNumber >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

export function decodeSmppSubmitSmResp(buf: Buffer): {
  header: SmppHeader;
  messageId: string;
} {
  const header = decodeSmppHeader(buf);
  const msgId = buf.length > 16 ? readCstr(buf, 16).value : '';
  return { header, messageId: msgId };
}

export function encodeSmppDeliverSm(params: {
  sequenceNumber: number;
  sourceAddr: string;
  destAddr: string;
  esmClass: number;
  dataCoding: number;
  shortMessage: Uint8Array;
}): Buffer {
  const sm = Buffer.from(params.shortMessage);
  const body = Buffer.concat([
    cstrBuf(''), // service_type
    Buffer.from([0x01, 0x01]),
    cstrBuf(params.sourceAddr ?? ''),
    Buffer.from([0x05, 0x00]),
    cstrBuf(params.destAddr ?? ''),
    Buffer.from([params.esmClass & 0xff, 0x00, 0x00]),
    cstrBuf(''),
    cstrBuf(''),
    Buffer.from([0x00, 0x00, params.dataCoding & 0xff, 0x00, Math.min(254, sm.length)]),
    sm.subarray(0, 254),
  ]);
  const total = 16 + body.length;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.writeUInt32BE(SMPP_CMD.DELIVER_SM, 4);
  buf.writeUInt32BE(0, 8);
  buf.writeUInt32BE(params.sequenceNumber >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

export function encodeSmppDeliverSmResp(sequenceNumber: number, commandStatus = 0): Buffer {
  const body = Buffer.from([0]); // empty message_id C-string
  const total = 17;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.writeUInt32BE(SMPP_CMD.DELIVER_SM_RESP, 4);
  buf.writeUInt32BE(commandStatus >>> 0, 8);
  buf.writeUInt32BE(sequenceNumber >>> 0, 12);
  body.copy(buf, 16);
  return buf;
}

export function formatSmppReceiptText(params: {
  messageId: string;
  stat: string;
  errCode: number;
  submitDate: string;
  doneDate: string;
}): string {
  const errStr = String(Math.max(0, Math.min(999, params.errCode))).padStart(3, '0');
  return `id:${params.messageId} sub:001 dlvrd:${params.stat === 'DELIVRD' ? '001' : '000'} submit date:${params.submitDate} done date:${params.doneDate} stat:${params.stat.slice(0, 7)} err:${errStr} text:`;
}

export function parseSmppReceiptText(text: string): {
  msgId: string;
  stat: string;
  errCode: number;
  submitDate?: string;
  doneDate?: string;
} | null {
  const idMatch = text.match(/\bid:([^\s]+)/i);
  const statMatch = text.match(/\bstat:([^\s]+)/i);
  if (!idMatch || !statMatch) return null;
  const errMatch = text.match(/\berr:(\d+)/i);
  const subMatch = text.match(/\bsubmit date:(\d+)/i);
  const doneMatch = text.match(/\bdone date:(\d+)/i);
  return {
    msgId: idMatch[1],
    stat: statMatch[1],
    errCode: errMatch ? Number(errMatch[1]) : 0,
    submitDate: subMatch?.[1],
    doneDate: doneMatch?.[1],
  };
}

export function inspectSmppPacket(frame: Buffer): InspectedPacketMeta {
  const header = decodeSmppHeader(frame);
  const commandName =
    SMPP_CMD_NAMES[header.commandId] ?? `SMPP_0x${header.commandId.toString(16)}`;
  const fields: PacketField[] = [
    { name: 'command_length', offset: 0, length: 4, rawHex: frame.subarray(0, 4).toString('hex'), value: header.commandLength },
    { name: 'command_id', offset: 4, length: 4, rawHex: frame.subarray(4, 8).toString('hex'), value: commandName },
    { name: 'command_status', offset: 8, length: 4, rawHex: frame.subarray(8, 12).toString('hex'), value: header.commandStatus },
    { name: 'sequence_number', offset: 12, length: 4, rawHex: frame.subarray(12, 16).toString('hex'), value: header.sequenceNumber },
  ];
  let summary = `${commandName} seq=${header.sequenceNumber} status=${header.commandStatus}`;
  try {
    if (
      header.commandId === SMPP_CMD.BIND_TRANSCEIVER ||
      header.commandId === SMPP_CMD.BIND_TRANSMITTER ||
      header.commandId === SMPP_CMD.BIND_RECEIVER
    ) {
      const b = decodeSmppBind(frame);
      fields.push({ name: 'system_id', offset: 16, length: b.systemId.length, rawHex: Buffer.from(b.systemId).toString('hex'), value: b.systemId });
      summary = `${commandName} system_id=${b.systemId} type=${b.systemType}`;
    } else if (header.commandId === SMPP_CMD.SUBMIT_SM || header.commandId === SMPP_CMD.DELIVER_SM) {
      const sm = decodeSmppSm(frame);
      fields.push(
        { name: 'source_addr', offset: 16, length: sm.sourceAddr.length, rawHex: Buffer.from(sm.sourceAddr).toString('hex'), value: sm.sourceAddr },
        { name: 'dest_addr', offset: 16, length: sm.destAddr.length, rawHex: Buffer.from(sm.destAddr).toString('hex'), value: sm.destAddr },
        { name: 'esm_class', offset: 16, length: 1, rawHex: sm.esmClass.toString(16).padStart(2, '0'), value: sm.esmClass },
        { name: 'data_coding', offset: 16, length: 1, rawHex: sm.dataCoding.toString(16).padStart(2, '0'), value: sm.dataCoding },
        { name: 'short_message', offset: 16, length: sm.shortMessage.length, rawHex: sm.shortMessage.toString('hex'), value: `${sm.shortMessage.length}B` }
      );
      const isReceipt = header.commandId === SMPP_CMD.DELIVER_SM && (sm.esmClass & 0x04) !== 0;
      summary = isReceipt
        ? `SMPP_RECEIPT src=${sm.sourceAddr} ${sm.shortMessage.toString('ascii').slice(0, 60)}`
        : `${commandName} ${sm.sourceAddr}→${sm.destAddr} dc=${sm.dataCoding} len=${sm.shortMessage.length}B`;
    } else if (header.commandId === SMPP_CMD.SUBMIT_SM_RESP) {
      const r = decodeSmppSubmitSmResp(frame);
      fields.push({ name: 'message_id', offset: 16, length: r.messageId.length, rawHex: Buffer.from(r.messageId).toString('hex'), value: r.messageId });
      summary = `SUBMIT_SM_RESP status=${header.commandStatus} msgId=${r.messageId}`;
    }
  } catch {
    // keep header summary
  }
  return {
    commandId: header.commandId,
    commandName,
    sequenceId: header.sequenceNumber,
    summary,
    fields,
  };
}
