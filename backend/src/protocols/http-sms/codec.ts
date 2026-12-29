import iconv from 'iconv-lite';
import { SMS_HTTP, isPhoneNumber, type SmsHttpProtocol } from '@sms-lab/shared';

export type Fields = Record<string, string>;
export type EventRow = Record<string, string | number> & { op: 'dr' | 'mo' };
export type Reply = string | Record<string, unknown>;

export function timestamp(now = Date.now()): string {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 19).replace(/\D/g, '');
}

// Form fields can contain arbitrary GBK or UCS-2 octets in sm. URLSearchParams
// would replace invalid UTF-8 before the transfer encoding can be inspected.
function formBytes(raw: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '%') {
      const pair = raw.slice(i + 1, i + 3);
      if (!/^[a-f0-9]{2}$/i.test(pair)) throw Error('Invalid percent encoding');
      bytes.push(parseInt(pair, 16));
      i += 2;
    } else bytes.push(raw[i] === '+' ? 32 : raw.charCodeAt(i));
  }
  return Buffer.from(bytes);
}

export function parseRequest(path: string, query: string, raw: Buffer): Fields {
  if (path.endsWith('/SmsJson.php')) {
    const json = JSON.parse(raw.toString('utf8'));
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw Error('Expected JSON object');
    const fields: Fields = Object.create(null);
    for (const [key, value] of Object.entries(json)) {
      if (typeof value !== 'string' && typeof value !== 'number') throw Error('Invalid field');
      fields[key] = String(value);
    }
    return fields;
  }
  const form = query + '&' + raw.toString('latin1');
  const values = new URLSearchParams(Buffer.from(form, 'latin1').toString('utf8'));
  const fields = Object.fromEntries(values);
  if (path.endsWith('/mt.php') && fields.tf !== '3') {
    const sm = form.split('&').filter(kv => kv.startsWith('sm=')).at(-1)?.slice(3) ?? '';
    const bytes = fields.tf === '2' ? formBytes(sm) :
      /^(?:[\da-f]{2})+$/i.test(fields.sm) ? Buffer.from(fields.sm, 'hex') : Buffer.alloc(0);
    const encoding = ({ '0': 'ascii', '8': 'utf16-be', '15': 'gbk' } as Fields)[fields.dc];
    fields.sm = encoding && !(fields.dc === '8' && bytes.length % 2) ? iconv.decode(bytes, encoding) : '';
  }
  return fields;
}

export interface Submission {
  account: string;
  password: string;
  phones: string[];
  content: string;
  ext: string;
  serial: string;
  needReport: boolean;
  json: boolean;
  pull?: 'mo' | 'dr' | 'both';
  limit: number;
  error?: number;
}

export function readSubmission(protocol: SmsHttpProtocol, path: string, f: Fields): Submission | undefined {
  const plain = protocol === 'http_plain';
  const allowed = plain ? ['/plain/SmsMt.php', '/plain/SmsJson.php', '/plain/mo.php', '/plain/rpt.php']
    : ['/techown/mt.php', '/techown/mo.php'];
  if (!allowed.includes(path)) return;
  const phoneField = plain ? f.mobile ?? '' : (f.da ?? '').replace(/^,+|,+$/g, '');
  const flag = (plain ? f.needstat : f.rd) ?? '1';
  const s: Submission = {
    account: (plain ? f.acctno : f.un) ?? '',
    password: (plain ? f.passwd : f.pw) ?? '',
    phones: phoneField.split(plain ? ',' : ';').map(p => p.trim()),
    content: (plain ? f.msg : f.sm) ?? '',
    ext: (plain ? f.extrano : f.sa) ?? '',
    serial: (plain ? f.serialno : f.ex) ?? '',
    needReport: flag !== '0',
    json: plain || f.rf === '2',
    limit: Math.min(1000, Math.max(1, Math.trunc(Number(plain ? f.maxcnt : f.fs)) || 100)),
  };
  if (path.endsWith('/mo.php') || path.endsWith('/rpt.php')) {
    s.pull = !plain ? 'both' : path.endsWith('/mo.php') ? 'mo' : 'dr';
    s.json = true;
  }
  const len = Buffer.byteLength;
  if (len(s.account) < 2 || len(s.account) > 32 || len(s.password) > 64 ||
      (s.pull ? len(s.password) < 2 : len(phoneField) < 2 || len(phoneField) > 25000 ||
        len(s.content) < 2 || len(s.content) > 10240 || len(s.ext) > 32 ||
        len(flag) > 10 || (plain ? len(f.product ?? '') > 32 : len(s.serial) > 64))) {
    s.error = plain ? 400 : 9019;
  } else if (!s.pull && !plain && s.phones.length > 1000) {
    s.error = 9030;
  } else if (!s.pull && (/[^\x00-\x7f]/.test(phoneField) || (!plain && !s.phones.every(isPhoneNumber)))) {
    s.error = plain ? 400 : 9013;
  } else if (!s.pull && plain && !s.phones.some(isPhoneNumber)) s.error = 107;
  return s;
}

