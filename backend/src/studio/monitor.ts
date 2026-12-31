import { z } from 'zod';
import type { Context } from './scheduler.js';
import { drain, merge, type Sample } from './network.js';
import { randomBytes } from 'node:crypto';
import { isLocalMock, type TestRunRecord } from '@sms-lab/shared';
export const resourceSchema = z.object({
  channel: z.string().min(1),
  cpu: z.number().min(0).max(100),
  memory: z.number().min(0).max(100),
  disk: z.number().min(0).max(100),
});
const limitSchema = z.object({
  cpu: z.number().min(1).max(100),
  pending: z.number().int().min(0),
  p99: z.number().positive(),
  enabled: z.boolean(),
});
export function observe(ctx: Context) {
  const { db, loadRunner, mockManager } = ctx,
    s = db.studioConnection;
  s.exec(`CREATE TABLE IF NOT EXISTS lab_metrics(at INTEGER,channel TEXT,cpu REAL,memory REAL,disk REAL);
CREATE INDEX IF NOT EXISTS lm_time ON lab_metrics(at);
CREATE TABLE IF NOT EXISTS lab_alerts(at INTEGER,run TEXT,reason TEXT);
CREATE TABLE IF NOT EXISTS lab_mo(run TEXT,channel TEXT,marker TEXT,count INTEGER,started TEXT);
CREATE TABLE IF NOT EXISTS lab_net(run TEXT PRIMARY KEY,data TEXT);
CREATE TABLE IF NOT EXISTS lab_limits(id INTEGER PRIMARY KEY,data TEXT);
CREATE TRIGGER IF NOT EXISTS lab_cleanup AFTER DELETE ON test_runs BEGIN
 DELETE FROM lab_proof WHERE runId=OLD.id;
 DELETE FROM lab_mo WHERE run=OLD.id;
 DELETE FROM lab_net WHERE run=OLD.id; END;`);
  let limits: z.infer<typeof limitSchema> = JSON.parse(
    String(s.prepare('SELECT data FROM lab_limits WHERE id=1').get()?.data ?? 'null'),
  ) ?? { enabled: false, pending: 5000, p99: 500, cpu: 90 };
  const alarms = new Map<string, string>(),
    seen = new Map<string, string[]>();
  const emit = (id: string, reason: string) => {
    if ((alarms.get(id) || '') === reason) return;
    if (reason) alarms.set(id, reason);
    else alarms.delete(id);
    s.prepare('INSERT INTO lab_alerts VALUES(?,?,?)').run(Date.now(), id, reason || '已恢复 / 任务结束');
    s.prepare('DELETE FROM lab_alerts WHERE rowid <= (SELECT max(rowid)-1000 FROM lab_alerts)').run();
  };
  function collect(id: string, ids: string[]) {
    const sample = drain(ids);
    if (!sample.count) return;
    const prev = s.prepare('SELECT data FROM lab_net WHERE run=?').get(id);
    const total = prev ? merge([JSON.parse(String(prev.data)), sample]) : sample;
    s.prepare('INSERT OR REPLACE INTO lab_net VALUES(?,?)').run(id, JSON.stringify(total));
  }
  const timer = setInterval(() => {
    const active = loadRunner.getActiveState({ includeSnapshots: false }).runs;
    for (const [id, ids] of seen)
      if (!active.some((v) => v.run.id === id)) {
        collect(id, ids);
        seen.delete(id);
        emit(id, '');
      }
    for (const { run, latestSnapshot: m } of active) {
      const ids = run.config.channelIds;
      if (!seen.has(run.id)) {
        drain(ids);
        seen.set(run.id, ids);
      } else collect(run.id, ids);
      const reasons: string[] = [];
      if (limits.enabled) {
        if (m && m.pendingReports > limits.pending) reasons.push('待回执 ' + limits.pending + ' 以上');
        if (m && m.submitLatency.p99 > limits.p99) reasons.push('P99 超过 ' + limits.p99 + ' ms');
        if (
          ids.some((id) =>
            s
              .prepare('SELECT 1 FROM lab_metrics WHERE at>? AND channel=? AND cpu>? LIMIT 1')
              .get(Date.now() - 15000, id, limits.cpu),
          )
        )
          reasons.push('服务器 CPU 超过 ' + limits.cpu + '%');
      }
      emit(run.id, reasons.join(' / '));
    }
  }, 1000);
  timer.unref();
  db.shutdownHooks.add(() => clearInterval(timer));
  function mo(r: TestRunRecord) {
    return s
      .prepare('SELECT * FROM lab_mo WHERE run=? ORDER BY started DESC LIMIT 20')
      .all(r.id)
      .map((v) => {
        const result = s
          .prepare(
            "SELECT count(*) hits,count(distinct text) n FROM stub_mo_records WHERE direction='client_recv' AND channel_id=? AND received_at>=? AND instr(text,?)=1",
          )
          .get(v.channel, v.started, v.marker)!;
        return {
          count: Number(v.count),
          start: v.started,
          received: Number(result.n),
          duplicates: Number(result.hits) - Number(result.n),
        };
      });
  }
  function inspect(r: TestRunRecord) {
    const a = s
      .prepare(
        'SELECT count(*) n,max(cpu) cpu,max(memory) mem,max(disk) disk FROM lab_metrics WHERE at BETWEEN ? AND ? AND channel IN (SELECT value FROM json_each(?))',
      )
      .get(
        Date.parse(r.startedAt),
        r.finishedAt ? Date.parse(r.finishedAt) : Date.now(),
        JSON.stringify(r.config.channelIds),
      )!;
    const data = s.prepare('SELECT data FROM lab_net WHERE run=?').get(r.id);
    const net: Sample | undefined = data ? JSON.parse(String(data.data)) : undefined;
    const batches = mo(r),
      m = batches[0];
    return {
      resources: a.n
        ? '被测端上报 ' +
          a.n +
          ' 次，CPU、内存、磁盘使用率峰值分别为 ' +
          a.cpu +
          '%、' +
          a.mem +
          '%、' +
          a.disk +
          '%。'
        : undefined,
      network: net
        ? '同通道主进程窗口样本 ' +
          net.count +
          ' 次，复用 ' +
          net.reuse +
          ' 次，异常关闭 ' +
          net.errors +
          ' 次。阶段均值（ms） ' +
          Object.entries(net.stages)
            .map(([k, [ms, n]]) => k + ' ' + (ms / n).toFixed(2))
            .join(' / ')
        : undefined,
      mo: m
        ? '最近一次关联专项，计划 ' +
          m.count +
          ' 条，按标识去重接收 ' +
          m.received +
          ' 条，重复 ' +
          m.duplicates +
          ' 条。独立于压测时间窗口。'
        : undefined,
      batches,
      net,
    };
  }
  return {
    inspect,
    metrics: (v: unknown) => {
      const a = resourceSchema.parse(v);
      if (!db.getChannel(a.channel)) throw Error('通道不存在');
      s.prepare('INSERT INTO lab_metrics VALUES(?,?,?,?,?)').run(
        Date.now(),
        a.channel,
        a.cpu,
        a.memory,
        a.disk,
      );
      s.prepare('DELETE FROM lab_metrics WHERE at<?').run(Date.now() - 90 * 86400000);
      return { ok: true };
    },
    status: () => ({
      limits,
      alerts: s.prepare('SELECT * FROM lab_alerts ORDER BY at DESC LIMIT 25').all(),
      latest: s.prepare('SELECT * FROM lab_metrics ORDER BY at DESC LIMIT 10').all(),
    }),
    configure: (v: unknown) => {
      limits = limitSchema.parse(v);
      s.prepare('INSERT OR REPLACE INTO lab_limits VALUES(1,?)').run(JSON.stringify(limits));
      return limits;
    },
    start: (r: TestRunRecord, value: unknown) => {
      const o = z
        .object({
          channel: z.string(),
          count: z.number().int().positive().max(50000),
          rate: z.number().int().positive().max(2000),
          dest: z.string().regex(/^\d{1,20}$/),
        })
        .parse(value);
      const c = db.getChannel(o.channel),
        mocks = mockManager.getStatuses();
      if (!c || !r.config.channelIds.includes(c.id) || !isLocalMock({ ...c, isBuiltinMock: true }, mocks))
        throw Error('专项仅支持关联任务中的本地运行挡板通道');
      const m = mocks.find((m) => m.protocol === c.protocol && m.port === c.port && m.running)!;
      if (['http_plain', 'http_techown'].includes(c.protocol) && c.httpCallbackPort && !m.httpMoCallbackUrl)
        throw Error('通道采用推送模式，请先为挡板单独配置上行推送地址');
      if (m.httpMoCallbackUrl) {
        const callback = new URL(m.httpMoCallbackUrl);
        if (
          !['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname) ||
          (c.httpCallbackPort && Number(callback.port || 80) !== c.httpCallbackPort)
        )
          throw Error('专项仅允许本机匹配的上行回调地址');
      }
      if (mockManager.getMoBatchStatus().running) throw Error('已有上行任务');
      const marker = 'LAB' + randomBytes(6).toString('hex') + '-';
      const j = mockManager.startMoBatch({
        idOrProtocol: m.id || c.protocol,
        srcPhonePrefix: '1380013',
        destId: o.dest,
        count: o.count,
        ratePerSec: o.rate,
        targetAccount: c.account,
        content: marker + '{seq}',
      });
      s.prepare('INSERT INTO lab_mo VALUES(?,?,?,?,?)').run(r.id, c.id, marker, o.count, j.startedAt!);
      return { id: j.id };
    },
  };
}
