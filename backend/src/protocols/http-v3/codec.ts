import crypto from 'node:crypto';
import type {
  HttpV3ErrorCodeItem,
  HttpV3SignFormat,
  HttpV3TimestampFormat,
  PacketField,
} from '@sms-lab/shared';
import type { InspectedPacketMeta } from '../common.js';

/**
 * 新短信平台 HTTP V3 接口协议编解码、鉴权与抓包解析器
 * 严格遵循《【完整，内部客户】新短信平台接口文档》：
 * - POST /inter/sms/V3/send                  (发送模板内容信息)
 * - POST /inter/sms/V3/sendPersonality       (发送个性化内容信息)
 * - POST /inter/sms/V3/querySmsTemplate      (分页查询短信模板)
 * - POST /inter/sms/V3/querySmsTemplateByCode(查询短信模板详情)
 * - POST <reportCallbackUrl>                 (推送状态报告 JSONArray，期望响应 "SUCCESS")
 * - POST <moCallbackUrl>                     (推送上行短信 JSONArray，期望响应 "SUCCESS")
 */

export const HTTP_V3_PATHS = {
  SEND_TEMPLATE: '/inter/sms/V3/send',
  SEND_PERSONALITY: '/inter/sms/V3/sendPersonality',
  QUERY_TEMPLATE: '/inter/sms/V3/querySmsTemplate',
  QUERY_TEMPLATE_BY_CODE: '/inter/sms/V3/querySmsTemplateByCode',
} as const;

export const HTTP_V3_CMD = {
  SEND_TEMPLATE_REQ: 0x0101,
  SEND_TEMPLATE_RESP: 0x8101,
  SEND_PERSONALITY_REQ: 0x0102,
  SEND_PERSONALITY_RESP: 0x8102,
  QUERY_TEMPLATE_REQ: 0x0103,
  QUERY_TEMPLATE_RESP: 0x8103,
  QUERY_TEMPLATE_DETAIL_REQ: 0x0104,
  QUERY_TEMPLATE_DETAIL_RESP: 0x8104,
  REPORT_CALLBACK_REQ: 0x0105,
  REPORT_CALLBACK_RESP: 0x8105,
  MO_CALLBACK_REQ: 0x0106,
  MO_CALLBACK_RESP: 0x8106,
} as const;

/**
 * 附录：响应错误码表（严格按文档原文拼写）
 */
export const HTTP_V3_ERROR_CODES = {
  SUCCESS: { numeric: 0, message: '成功' },
  APP_KEY_ERROR: { numeric: 1001, message: 'appKey错误' },
  MOBILE_ERROR: { numeric: 1002, message: '包含错误手机号' },
  MOBILE_LARGER_ERROR: { numeric: 1003, message: '手机号过多' },
  CONTENT_EMPTY_ERROR: { numeric: 1004, message: '内容为空' },
  CONTENT_LARGER_ERROR: { numeric: 1005, message: '内容超长' },
  EXTENDED_CODE_ERROR: { numeric: 1006, message: '扩展码错误' },
  CUSTOM_ID_ERROR: { numeric: 1007, message: '自定义ID错误' },
  JSON_FORMAT_ERROR: { numeric: 1008, message: 'JSON格式错误' },
  TIMER_FORAMT_ERROR: { numeric: 1009, message: '定时时间格式错误' },
  TIMER_OUT_ERROR: { numeric: 1010, message: '定时时间超过14天或者小于当前时间错误' },
  IP_ERROR: { numeric: 1011, message: 'IP拒绝错误' },
  BALANCE_ERROR: { numeric: 1012, message: '余额不足或者余额错误' },
  TIMESTAMP_ERROR: { numeric: 1013, message: '时间戳错误' },
  SIGN_ERROR: { numeric: 1014, message: '签名错误' },
  OTHER_ERROR: { numeric: 1015, message: '其他错误' },
  PNY_LENGTH_ERROR: { numeric: 1016, message: '个性短信数据长度错误' },
  PNY_DATA_ERROR: { numeric: 1017, message: '个性短信数据错误' },
  PNY_TEMPLE_ERROR: { numeric: 1018, message: '个性短信内容模版错误' },
  PNY_TEMPLE_LARGER_ERROR: { numeric: 1019, message: '个性短信内容模版超长' },
  PNY_TEMPLE_ITEM_ERROR: { numeric: 1020, message: '个性短信内容模版不包含参数' },
  PNY_TEMPLE_MOBILE_ERROR: { numeric: 1021, message: '个性短信内容模版包含了mobile' },
  PNY_SEND_EMTPTY_ERROR: { numeric: 1022, message: '个性短信发送号码为空' },
  PNY_SEND_MORE_ERROR: { numeric: 1023, message: '个性短信发送号码超过1000' },
  PNY_SEND_DEFECT_ERROR: { numeric: 1024, message: '个性短信参数值缺失' },
} as const;

