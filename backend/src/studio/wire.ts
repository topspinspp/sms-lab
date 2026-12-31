import { z } from 'zod';
const fields = (keys: string[]) =>
  z
    .record(z.string().regex(/^[a-zA-Z][\w-]{0,48}$/))
    .default({})
    .refine((map) => {
      const names = keys.map((k) => map[k] ?? k);
      return (
        Object.keys(map).every((k) => keys.includes(k)) &&
        !names.some((k) => k in Object.prototype) &&
        new Set(names).size === names.length
      );
    }, '未知字段或重复的目标字段');
export const profile = z.object({
  request: fields([
    'account',
    'password',
    'spId',
    'serviceId',
    'phone',
    'phones',
    'content',
    'msgFmt',
    'tpUdhi',
    'pkTotal',
    'pkNumber',
    'payloadHex',
    'callbackUrl',
  ]),
  response: fields(['code', 'message', 'msgId']),
  callback: fields([
    'type',
    'msgId',
    'stat',
    'phone',
    'srcPhone',
    'spId',
    'destId',
    'content',
    'msgFmt',
    'errCode',
  ]),
  ack: z.string().min(1).max(100).default('{"ok":true}'),
  success: z.string().min(1).max(24).default('0'),
  skipAuth: z.boolean().default(false),
  format: z.enum(['json', 'form']).default('json'),
});
export function translate(body: Record<string, unknown>, map?: Record<string, string>, inbound = false) {
  if (!map) return body;
  const m = inbound ? Object.fromEntries(Object.entries(map).map(([a, b]) => [b, a])) : map;
  return Object.fromEntries(
    Object.entries(body)
      .filter(([k]) => !inbound || !Object.hasOwn(map, k) || Object.hasOwn(m, k))
      .map(([k, v]) => [Object.hasOwn(m, k) ? m[k] : k, v]),
  );
}
export function encodeForm(obj: Record<string, unknown>) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(obj))
    if (v != null) for (const x of Array.isArray(v) ? v : [v]) form.append(k, String(x));
  return form.toString();
}
