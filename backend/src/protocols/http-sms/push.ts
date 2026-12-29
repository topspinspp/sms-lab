import type { MockGatewayConfig, SmsHttpProtocol } from '@sms-lab/shared';
import { parseJson, timestamp, type EventRow, type Fields } from './codec.js';

export interface PushSettings {
  protocol: SmsHttpProtocol;
  method?: MockGatewayConfig['httpSmsPushMethod'];
  user?: string;
  password?: string;
  batchSize?: number;
}

export interface PushRequest {
  method: 'GET' | 'POST';
  contentType: string;
  payload: string;
  // Only this allowlisted representation is safe for packet capture.
  capture: Record<string, unknown>;
}

const formType = 'application/x-www-form-urlencoded';
function form(fields: Fields, auth: Fields, post: boolean): PushRequest {
  return {
    method: post ? 'POST' : 'GET', contentType: formType,
    payload: new URLSearchParams({ ...auth, ...fields }).toString(),
    capture: fields,
  };
}

function plainDr(row: EventRow, batch: boolean): Fields {
  const fields: Fields = {
    MsgId: String(row.id), RptTime: String(row.rpttime), Mobile: String(row.phone),
    Stat: String(row.stat),
  };
  if (!batch) fields.StatLst = String(row.stlst ?? '');
  if (row.serialno) fields.SerialNo = String(row.serialno);
  if (!batch && row.chnlno) fields.ChnlNo = String(row.chnlno);
  return fields;
}

// The PHP polling schema is separate from PkgBcp / PkgTchwn pushes.
export function encodePush(opts: PushSettings, rows: EventRow[]): PushRequest {
  const row = rows[0];
  const post = opts.method === 'p';
  if (opts.protocol === 'http_plain') {
    const auth = { IUser: opts.user ?? '', IPass: opts.password ?? '' };
    if (row.op === 'mo') {
      return form({
        ServiceNo: String(row.extra), MsgId: String(row.id), Mobile: String(row.phone),
        MsgCont: String(row.cont), MoTime: String(row.time),
      }, auth, false);
    }
    if (opts.batchSize) {
      const capture = { TtlCnt: rows.length, Lists: rows.map(item => plainDr(item, true)) };
      return { method: 'POST', contentType: 'application/json',
        payload: JSON.stringify({ ...auth, ...capture }), capture };
    }
    return form(plainDr(row, false), auth, post);
  }

  if (row.op === 'mo') {
    return form({
      op: 'mo', id: String(row.id), dc: '8', sd: String(row.sd ?? timestamp()).slice(0, 14),
      da: String(row.da), sa: String(row.sa),
      sm: Buffer.from(String(row.sm), 'utf16le').swap16().toString('hex'),
    }, {}, post);
  }
  const when = String(row.dd).slice(0, 14);
  return form({
    op: 'dr', id: String(row.id),
    ...(row.ex ? { ex: String(row.ex) } : {}),
    ...(row.stlst ? { stlst: String(row.stlst) } : {}),
    // The report handler removes the international dial-out prefix from sa.
    da: String(row.da), sa: String(row.sa).replace(/^00(?=\d)/, ''), sd: when, dd: when,
    su: String(row.su), di: '1', rp: String(row.rp),
  }, {}, post);
}

// All four single-event handlers require HTTP 200. Only Plain DR (also
// RptUBDsp) changes the delivery result based on the first response byte.
export function acceptedPush(protocol: SmsHttpProtocol, op: EventRow['op'], status: number, firstByte?: number) {
  return status === 200 && (protocol !== 'http_plain' || op !== 'dr' || firstByte === 0x30);
}

function plainEvent(row: Record<string, unknown>, reportOnly = false): Fields {
  const { Mobile, MsgId, Stat, MsgCont } = row;
  if (typeof Mobile !== 'string' || typeof MsgId !== 'string' || !MsgId) throw Error('缺少 Mobile 或 MsgId');
  if (typeof Stat === 'string' && Stat && MsgCont === undefined) {
    return {
      op: 'dr', id: MsgId, phone: Mobile, stat: Stat, stlst: String(row.StatLst ?? ''),
      serialno: String(row.SerialNo ?? ''), rpttime: String(row.RptTime ?? ''), chnlno: String(row.ChnlNo ?? ''),
    };
  }
  if (!reportOnly && typeof MsgCont === 'string' && Stat === undefined) {
    return {
      op: 'mo', id: MsgId, phone: Mobile, extra: String(row.ServiceNo ?? ''),
      cont: MsgCont, time: String(row.MoTime ?? ''),
    };
  }
  throw Error('Plain 事件格式错误');
}

// RptUBDsp sends JSON via an HTTP POST that can still have the default
// libcurl form content type. Detect the body shape before decoding as a form.
export function decodePush(protocol: SmsHttpProtocol, query: string, body: string): unknown {
  const raw = body.trimStart();
  const payload = raw.startsWith('{') || raw.startsWith('[')
    ? parseJson(raw) : Object.fromEntries(new URLSearchParams(query + '&' + body));
  if (protocol !== 'http_plain' || !payload || typeof payload !== 'object') return payload;
  if ('Lists' in payload || 'TtlCnt' in payload) {
    if (!Array.isArray(payload.Lists) || !payload.Lists.length || payload.Lists.length > 1000 ||
        String(payload.TtlCnt) !== String(payload.Lists.length)) throw Error('Plain 批次条数不匹配');
    return payload.Lists.map((r: Record<string, unknown>) => plainEvent(r, true));
  }
  if ('MsgId' in payload || 'Mobile' in payload) return plainEvent(payload);
  // Legacy JSON envelopes are accepted for older lab senders.
  return payload;
}