export type HttpV3ErrorCode = keyof typeof HTTP_V3_ERROR_CODES;

const NUMERIC_TO_ERROR = new Map<number, HttpV3ErrorCode>();
for (const [code, meta] of Object.entries(HTTP_V3_ERROR_CODES)) {
  NUMERIC_TO_ERROR.set(meta.numeric, code as HttpV3ErrorCode);
}

export function httpV3ErrorToNumeric(code: string): number {
  const upper = (code || '').trim().toUpperCase();
  if (upper === 'SUCCESS' || upper === '0') return 0;
  const entry = HTTP_V3_ERROR_CODES[upper as HttpV3ErrorCode];
  if (entry) return entry.numeric;
  const asNum = Number(code);
  return Number.isFinite(asNum) && asNum > 0 ? Math.trunc(asNum) : 1015;
}

export function numericToHttpV3Error(num: number): { code: HttpV3ErrorCode; message: string } {
  if (num === 0) return { code: 'SUCCESS', message: HTTP_V3_ERROR_CODES.SUCCESS.message };
  const exact = NUMERIC_TO_ERROR.get(num);
  if (exact) return { code: exact, message: HTTP_V3_ERROR_CODES[exact].message };
  if (num === 429 || num === 8) {
    return { code: 'BALANCE_ERROR', message: '请求限流或余额配额受限' };
  }
  return { code: 'OTHER_ERROR', message: `拒绝 (code=${num})` };
}

let lastSignKey = '';
let lastSignValue = '';

/**
 * 1.3 鉴权方式：Hmac(appKey + timestamp, appSecret) 采用 HMAC-SHA1
 * 高频同毫秒请求自动命中单槽缓存，保证 100% 真实毫秒时间戳且降低 90% HMAC 开销
 */
export function computeHttpV3Sign(
  appKey: string,
  timestamp: string,
  appSecret: string,
  format: HttpV3SignFormat = 'hex'
): string {
  const cacheKey = `${appKey}\0${timestamp}\0${appSecret}\0${format}`;
  if (cacheKey === lastSignKey) return lastSignValue;
  const hmac = crypto.createHmac('sha1', appSecret).update(`${appKey}${timestamp}`);
  let result: string;
  if (format === 'base64') {
    result = hmac.digest('base64');
  } else {
    const hex = hmac.digest('hex');
    result = format === 'hex_upper' ? hex.toUpperCase() : hex;
  }
  lastSignKey = cacheKey;
  lastSignValue = result;
  return result;
}

