import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outcomes, type MetricsSnapshot, type TestRunRecord } from '@sms-lab/shared';
import { managementAccess } from '../index.js';
import { rankedErrors } from '../studio/outcomes.js';
import { dossier, options } from '../studio/model.js';
import type { Review } from '../studio/review.js';

const none: Review = {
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
  rows: [],
};
const tech = {
  totalPduSent: 3000,
  totalPduSuccess: 1117,
  totalPduFailed: 1883,
  totalSubmittedPhones: 3000,
  totalReturnedSmsIds: 1117,
  totalReportsReceived: 1119,
  totalReportsUnique: 1117,
  totalReportsDuplicate: 2,
  totalReportsDelivered: 1117,
  totalReportsFailed: 0,
  totalBilledCost: 1117,
  pendingReports: 0,
  elapsedMs: 310000,
  pduTps: 10,
  reportTps: 4,
  submitLatency: { count: 1117, p99: 1023 },
  errorCodes: { 'http_techown:NET_ERR': 1883 },
} as unknown as MetricsSnapshot;
function report(s: MetricsSnapshot, samples: MetricsSnapshot[], opts: unknown = {}) {
  const run = {
    id: 'run-1798517912209-59724d',
    status: 'completed',
    startedAt: '2026-12-29T01:00:00Z',
    finishedAt: '2026-12-29T01:05:10Z',
    config: { channelIds: ['ch'], scenarios: [], enableReportTracking: true },
    summary: s,
  } as unknown as TestRunRecord;
  return dossier({ run, snapshots: samples }, options.parse(opts), none);
}

test('Techown 回收率 100% 不替代端到端 37.23%，验收按未舍入值计算', () => {
  const d = report(tech, [tech], { minReceipt: 100, minEndToEnd: 37.234 });
  assert.equal(d.verdict, '存在偏差');
  assert.equal(report(tech, [tech], { minEndToEnd: 37.233 }).verdict, '约定项达标');
  const blocks = d.pages.flatMap((p) => p.blocks);
  const matrix = blocks.find((b) => b.kind === 'table' && b.title === '验收矩阵');
  assert.ok(matrix?.kind === 'table');
  assert.deepEqual(
    matrix.rows.find((r) => r[0] === '回执回收率'),
    ['回执回收率', '>= 100%', '100%', '达标'],
  );
  assert.deepEqual(
    matrix.rows.find((r) => r[0] === '端到端成功率'),
    ['端到端成功率', '>= 37.234%', '37.233%', '未达标'],
  );
  const funnel = blocks.find((b) => b.kind === 'funnel');
  assert.deepEqual(
    funnel?.stages.map((r) => r.count),
    ['3,000', '1,117', '1,117', '1,117'],
  );
  assert.equal(funnel?.stages.at(-1)?.share, '37.23%');
  assert.match(JSON.stringify(d), /http_techown:NET_ERR/);
  assert.throws(() => options.parse({ minEndToEnd: 101 }));
});

test('批量提交按号码人次计，不混用请求数、计费、回执总数或送达率', () => {
  const batch = {
    ...tech,
    totalPduSent: 2,
    totalPduSuccess: 2,
    totalSubmittedPhones: 20,
    totalReturnedSmsIds: 18,
    totalReportsReceived: 19,
    totalReportsUnique: 15,
    totalReportsDelivered: 12,
    totalReportsFailed: 3,
  };
  const rates = outcomes(batch, true);
  assert.equal(rates.end, 60);
  assert.equal(rates.delivery, 80);
  assert.equal(rates.recovery, (100 * 15) / 18);
  assert.equal(outcomes({ ...batch, totalSubmittedPhones: undefined }, true).end, undefined);
  assert.equal(outcomes({ ...batch, totalReturnedSmsIds: 10 }, true).mismatch, true);
  assert.equal(outcomes({ ...batch, totalReturnedSmsIds: 10 }, true).recovery, undefined);
  const zero = { ...tech, totalReportsReceived: 0, totalReportsUnique: 0, totalReportsDelivered: 0 };
  assert.equal(outcomes(zero, false).end, undefined);
  assert.equal(outcomes(zero, true).end, 0);
  assert.equal(outcomes(zero, true).delivery, undefined);
  assert.equal(outcomes({ ...zero, totalSubmittedPhones: 0, totalReturnedSmsIds: 0 }, true).end, undefined);
});