export function submitReply(protocol: SmsHttpProtocol, s: Submission, error: number, ids: string[], time: string): Reply {
  if (s.pull) return { success: false, [protocol === 'http_plain' ? 'errcode' : 'r']: String(error) };
  if (protocol === 'http_techown') {
    if (!s.json) return error ? 'r=' + error : 'id=' + ids[0];
    return error ? { success: false, r: String(error) } : { success: true, id: ids[0] };
  }
  return {
    RetTime: time, RetCode: String(error),
    ...(!error && { Rets: s.phones.map((Mobile, i) => ({
      Mobile, RetCode: ids[i] ? '0' : '107', MsgId: ids[i],
    })) }),
    ...(Buffer.byteLength(s.serial) >= 4 && { SerialNo: s.serial }),
  };
}

export function reportRow(protocol: SmsHttpProtocol, s: Submission, id: string, index: number,
  stat: string, submitted: string): EventRow {
  const common = { op: 'dr' as const, id, rp: stat === 'DELIVRD' ? 0 : 1, stlst: stat };
  const phone = s.phones[index];
  const pos = String(index + 1);
  return protocol === 'http_plain'
    ? { ...common, phone, extra: s.ext, serialno: s.serial, stat, idx: pos, rcvtime: submitted, rpttime: timestamp() }
    : { ...common, sa: phone, da: s.ext, ex: s.serial, su: stat, di: pos, sd: submitted, dd: timestamp() };
}

export function moRow(protocol: SmsHttpProtocol, phone: string, dest: string, text: string): EventRow {
  return protocol === 'http_plain'
    ? { op: 'mo', phone, extra: dest, cont: text, time: timestamp() }
    : { op: 'mo', sa: phone, da: dest, ex: '', sm: text, dc: '8' };
}

export function parseReply(protocol: SmsHttpProtocol, status: number, raw: string) {
  const fail = (code: unknown) => ({ code: Number(code) || 502, ids: [] as string[] });
  if (status < 200 || status >= 300) return fail(status);
  const body = raw.trim();
  if (protocol === 'http_techown') {
    if (/^id=[^\s&]+$/.test(body)) return { code: 0, ids: [body.slice(3)] };
    if (/^r=\d+$/.test(body)) return fail(body.slice(2));
  }
  // The PHP service may serialize a 20-digit id as a JSON number.
  const data = parseJson(body);
  if (protocol === 'http_techown') {
    if (data?.success !== true || !data.id) return fail(data?.r);
    return { code: 0, ids: [String(data.id)] };
  }
  if (String(data?.RetCode) !== '0' || !Array.isArray(data.Rets)) return fail(data?.RetCode);
  const ids: string[] = [];
  const mobiles: string[] = [];
  for (const row of data.Rets) {
    if (String(row?.RetCode) === '0' && row.MsgId) {
      ids.push(String(row.MsgId));
      mobiles.push(String(row.Mobile ?? ''));
    }
  }
  return ids.length ? { code: 0, ids, mobiles } : fail(data.Rets[0]?.RetCode);
}

export function parseJson(body: string) {
  return JSON.parse(body, ((key: string, value: unknown, context?: { source?: string }) =>
    (key === 'id' || key === 'MsgId') && typeof value === 'number' ? context?.source ?? String(value) : value));
}

export function sendPath(protocol: SmsHttpProtocol, path?: string): string {
  return path?.trim() || SMS_HTTP[protocol].path;
}