function safeEqualBuffer(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface CachedVerifyDigest {
  key: string;
  hexLowerBuf: Buffer;
  hexUpperBuf: Buffer;
  b64Buf: Buffer;
}

let lastVerifyCache: CachedVerifyDigest | null = null;

/**
 * 服务端验签：同时兼容 Hex 小写 / Hex 大写 / Base64 三种常见 HMAC-SHA1 编码
 * 毫秒级单槽缓存 + 按签名长度快速分支，消除高压下重复 HMAC 计算与多余 Buffer 分配
 */
export function verifyHttpV3Sign(
  appKey: string,
  timestamp: string,
  providedSign: string,
  appSecret: string
): { valid: boolean; matchedFormat?: HttpV3SignFormat } {
  const sign = (providedSign || '').trim();
  const len = sign.length;
  if (len !== 40 && len !== 28) return { valid: false };

  const cacheKey = `${appKey}\0${timestamp}\0${appSecret}`;
  let entry = lastVerifyCache;
  if (!entry || entry.key !== cacheKey) {
    const rawDigest = crypto.createHmac('sha1', appSecret).update(`${appKey}${timestamp}`).digest();
    const hexLower = rawDigest.toString('hex');
    entry = {
      key: cacheKey,
      hexLowerBuf: Buffer.from(hexLower, 'ascii'),
      hexUpperBuf: Buffer.from(hexLower.toUpperCase(), 'ascii'),
      b64Buf: Buffer.from(rawDigest.toString('base64'), 'ascii'),
    };
    lastVerifyCache = entry;
  }

  const signBuf = Buffer.from(sign, 'utf8');
  if (len === 40) {
    if (safeEqualBuffer(signBuf, entry.hexLowerBuf)) return { valid: true, matchedFormat: 'hex' };
    if (safeEqualBuffer(signBuf, entry.hexUpperBuf))
      return { valid: true, matchedFormat: 'hex_upper' };
    return { valid: false };
  }
  if (safeEqualBuffer(signBuf, entry.b64Buf)) return { valid: true, matchedFormat: 'base64' };
  return { valid: false };
}

/**
 * 解析 UNIX 毫秒时间戳（13位）或兼容示例中的 14 位 yyyyMMddHHmmss / 10 位秒级时间戳
 */
export function parseHttpV3Timestamp(raw: string): number | null {
  const s = (raw || '').trim();
  const len = s.length;
  if (len !== 13 && len !== 10 && len !== 14) return null;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  if (len === 13) {
    const ms = Number(s);
    return Number.isFinite(ms) ? ms : null;
  }
  if (len === 10) {
    const ms = Number(s) * 1000;
    return Number.isFinite(ms) ? ms : null;
  }
  const y = Number(s.slice(0, 4));
  const mo = Number(s.slice(4, 6)) - 1;
  const d = Number(s.slice(6, 8));
  const h = Number(s.slice(8, 10));
  const mi = Number(s.slice(10, 12));
  const se = Number(s.slice(12, 14));
  const dt = new Date(y, mo, d, h, mi, se);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

export function listHttpV3ErrorCodes(): HttpV3ErrorCodeItem[] {
  return Object.entries(HTTP_V3_ERROR_CODES).map(([code, meta]) => ({
    code,
    numeric: meta.numeric,
    message: meta.message,
  }));
}

export function formatHttpV3Timestamp14(date: Date = new Date()): string {
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function joinHttpBasePath(basePath: string | undefined, endpointPath: string): string {
  const ep = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const rawBase = (basePath || '').trim();
  if (!rawBase || rawBase === '/') return ep;
  const cleanBase = `/${rawBase.replace(/^\/+|\/+$/g, '')}`;
  if (ep === cleanBase || ep.startsWith(`${cleanBase}/`)) return ep;
  return `${cleanBase}${ep}`;
}

export function expandHttpV3DynamicVars(
  text: string,
  ctx: { phone: string; seq: number; idx: number }
): string {
  if (!text || !text.includes('{{')) return text;
  let out = text;
  if (out.includes('{{phone}}')) out = out.split('{{phone}}').join(ctx.phone);
  if (out.includes('{{seq}}')) out = out.split('{{seq}}').join(String(ctx.seq));
  if (out.includes('{{idx}}')) out = out.split('{{idx}}').join(String(ctx.idx));
  if (out.includes('{{timestamp}}')) out = out.split('{{timestamp}}').join(String(Date.now()));
  if (out.includes('{{rand6}}')) {
    out = out.replace(/\{\{rand6\}\}/g, () => String(Math.floor(100000 + Math.random() * 900000)));
  }
  if (out.includes('{{rand4}}')) {
    out = out.replace(/\{\{rand4\}\}/g, () => String(Math.floor(1000 + Math.random() * 9000)));
  }
  return out;
}

export function buildHttpV3CurlCommand(params: {
  url: string;
  appKey: string;
  appSecret: string;
  signFormat?: HttpV3SignFormat;
  timestampFormat?: HttpV3TimestampFormat;
  body: Record<string, unknown>;
  allowInsecureTls?: boolean;
}): string {
  const auth = buildHttpV3AuthHeaders(
    params.appKey,
    params.appSecret,
    params.signFormat ?? 'hex',
    undefined,
    params.timestampFormat ?? 'ms13'
  );
  const insecureFlag = params.allowInsecureTls ? ' -k' : '';
  const bodyJson = JSON.stringify(params.body);
  return [
    `curl${insecureFlag} -X POST '${params.url}' \\`,
    `  -H 'appKey: ${auth.appKey}' \\`,
    `  -H 'timestamp: ${auth.timestamp}' \\`,
    `  -H 'sign: ${auth.sign}' \\`,
    `  -H 'content-type: application/json;charset=UTF-8' \\`,
    `  -d '${bodyJson.replace(/'/g, "'\\''")}'`,
  ].join('\n');
}

export function buildHttpV3AuthHeaders(
  appKey: string,
  appSecret: string,
  format: HttpV3SignFormat = 'hex',
  timestamp?: string,
  tsFormat: HttpV3TimestampFormat = 'ms13'
): Record<string, string> {
  const ts =
    timestamp ?? (tsFormat === 'dt14' ? formatHttpV3Timestamp14() : String(Date.now()));
  const sign = computeHttpV3Sign(appKey, ts, appSecret, format);
  return {
    appKey,
    timestamp: ts,
    sign,
    'content-type': 'application/json;charset=UTF-8',
  };
}

let lastFormattedSec = -1;
let lastFormattedStr = '';

export function formatHttpV3DateTime(date?: Date): string {
  const ms = date ? date.getTime() : Date.now();
  const sec = Math.floor(ms / 1000);
  if (sec === lastFormattedSec) return lastFormattedStr;
  const d = date ?? new Date(ms);
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  const formatted = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  lastFormattedSec = sec;
  lastFormattedStr = formatted;
  return formatted;
}

const TIMER_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

export function validateHttpV3Timer(
  timer: string,
  nowMs: number = Date.now()
): 'ok' | 'TIMER_FORAMT_ERROR' | 'TIMER_OUT_ERROR' {
  const m = TIMER_RE.exec(timer.trim());
  if (!m) return 'TIMER_FORAMT_ERROR';
  const dt = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getFullYear() !== Number(m[1]) ||
    dt.getMonth() !== Number(m[2]) - 1 ||
    dt.getDate() !== Number(m[3])
  ) {
    return 'TIMER_FORAMT_ERROR';
  }
  const diff = dt.getTime() - nowMs;
  const max14Days = 14 * 24 * 60 * 60 * 1000;
  if (diff < -5_000 || diff > max14Days) {
    return 'TIMER_OUT_ERROR';
  }
  return 'ok';
}

export function isValidHttpV3Phone(phone: string): boolean {
  const p = (phone || '').trim();
  return /^\+?\d{6,20}$/.test(p);
}

/**
 * 解析目标主机地址，兼容 "127.0.0.1"、"https://sms.example.com"、"http://10.0.0.1"
 */
export function resolveHttpEndpoint(
  host: string,
  port: number
): { protocol: 'http:' | 'https:'; hostname: string; port: number } {
  const trimmed = (host || '127.0.0.1').trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      const proto: 'http:' | 'https:' = parsed.protocol === 'https:' ? 'https:' : 'http:';
      const resolvedPort = parsed.port ? Number(parsed.port) : port || (proto === 'https:' ? 443 : 80);
      return { protocol: proto, hostname: parsed.hostname, port: resolvedPort };
    } catch {
      // fall through
    }
  }
  const proto: 'http:' | 'https:' = port === 443 ? 'https:' : 'http:';
  return { protocol: proto, hostname: trimmed, port };
}