test('Plain 迟到补记对比持久化结束快照，不回填时延、波形和计费', () => {
  const plain = {
    ...tech,
    totalSubmittedPhones: 20605,
    totalPduSent: 20605,
    totalPduSuccess: 20578,
    totalPduFailed: 27,
    totalReportsReceived: 20582,
    totalReportsDuplicate: 4,
    totalReturnedSmsIds: 20578,
    totalReportsUnique: 20578,
    totalReportsDelivered: 20578,
    totalBilledCost: 20578,
    lateReports: 20578,
    errorCodes: { 'http_plain:NET_ERR': 27 },
  };
  const last = {
    ...plain,
    totalReportsReceived: 0,
    totalReportsUnique: 0,
    totalReportsDelivered: 0,
    totalReportsDuplicate: 0,
    lateReports: 0,
    totalBilledCost: 0,
    pendingReports: 20578,
    reportTps: 0,
  };
  const before = structuredClone([plain, last]);
  const d = report(plain, [last]);
  const t = d.pages
    .flatMap((p) => p.blocks)
    .find((b) => b.kind === 'table' && b.title === '运行快照与导出汇总');
  assert.ok(t?.kind === 'table');
  assert.deepEqual(t.rows[1], ['去重回执', '0', '20,578', '+20,578']);
  assert.deepEqual(t.rows[4], ['待回执', '20,578', '0', '-20,578']);
  assert.deepEqual(t.rows[6], ['计费单位', '0', '20,578', '+20,578']);
  assert.match(JSON.stringify(d), /99.87%/);
  assert.match(JSON.stringify(d), /http_plain:NET_ERR/);
  assert.match(JSON.stringify(d), /无时延样本/);
  assert.deepEqual([plain, last], before);
  const partial = report(plain, [{ ...last, elapsedMs: 1 }]);
  assert.match(JSON.stringify(partial), /末次采样未覆盖结束时点/);
  assert.notEqual(d.id, report(plain, [{ ...last, pendingReports: 1 }]).id);
});

test('缺历史采样、未导入清单与未追踪分母不能作通过证据', () => {
  const d = report({ ...tech, totalSubmittedPhones: undefined }, [], { minEndToEnd: 0 });
  assert.equal(d.verdict, '待核验');
  const text = JSON.stringify(d);
  for (const name of ['无快照', '缺证', '服务器资源', '网络分段', '外部清单', '未导入外部核对清单'])
    assert.ok(text.includes(name));
  assert.doesNotMatch(text, /NaN|Infinity|undefined|存在差异/);
});

test('协议前缀及标准状态码保留，非标准原始报错先脱敏合并再排名', () => {
  const rows = rankedErrors({
    'http_plain:NET_ERR': 27,
    'HTTP_PLAIN:NET_ERR': 1,
    'http_techown:RPT_SF:0122': 20,
    'http_plain:13800138000': 6,
    'unknown:TOKEN': 7,
    'http_gw:password=test': 10,
    'cmpp2:TIMEOUT': 4,
    'http_v3:HTTP_503': 2,
  });
  assert.deepEqual(
    rows.map((r) => r.slice(0, 2)),
    [
      ['http_plain:NET_ERR', '28'],
      ['其他', '23'],
      ['http_techown:RPT_SF:0122', '20'],
      ['cmpp2:TIMEOUT', '4'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(rows), /13800138000|TOKEN|password/);
  assert.match(rows[2][2], /状态转换/);
});

test('无管理口令时只允许回环，文件口令优先级与错误处理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-access-'));
  const file = join(dir, 'admin.token'),
    opts = { dbPath: join(dir, 'test.db') };
  try {
    assert.equal(managementAccess(opts, {}).host, '127.0.0.1');
    assert.throws(() => managementAccess(opts, { SMS_LAB_ADMIN_HOST: '0.0.0.0' }));
    assert.throws(() => managementAccess(opts, { SMS_LAB_AUTH_TOKEN_FILE: file }));
    writeFileSync(file, '    ');
    assert.throws(() => managementAccess(opts, {}));
    writeFileSync(file, 'local-file-token\r\n');
    assert.deepEqual(managementAccess(opts, {}), { token: 'local-file-token', host: '0.0.0.0' });
    assert.equal(managementAccess(opts, { SMS_LAB_AUTH_TOKEN: 'env-token' }).token, 'env-token');
    assert.equal(
      managementAccess({ dbPath: ':memory:' }, { SMS_LAB_AUTH_TOKEN_FILE: file }).token,
      'local-file-token',
    );
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});
