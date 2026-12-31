import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { receiptPhone } from '../engine/receipt-events.js';

import type { TestRunRecord } from '@sms-lab/shared';

const str = z.string().max(128).default('');
const units = z
  .string()
  .regex(/^\d{1,6}$/)
  .or(z.literal(''))
  .default('');
const item = z.object({
  channelId: z.string().min(1),
  messageId: z.string().min(1).max(180),
  phone: z.string().regex(/^\+?\d{5,22}$/),
  carrierId: str,
  rawStatus: str,
  expectedStatus: str,
  expectedRoute: str,
  actualRoute: str,
  expectedContent: z.string().max(16000).default(''),
  actualContent: z.string().max(16000).default(''),
  expectedUnits: units,
  price: units,
  charged: units,
  submittedAt: str,
  forwardedAt: str,
});
const hash = (s: string) => (s ? createHash('sha256').update(s).digest('hex') : '');
export function putEvidence(db: DatabaseSync, run: TestRunRecord, input: unknown, rules: unknown = []) {
  const conversions = z
    .array(z.object({ channelId: z.string().min(1), raw: nameField(), expected: nameField() }))
    .max(500)
    .parse(rules);
  function nameField() {
    return z.string().trim().min(1).max(128);
  }
  const map = new Map(conversions.map((c) => [JSON.stringify([c.channelId, c.raw]), c.expected]));
  if (map.size !== conversions.length) throw Error('重复的通道状态转换规则');
  const rows = z.array(item).min(1).max(50000).parse(input);
  const put = db.prepare(
    'INSERT INTO lab_proof VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET payload=excluded.payload',
  );
  const seen = new Set<string>();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const a of rows) {
      if (!run.config.channelIds.includes(a.channelId)) throw Error('核对通道不属于该任务');
      a.phone = receiptPhone(a.phone);
      a.expectedStatus = a.expectedStatus || map.get(JSON.stringify([a.channelId, a.rawStatus])) || '';
      const key = JSON.stringify([a.channelId, a.messageId, a.phone]);
      if (seen.has(key)) throw Error('清单内业务键重复，请先消除歧义');
      seen.add(key);
      a.expectedContent = hash(a.expectedContent);
      a.actualContent = hash(a.actualContent);
      put.run(run.id, a.channelId, a.messageId, a.phone, JSON.stringify(a));
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { saved: rows.length };
}
export type Review = ReturnType<typeof review>;
export function review(db: DatabaseSync, id: string, query = '', diffOnly = false, offset = 0) {
  const out = {
    total: 0,
    matched: 0,
    missing: 0,
    differences: 0,
    status: 0,
    billing: 0,
    route: 0,
    content: 0,
    fees: 0,
    delta: 0,
    local: 0,
    unlisted: 0,
    filtered: 0,
    rows: [] as Record<string, string>[],
  };
  const statement = db.prepare(`
 SELECT d.channelId channel,d.messageId mid,d.phone number,e.payload,d.protocol,d.firstAt,d.lastAt,d.status,d.cost,d.hits,d.corrections,d.pendingId
 FROM delivery_receipts d LEFT JOIN lab_proof e USING(runId,channelId,messageId,phone) WHERE d.runId=?
 UNION ALL SELECT e.channelId,e.messageId,e.phone,e.payload,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL
 FROM lab_proof e WHERE e.runId=? AND NOT EXISTS(SELECT 1 FROM delivery_receipts d WHERE d.runId=e.runId AND d.channelId=e.channelId AND d.messageId=e.messageId AND d.phone=e.phone)
 ORDER BY channel,mid,number`);
  for (const r of statement.iterate(id, id)) {
    const a = r.payload ? (JSON.parse(String(r.payload)) as z.infer<typeof item>) : undefined;
    const issues: string[] = [];
    if (r.protocol) out.local++;
    if (!a) out.unlisted++;
    else {
      out.total++;
      if (!r.protocol) out.missing++;
      else {
        out.matched++;
        if (!r.hits) issues.push('未回执');
        if (r.pendingId) issues.push('待裁决');
        if (a.expectedStatus && r.hits) {
          out.status++;
          if (a.expectedStatus !== r.status) issues.push('状态');
        }
        if (a.expectedUnits !== '' && r.cost != null) {
          out.billing++;
          if (Number(a.expectedUnits) !== r.cost) issues.push('计费单位');
        }
      }
      for (const k of ['Route', 'Content'] as const) {
        const expected = a[`expected${k}`],
          actual = a[`actual${k}`];
        if (expected && actual) {
          if (k === 'Route') out.route++;
          else out.content++;
          if (expected !== actual) issues.push(k === 'Route' ? '路由' : '内容');
        }
      }
      if (a.expectedUnits && a.price && a.charged) {
        out.fees++;
        const d = Number(a.charged) - Number(a.expectedUnits) * Number(a.price);
        if (!Number.isSafeInteger(out.delta + d)) throw Error('金额超出精度范围');
        out.delta += d;
        if (d) issues.push('金额');
      }
      if (issues.length) out.differences++;
    }
    if (diffOnly && !issues.length && r.protocol) continue;
    if (query && ![r.mid, r.number, a?.carrierId, r.status].some((s) => String(s ?? '').includes(query)))
      continue;
    if (out.filtered++ < offset || out.rows.length >= 200) continue;
    const s = (x: unknown) => String(x ?? '');
    out.rows.push({
      channelId: s(r.channel),
      messageId: s(r.mid),
      phone: s(r.number).replace(/^(.{2}).+(.{3})$/, '$1****$2'),
      carrierId: a?.carrierId || '',
      submit: a?.submittedAt || '',
      forward: a?.forwardedAt || '',
      raw: a?.rawStatus || '',
      expected: a?.expectedStatus || '',
      actual: s(r.status),
      first: s(r.firstAt),
      last: s(r.lastAt),
      hits: s(r.hits),
      corrections: s(r.corrections),
      units: s(r.cost),
      result: !r.protocol ? '无本地记录' : !a ? '无清单' : issues.join('/') || '无已知差异',
    });
  }
  return out;
}