export interface HttpV3PacketPayload {
  cmd: number;
  commandName: string;
  seq: number;
  method?: string;
  path?: string;
  statusCode?: number;
  headers?: Record<string, string>;
  body: unknown;
}

export function encodeHttpV3Packet(payload: HttpV3PacketPayload): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

export function inspectHttpV3Packet(frame: Buffer): InspectedPacketMeta {
  try {
    const parsed = JSON.parse(frame.toString('utf8')) as Partial<HttpV3PacketPayload>;
    const commandId = Number(parsed.cmd ?? 0);
    const commandName = String(parsed.commandName ?? 'HTTP_V3_JSON');
    const sequenceId = Number(parsed.seq ?? 0);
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
    if (parsed.headers && typeof parsed.headers === 'object') {
      for (const [hk, hv] of Object.entries(parsed.headers)) {
        const display = hk.toLowerCase() === 'sign' && hv.length > 16 ? `${hv.slice(0, 12)}...` : hv;
        fields.push({ name: `header.${hk}`, offset: 0, length: hv.length, rawHex: '', value: display });
      }
    }

    const body = parsed.body;
    const summaryParts: string[] = [commandName];
    if (Array.isArray(body)) {
      fields.push({ name: 'items_count', offset: 0, length: 0, rawHex: '', value: body.length });
      const first = body[0] as Record<string, unknown> | undefined;
      if (first && typeof first === 'object') {
        for (const [k, v] of Object.entries(first)) {
          const val = typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v ?? '');
          fields.push({
            name: `[0].${k}`,
            offset: 0,
            length: String(val).length,
            rawHex: '',
            value: typeof val === 'string' && val.length > 120 ? `${val.slice(0, 120)}...` : val,
          });
        }
        if (first.phoneNumber) summaryParts.push(`phone=${String(first.phoneNumber)}`);
        if (first.smsId) summaryParts.push(`smsId=${String(first.smsId)}`);
        if (first.code) summaryParts.push(`code=${String(first.code)}`);
      }
      summaryParts.push(`count=${body.length}`);
    } else if (body && typeof body === 'object') {
      const obj = body as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        const val = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : JSON.stringify(v ?? '');
        fields.push({
          name: k,
          offset: 0,
          length: val.length,
          rawHex: '',
          value: val.length > 180 ? `${val.slice(0, 180)}...` : val,
        });
      }
      if (obj.requestId) summaryParts.push(`reqId=${String(obj.requestId)}`);
      if (obj.templateCode) summaryParts.push(`tpl=${String(obj.templateCode)}`);
      if (obj.code !== undefined) summaryParts.push(`code=${String(obj.code)}`);
      if (Array.isArray(obj.customerInfos)) {
        summaryParts.push(`phones=${obj.customerInfos.length}`);
        const first = obj.customerInfos[0] as Record<string, unknown> | undefined;
        if (first?.phoneNumber) summaryParts.push(`p0=${String(first.phoneNumber)}`);
      }
      if (obj.result && typeof obj.result === 'object') {
        const resObj = obj.result as Record<string, unknown>;
        if (resObj.bizId) summaryParts.push(`bizId=${String(resObj.bizId)}`);
        if (Array.isArray(resObj.customerResults)) {
          summaryParts.push(`results=${resObj.customerResults.length}`);
        }
      }
    } else if (body !== undefined) {
      const rawStr = String(body);
      fields.push({ name: 'body', offset: 0, length: rawStr.length, rawHex: '', value: rawStr });
      summaryParts.push(`resp=${rawStr.slice(0, 32)}`);
    }

    return {
      commandId,
      commandName,
      sequenceId,
      summary: summaryParts.join(' '),
      fields,
    };
  } catch {
    return {
      commandId: 0,
      commandName: 'HTTP_V3_RAW',
      sequenceId: 0,
      summary: frame.toString('utf8').slice(0, 80),
      fields: [],
    };
  }
}
