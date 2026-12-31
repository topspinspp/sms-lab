import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { dispatchTarget, type LoadTestConfig, type TestRunRecord } from '@sms-lab/shared';
import type { SmsLabDatabase } from '../db/database.js';
import type { LoadRunner } from '../engine/load-runner.js';
import type { MockManager } from '../mock/mock-manager.js';
export type Context = {
  db: SmsLabDatabase;
  loadRunner: LoadRunner;
  mockManager: MockManager;
  parse: (v: unknown) => LoadTestConfig;
};
const input = z.object({
  plans: z.array(z.string().min(1)).min(1).max(20),
  start: z.number().int().default(0),
  repeat: z.number().int().min(1).max(20).default(1),
  wait: z.number().int().min(1).max(86400).default(5),
  failure: z.enum(['stop', 'skip', 'retry']).default('stop'),
  split: z.boolean().default(false),
  capacity: z.boolean().default(false),
  low: z.number().int().min(1).max(100000).default(10),
  high: z.number().int().min(1).max(100000).default(200),
  seconds: z.number().int().min(3).max(3600).default(60),
  rate: z.number().min(0).max(100).default(99),
  p99: z.number().positive().default(500),
  confirm: z.string().default(''),
});
type Job = {
  id: string;
  options: z.infer<typeof input>;
  owner: string;
  index: number;
  due: number;
  state: string;
  hash: string;
  channels: string[];
  qps: number;
  good: number;
  bad: number;
  verify: boolean;
  retry: boolean;
  run?: string;
  results: { id: string; passed: boolean; qps: number; actual: number }[];
};
export function capacityStep(j: Pick<Job, 'bad' | 'good' | 'verify' | 'qps' | 'options'>, ok: boolean) {
  if (j.verify) return ok ? '复测通过，稳定下限 ' + j.qps + ' QPS' : '复测未达标，容量未确认';
  if (ok) j.good = j.qps;
  else j.bad = j.qps;
  if (!j.good) return '起始档未达标';
  if (j.good === j.options.high || j.bad - j.good <= 1) {
    j.verify = true;
    j.qps = j.good;
  } else
    j.qps = j.bad <= j.options.high ? Math.floor((j.good + j.bad) / 2) : Math.min(j.options.high, j.good * 2);
  return '';
}
export function scheduler(ctx: Context) {
  const { db, loadRunner: runner, mockManager } = ctx,
    sql = db.studioConnection;
  const jobs = new Map<string, Job>();
  const save = (j: Job) => {
    sql.prepare('INSERT OR REPLACE INTO lab_jobs VALUES(?,?,?)').run(j.id, Date.now(), JSON.stringify(j));
  };
  for (const r of sql
    .prepare("SELECT data FROM lab_jobs WHERE json_extract(data,'$.state') IN ('等待','执行中','启动中')")
    .all()) {
    const j: Job = JSON.parse(String(r.data));
    j.state = '服务重启，已中止';
    save(j);
  }
  function prepare(o: Job['options']) {
    const plans = o.plans.map((id) => ctx.parse(db.getPlan(id)?.config));
    const channels = [...new Set(plans.flatMap((p) => p.channelIds))];
    const targets = channels.map((id) => {
      const c = db.getChannel(id);
      if (!c || c.enabled === false) throw Error('计划引用了未启用的通道');
      return dispatchTarget(c, mockManager.getStatuses());
    });
    const external = targets
      .filter((t) => !t.local)
      .map((t) => t.host + ':' + t.port)
      .join(',');
    const hash = createHash('sha256')
      .update(JSON.stringify([plans, targets]))
      .digest('hex');
    return { plans, channels, external, hash };
  }
  function create(value: unknown, owner: string) {
    const o = input.parse(value),
      { plans, channels, external, hash } = prepare(o);
    if (external && o.confirm !== external) throw Error('请先逐项核对并输入目标 ' + external);
    if (o.start > Date.now() + 86400000) throw Error('仅接受未来 24 小时内启动的任务');
    if (o.capacity && (o.high < o.low || plans.length !== 1 || o.repeat !== 1))
      throw Error('容量探索需选择单个计划，重复次数为 1，上限不低于起始值');
    if (o.split && (plans.length !== 1 || channels.length > 16))
      throw Error('独立运行需单个计划且最多 16 个通道');
    if (jobs.size + (o.split ? channels.length : 1) > 32) throw Error('最多 32 个编排任务');
    return (o.split ? channels.map((id) => [id]) : [channels]).map((ids) => {
      const j: Job = {
        id: randomUUID(),
        options: { ...o, confirm: '' },
        owner,
        index: 0,
        due: o.start || Date.now(),
        state: '等待',
        channels: ids,
        hash,
        qps: o.low,
        good: 0,
        bad: o.high + 1,
        verify: false,
        retry: false,
        results: [],
      };
      jobs.set(j.id, j);
      save(j);
      return j.id;
    });
  }
  const finish = (j: Job, msg: string) => {
    j.state = msg;
    save(j);
    jobs.delete(j.id);
  };
  async function cancel(id: string) {
    const j = jobs.get(id);
    if (!j) throw Error('任务已结束');
    finish(j, '已取消');
    if (j.run) await runner.stopRun(j.run);
  }
  function accept(j: Job, run: TestRunRecord) {
    const s = run.summary,
      o = j.options;
    if (!s) return finish(j, '统计缺失，已中止');
    const qps = run.config.targetQps;
    const actual =
      (s.rateLimitUnit === 'sms'
        ? (s.totalSmsCount ?? 0)
        : s.rateLimitUnit === 'pdu'
          ? s.totalPduSent
          : s.totalLogicalSent) / Math.max(o.seconds, s.elapsedMs / 1000);
    const passed =
      run.status === 'completed' &&
      s.totalPduSent > 0 &&
      !s.sla?.breached &&
      (!o.capacity ||
        (s.totalPduSuccess * 100 >= o.rate * s.totalPduSent &&
          s.submitLatency.p99 <= o.p99 &&
          actual >= qps * 0.95 &&
          s.totalPduSuccess > 0));
    j.results.push({
      id: run.id,
      passed,
      qps,
      actual: o.capacity ? +actual.toFixed(2) : s.avgLogicalTps || 0,
    });
    j.run = undefined;
    if (run.status === 'stopped') return finish(j, '已手动停止');
    if (o.capacity) {
      const msg = capacityStep(j, passed);
      if (msg) return finish(j, msg);
    } else if (!passed && o.failure === 'retry' && !j.retry) j.retry = true;
    else if (!passed && o.failure !== 'skip') return finish(j, '计划未通过');
    else {
      j.retry = false;
      if (++j.index >= o.plans.length * o.repeat)
        return finish(j, j.results.some((r) => !r.passed) ? '完成（含未通过）' : '完成');
    }
    j.state = '等待';
    j.due = Date.now() + o.wait * 1000;
    save(j);
  }
  async function tick(j: Job) {
    if (j.state === '启动中' || Date.now() < j.due) return;
    try {
      if (j.run) {
        const r = db.listTestRuns(1, { id: j.run })[0];
        if (r?.finishedAt) accept(j, r);
        else if (
          !runner.getActiveState({ includeSnapshots: false }).runs.some((x) => x.run.id === j.run) &&
          Date.now() - j.due > 30000
        )
          finish(j, '任务已失联');
        return;
      }
      const { hash, plans } = prepare(j.options);
      if (hash !== j.hash) return finish(j, '配置或目标已变化，取消执行');
      const o = j.options,
        p = plans[j.index % plans.length];
      if (o.split) {
        p.channelIds = j.channels;
        p.channelDispatchMode = 'equal';
        delete p.channelWeights;
      }
      if (o.capacity) {
        p.targetQps = j.qps;
        p.loadMode = 'constant';
        p.durationSec = o.seconds;
      }
      if (
        !p.useChannelConnections &&
        p.connectionsPerChannel > 200 &&
        p.channelIds.some((id) => db.getChannel(id)?.protocol !== 'http_v3')
      )
        throw Error();
      j.state = '启动中';
      save(j);
      const run = await runner.startRun(p);
      if (!jobs.has(j.id)) {
        await runner.stopRun(run.id);
        return;
      }
      j.state = '执行中';
      j.run = run.id;
      save(j);
    } catch {
      if (jobs.has(j.id)) finish(j, '启动失败，请检查通道占用与计划配置');
    }
  }
  const timer = setInterval(() => {
    for (const j of jobs.values()) void tick(j);
  }, 1000);
  timer.unref();
  db.shutdownHooks.add(() => {
    clearInterval(timer);
    jobs.clear();
  });
  return {
    create,
    cancel,
    list: () =>
      sql
        .prepare('SELECT data FROM lab_jobs ORDER BY updated DESC LIMIT 80')
        .all()
        .map((r) => JSON.parse(String(r.data)) as Job),
  };
}
