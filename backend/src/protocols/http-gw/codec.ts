import type { PacketField } from '@sms-lab/shared';
import type { InspectedPacketMeta } from '../common.js';

export const HTTP_GW_CMD = {
  AUTH_REQ: 0x0001,
  AUTH_RESP: 0x8001,
  SEND_REQ: 0x0002,
  SEND_RESP: 0x8002,
  REPORT_CALLBACK: 0x0003,
  MO_CALLBACK: 0x0004,
} as const;

export interface HttpGwPacketPayload {
  cmd: number;
  commandName: string;
  seq: number;
  method?: string;
  path?: string;
  statusCode?: number;
  body: Record<string, unknown>;
}

export function encodeHttpGwPacket(payload: HttpGwPacketPayload): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

export function inspectHttpGwPacket(frame: Buffer): InspectedPacketMeta {
  try {
    const parsed = JSON.parse(frame.toString('utf8')) as Partial<HttpGwPacketPayload>;
    const commandId = Number(parsed.cmd ?? 0);
    const commandName = String(parsed.commandName ?? 'HTTP_GW_JSON');
    const sequenceId = Number(parsed.seq ?? 0);
    const body = (parsed.body && typeof parsed.body === 'object' ? parsed.body : {}) as Record<
      string,
      unknown
    >;
    const fields: PacketField[] = [];
    if (parsed.method) {
      fields.push({ name: 'http_method', offset: 0, length: 0, rawHex: '', value: parsed.method });
    }
    if (parsed.path) {
      fields.push({ name: 'http_path', offset: 0, length: 0, rawHex: '', value: parsed.path });
    }
    if (parsed.statusCode !== undefined) {
      fields.push({ name: 'http_status', offset: 0, length: 0, rawHex: '', value: parsed.statusCode });
    }
    for (const [k, v] of Object.entries(body)) {
      const val =
        typeof v === 'string' || typeof v === 'number'
          ? v
          : JSON.stringify(v ?? '');
      fields.push({
        name: k,
        offset: 0,
        length: String(val).length,
        rawHex: '',
        value: typeof val === 'string' && val.length > 120 ? `${val.slice(0, 120)}...` : val,
      });
    }
    let summary = `${commandName} seq=${sequenceId}`;
    if (body.phone || body.msgId || body.code !== undefined || body.stat) {
      const parts: string[] = [commandName];
      if (body.phone) parts.push(`phone=${String(body.phone)}`);
      if (body.msgId) parts.push(`msgId=${String(body.msgId)}`);
      if (body.code !== undefined) parts.push(`code=${String(body.code)}`);
      if (body.stat) parts.push(`stat=${String(body.stat)}`);
      summary = parts.join(' ');
    }
    return { commandId, commandName, sequenceId, summary, fields };
  } catch {
    return {
      commandId: 0,
      commandName: 'HTTP_GW_RAW',
      sequenceId: 0,
      summary: frame.toString('utf8').slice(0, 80),
      fields: [],
    };
  }
}
