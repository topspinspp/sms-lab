import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dataset, type TestRunRecord } from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import { capacityStep } from '../studio/scheduler.js';
import { profile, translate, encodeForm } from '../studio/wire.js';
import { drill } from '../studio/drill.js';
import { review, putEvidence } from '../studio/review.js';
import { dossier, options } from '../studio/model.js';
import { merge } from '../studio/network.js';

test('可复现号码池 / HTTP 双向映射及冲突保护', () => {
  const rows = dataset(1, 4, '1380013', '{n}-{code}');
  assert.deepEqual(dataset(1, 4, '1380013', '{n}-{code}'), rows);
  assert.equal(new Set(rows.map((r) => r.phone)).size, 4);
  assert.throws(() => dataset(0, 50001, '123', 'x'));
  const p = profile.parse({
    format: 'form',
    request: { phone: 'mobile', account: 'user' },
    response: { code: 'result' },
  });
  const input = { account: 'demo', phone: '123', content: 'A+ B' };
  assert.deepEqual(translate(translate(input, p.request), p.request, true), input);
  assert.equal(encodeForm(translate(input, p.request)), 'user=demo&mobile=123&content=A%2B+B');
  assert.throws(() => profile.parse({ request: { phone: 'account' } }));
  assert.throws(() => profile.parse({ callback: { stat: 'constructor' } }));
});
test('四策略故障演练调用真实回执库，乱序不倒退且不重复计费', () => {
  for (const [p, expected] of [
    ['latest', 'REJECTD'],
    ['first', 'FAIL'],
    ['success', 'DELIVRD'],
    ['manual', 'FAIL'],
  ] as const) {
    const rows = drill(p);
    assert.equal(rows[4].status, expected);
    assert.equal(rows[4].cost, 1);
    assert.equal(rows[4].hits, 5);
    assert.equal(rows[3].status, rows[2].status);
    assert.equal(rows[1].conflicts, 0);
  }
});
test('自动容量倍增、二分、复测和分段指标合并', () => {
  const job = { good: 0, bad: 201, qps: 10, verify: false, options: { high: 200 } } as Parameters<
    typeof capacityStep
  >[0];
  for (let i = 0; i < 20 && !job.verify; i++) capacityStep(job, job.qps <= 77);
  assert.equal(job.qps, 77);
  assert.match(capacityStep(job, true), /77/);
  assert.match(capacityStep(job, false), /未确认/);
  const sample = { count: 2, reuse: 1, errors: 0, stages: { TCP: [8, 1] as [number, number] } };
  assert.deepEqual(merge([sample, sample]).stages.TCP, [16, 2]);
});
test('工作台权限、配置版本、计划调度、任务核验与报告一致性', async () => {
  const admin = randomUUID();
  const app = await createSmsLabApp({
    dbPath: ':memory:',
    port: 0,
    authToken: admin,
    mockHost: '127.0.0.1',
    basePortOffset: 35400,
    sgipCallbackPort: 46401,
  });
  const { db } = app;
  const api = async (path: string, data: unknown = {}, token = admin) =>
    fetch('http://127.0.0.1:' + app.port + '/api/' + path, {
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      method: 'POST',
      body: JSON.stringify(data),
    });
  const call = async (action: string, data: unknown = {}, token = admin) => {
    const r = await api('studio/' + action, data, token);
    const v = await r.json();
    assert.equal(r.status, 200, JSON.stringify(v).slice(0, 150));
    return v;
  };
  try {
    const ch = db.getChannel('ch-mock-cmpp2')!;
    db.upsertChannel({ ...ch, port: ch.port + 35400 });
    const channel = ch.id;
    const { id: project } = await call('project', {
      name: '客户一',
      environment: '验收环境',
      channels: [channel],
    });
    const { key } = await call('user', { project, name: '审阅', role: 'viewer' });
    const state = await call('state', {}, key);
    assert.equal(state.channels.length, 1);
    assert.equal(state.users, undefined);
    assert.equal((await api('plans', {}, key)).status, 401);
    assert.equal((await api('studio/schedule', {}, key)).status, 403);
    const { key: agent } = await call('user', { project, name: '监控', role: 'agent' });
    assert.equal((await api('studio/state', {}, agent)).status, 403);
    assert.equal((await api('studio/metrics', { channel: 'out' }, agent)).status, 403);
    await call('metrics', { channel, cpu: 71, memory: 23, disk: 49 }, agent);
    const c = (await call('state')).channels.find((x: { id: string }) => x.id === channel);
    await call('version', {
      channel,
      updatedAt: c.updatedAt,
      comment: '首次',
      config: { ...c.config, receiptPolicy: 'first' },
    });
    assert.equal(db.getChannel(channel)?.receiptPolicy, 'first');
    const versions = (await call('state')).versions;
    await call('version', {
      channel,
      updatedAt: db.getChannel(channel)?.updatedAt,
      comment: '回退',
      restore: versions[1].id,
    });
    assert.equal(db.getChannel(channel)?.receiptPolicy, 'latest');
    const plan = await api('plans', {
      name: '容量验证',
      config: {
        channelIds: [channel],
        loadMode: 'fixed_count',
        totalMessages: 4,
        targetQps: 10,
        drainTimeoutSec: 1,
        scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
      },
    });
    const p = await plan.json();
    const { ids } = await call('schedule', { plans: [p.id], start: Date.now() + 50000 });
    await call('cancel', { id: ids[0] });
    const next = await call('schedule', { plans: [p.id] });
    let job;
    for (let i = 0; i < 80; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      job = (await call('state')).jobs.find((x: { id: string }) => x.id === next.ids[0]);
      if (!['等待', '执行中', '启动中'].includes(job.state)) break;
    }
    assert.equal(job.state, '完成');
    const run = job.results[0].id;
    const opts = { minRate: 90, client: '示例', project: '验收' };
    const d = await call('preview', { run, options: opts }, key);
    assert.equal(d.verdict, '约定项达标');
    const docRequest = { run, options: opts, expected: d.id };
    assert.equal((await api('studio/freeze', docRequest, key)).status, 403);
    await call('freeze', docRequest);
    assert.equal((await call('archives', { run }))[0].created, d.date);
    const noMo = await call('preview', { run, options: { ...opts, minMo: 95 } });
    assert.equal(noMo.verdict, '待核验');
    assert.ok(!JSON.stringify(d).includes(ch.password));
    assert.throws(() => options.parse({ client: '13800138000' }));
    for (const [type, magic] of [
      ['pdf', '%PDF'],
      ['docx', 'PK'],
    ]) {
      const r = await api('studio/' + type, { run, options: opts, expected: d.id }, key);
      assert.equal(r.status, 200);
      assert.equal(
        Buffer.from(await r.arrayBuffer())
          .subarray(0, magic.length)
          .toString(),
        magic,
      );
    }
    const a = {
      phone: '13800138000',
      channelId: channel,
      messageId: 'unit',
      expectedStatus: 'SF:0122',
      actualRoute: 'B',
      expectedRoute: 'B',
      expectedContent: '敏感短信',
      actualContent: '敏感短信',
      expectedUnits: '1',
      price: '300',
      charged: '300',
    };
    const detail = db.getTestRunDetail(run)!;
    const sql = db.studioConnection;
    sql
      .prepare(
        'INSERT INTO delivery_receipts(channelId,protocol,messageId,phone,runId,status,cost,hits) VALUES(?,?,?,?,?,?,1,2)',
      )
      .run(channel, ch.protocol, a.messageId, a.phone, run, 'SF:0122');
    assert.throws(() => putEvidence(sql, detail.run, [a, a]));
    assert.equal(review(sql, run).total, 0);
    await call('evidence', { run, rows: [a] });
    assert.equal(
      String(sql.prepare('SELECT payload FROM lab_proof').get()?.payload).includes(a.actualContent),
      false,
    );
    const clean = review(sql, run);
    assert.equal(clean.differences, 0);
    assert.equal(clean.billing, 1);
    await call('evidence', { run, rows: [{ ...a, charged: '600', actualContent: '变更' }] });
    const diff = review(sql, run);
    assert.equal(diff.differences, 1);
    assert.equal(diff.delta, 300);
    assert.equal((await api('studio/pdf', { run, archive: d.id })).status, 200);
    assert.equal((await api('studio/pdf', { run, archive: d.id }, key)).status, 403);
    assert.equal((await api('studio/pdf', { run, options: opts, expected: d.id })).status, 409);
    const empty = structuredClone(detail);
    empty.run.summary!.totalPduSent = 0;
    assert.equal(dossier(empty, options.parse(opts), clean).verdict, '未完成验收');
    const fake = {
      ...detail.run,
      config: { ...detail.run.config, channelIds: [channel, 'other'] },
    } as TestRunRecord;
    sql.prepare('UPDATE test_runs SET config_json=? WHERE id=?').run(JSON.stringify(fake.config), run);
    assert.equal((await call('state', {}, key)).runs.length, 0);
    assert.equal((await api('studio/preview', { run }, key)).status, 400);
    await call('revoke', { id: (await call('state')).users[0].id });
    assert.equal((await api('studio/state', {}, key)).status, 401);
  } finally {
    await app.shutdown();
  }
});
