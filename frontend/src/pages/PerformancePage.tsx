import { useEffect, useId, useState } from 'react';
import { request } from '../api/client.ts';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useToast } from '../components/Toast.tsx';

type Op = 'mo' | 'dr';
type Point = {
  time: number;
  cpu: number;
  p99: number;
  rss: number;
  writeRate: number;
  queue: number;
  waiting: number;
  commit: number;
  free: number | null;
  worker: number;
};
type Sample = {
  time: number;
  cores: number;
  cpu: number;
  loop: number;
  p99: number;
  writeRate: number;
  rss: number;
  heap: number;
  dbBytes: number;
  walBytes: number;
  free: number | null;
  storage: {
    queued: number;
    peak: number;
    capacity: number;
    written: number;
    failed: number;
    rejected: number;
    age: number;
    latencyMs: number;
    batches: number;
  };
  connections: { active: number; idle: number; queued: number; inFlight: number };
  lanes: {
    completed: number;
    errors: number;
    lastMs: number;
    peakMs: number;
    waiting: number;
    util: number;
  }[];
  workers: { name: string; util: number }[];
  retention: { waveDays: number; traceDays: number };
  trend: Point[];
  instances: { id: string; name: string; protocol: string; reliable: boolean; running: boolean }[];
  pushes: {
    overrides: { op: Op; instance: string; tps: number; paused: number }[];
    queues: { instance: string; op: Op; phase: string; n: number; oldest: number }[];
    jobs?: {
      id: number;
      op: Op;
      phase: string;
      account: string;
      attempts: number;
      created: number;
      due: number;
      error: string;
    }[];
    history?: { id: number; job: number; op: Op; at: number; ms: number; result: string; attempt: number }[];
    groups: { op: Op; state: string; n: number; oldest: number }[];
    controls: { op: Op; paused: number; tps: number }[];
    counts: { op: Op; sent: number; failed: number }[];
    failed: { op: Op; id: number; instance: string; attempts: number; error: string; created: number }[];
  };
};
const bytes = (b: number) =>
  b >= 2 ** 30 ? (b / 2 ** 30).toFixed(1) + ' GiB' : (b / 2 ** 20).toFixed(1) + ' MiB';
const pct = (n: number) => n.toFixed(1) + '%';
const card = 'min-w-0 rounded-xl border border-line bg-panel p-4';
const button =
  'rounded-md border border-line-strong bg-panel px-3 py-2 text-xs font-medium text-ink hover:bg-bench disabled:opacity-50';
const label = (op: Op) => (op === 'dr' ? '状态报告' : '上行短信');
const pad = 'flex flex-wrap items-center justify-between gap-2';
function Metric({
  name,
  value,
  series,
  warning = false,
}: {
  name: string;
  value: string;
  series: number[];
  warning?: boolean;
}) {
  const fill = useId();
  const max = Math.max(1, ...series);
  const points = series
    .map((v, i) =>
      [series.length === 1 ? 175 : (i * 175) / (series.length - 1), 34 - (32 * v) / max].join(',')
    )
    .join(' ');
  return (
    <div className={card + ' system-metric'}>
      <div className="text-xs text-ink-2">{name}</div>
      <strong className={'mt-2 block text-xl tabular-nums ' + (warning ? 'text-warn' : 'text-ink')}>
        {value}
      </strong>
      <svg
        aria-hidden="true"
        className={'mt-2 h-9 w-full ' + (warning ? 'text-warn' : 'text-brand')}
        viewBox="0 0 177 36"
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id={fill} x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".2" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".025" />
          </linearGradient>
        </defs>
        {series.length > 1 && <polygon points={'0,34 ' + points + ' 175,34'} fill={'url(#' + fill + ')'} />}
        <path d="M0 34H177" stroke="currentColor" opacity=".17" />
        <polyline
          points={points}
          stroke="currentColor"
          fill="none"
          strokeWidth="1.7"
          vectorEffect="non-scaling-stroke"
        />
        <circle cx="175" cy={34 - (32 * (series.at(-1) ?? 0)) / max} r="2" fill="currentColor" />
      </svg>
    </div>
  );
}

export function PerformancePage({ pushOnly = false, started }: { pushOnly?: boolean; started?: string }) {
  const [scope, setScope] = useState('');
  const [seconds, setSeconds] = useState(300);
  const [snapshot, setSnapshot] = useState<Sample>();
  const [align, setAlign] = useState(false);
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  const [draft, setDraft] = useState<Partial<Record<Op, string>>>({});
  const confirm = useConfirmAction();
  const { pushToast } = useToast();
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const sample = await request<Sample>(
          '/api/system/performance?seconds=' + seconds + '&instance=' + encodeURIComponent(scope)
        );
        if (!cancelled) {
          setSnapshot(sample);
          setError(false);
        }
      } catch {
        if (!cancelled) setError(true);
      }
      if (!cancelled) timer = setTimeout(poll, 2000);
    }
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [revision, seconds, scope]);
  const s = snapshot;
  const samples = (s?.trend || []).filter((m) => !align || !started || m.time >= Date.parse(started));
  const update = () => refresh((v) => v + 1);
  const retry = (ids: number[]) =>
    confirm({
      title: '确认重新推送',
      detail:
        '将重新排队 ' +
        ids.length +
        ' 条失败任务。若对端已收到但应答丢失，可能重复投递。请先核实对端去重能力和当前回调配置。',
      accept: '确认重推',
      run: async () => {
        const r = await request<{ count: number }>('/api/system/push/retry', {
          method: 'POST',
          body: JSON.stringify({ ids }),
        });
        pushToast('success', '已重新排队 ' + r.count + ' 条');
        update();
      },
    });
  const control = (op: Op, paused: boolean, tps: number, inherit = false) => {
    if (!Number.isInteger(tps) || tps < 0 || tps > 100000)
      return pushToast('error', '请输入 0 至 100000 的整数');
    confirm({
      title: '确认调整可靠推送',
      detail:
        (scope ? s?.instances.find((i) => i.id === scope)?.name : '全局') +
        ' · ' +
        label(op) +
        (inherit
          ? ' 将恢复继承全局设置。'
          : (paused ? ' 暂停调度' : ' 开启调度') +
            ' · ' +
            (tps ? '每实例每秒 ' + tps + ' 条' : '不限速') +
            '。全局暂停优先，实例限速优先。已发出的请求会继续执行。'),
      accept: '确认应用',
      run: async () => {
        await request('/api/system/push/control', {
          method: 'POST',
          body: JSON.stringify({ op, paused, tps, instance: scope || undefined, inherit }),
        });
        setDraft((prev) => ({ ...prev, [op]: undefined }));
        pushToast('success', '已更新可靠推送设置');
        update();
      },
    });
  };
  return (
    <section className="min-w-0 space-y-4 text-sm text-ink">
      <div className={pad}>
        <div>
          <h1 className="text-lg font-semibold">{pushOnly ? '推送监控' : '系统性能'}</h1>
          <p className="mt-1 text-xs text-ink-2">
            每 2 秒刷新 {s && ' · ' + new Date(s.time).toLocaleTimeString()}
          </p>
        </div>
        <button className={button} onClick={update}>
          刷新指标
        </button>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          监控数据暂不可用，正在重试。上次数据可能已过期。
        </p>
      )}
      {!s && !error && <p>正在读取性能指标…</p>}
      {s && (
        <>
          {!pushOnly && (
            <>
              <div className={pad}>
                <label>
                  趋势窗口{' '}
                  <select
                    className="work-input"
                    value={seconds}
                    onChange={(e) => setSeconds(Number(e.target.value))}
                  >
                    {[1, 5, 15, 60].map((m) => (
                      <option key={m} value={m * 60}>
                        {m} 分钟
                      </option>
                    ))}
                  </select>
                </label>
                {started && (
                  <label>
                    <input type="checkbox" checked={align} onChange={(e) => setAlign(e.target.checked)} />{' '}
                    从选中任务启动时起（全进程）
                  </label>
                )}
                <span className="text-xs">
                  {samples.length
                    ? new Date(samples[0].time).toLocaleTimeString() +
                      ' 至 ' +
                      new Date(samples.at(-1)!.time).toLocaleTimeString()
                    : '等待采样'}{' '}
                  · 仅本次启动
                </span>
              </div>
              <Alerts s={s} />
              <div className="grid grid-cols-1 gap-3 min-[370px]:grid-cols-2 xl:grid-cols-4">
                <Metric
                  name={'进程 CPU · ' + s.cores + ' 核'}
                  value={pct(s.cpu)}
                  series={samples.map((a) => a.cpu)}
                />
                <Metric name="常驻内存 RSS" value={bytes(s.rss)} series={samples.map((a) => a.rss)} />
                <Metric
                  name="主线程延迟 P99"
                  value={s.p99.toFixed(1) + ' ms'}
                  series={samples.map((a) => a.p99)}
                  warning={s.p99 > 50}
                />
                <Metric
                  name="回执与提交写入"
                  value={s.writeRate.toLocaleString() + ' 条/s'}
                  series={samples.map((a) => a.writeRate)}
                />
                <Metric
                  name="排队写入"
                  value={String(s.storage.queued)}
                  series={samples.map((m) => m.queue)}
                />
                <Metric
                  name="写入耗时"
                  value={s.storage.latencyMs.toFixed(1) + ' ms'}
                  series={samples.map((m) => m.commit)}
                />
                <Metric
                  name="HTTP 等待"
                  value={String(s.connections.queued)}
                  series={samples.map((m) => m.waiting)}
                />
                <Metric
                  name="存储线程最高负载"
                  value={pct(Math.max(0, ...s.lanes.map((l) => l.util)) * 100)}
                  series={samples.map((m) => m.worker)}
                />
                <Metric
                  name="可用空间"
                  value={s.free == null ? '—' : bytes(s.free)}
                  series={samples.flatMap((m) => (m.free == null ? [] : [m.free]))}
                />
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <section className={card}>
                  <div className={pad}>
                    <h2 className="font-semibold">写入队列</h2>
                    <span
                      className={s.storage.queued >= s.storage.capacity * 0.7 ? 'text-warn' : 'text-brand'}
                    >
                      {s.storage.queued} / {s.storage.capacity}
                    </span>
                  </div>
                  <progress className="my-3 h-2 w-full" value={s.storage.queued} max={s.storage.capacity} />
                  <dl className="grid grid-cols-2 gap-3 text-xs">
                    {Object.entries({
                      积压时长: s.storage.age + ' ms',
                      队列峰值: s.storage.peak,
                      最近提交耗时: s.storage.latencyMs + ' ms',
                      已写入: s.storage.written,
                      批次: s.storage.batches,
                      写入失败: s.storage.failed,
                      过载拒绝: s.storage.rejected,
                      数据库: s.free === null ? '内存模式' : bytes(s.dbBytes),
                      'WAL 日志': bytes(s.walBytes),
                      '活动 HTTP 连接': s.connections.active,
                      '空闲 HTTP 连接': s.connections.idle,
                      'HTTP 等待请求': s.connections.queued,
                      任务在途请求: s.connections.inFlight,
                      磁盘可用: s.free === null ? '—' : bytes(s.free),
                      主线程堆内存: bytes(s.heap),
                    }).map(([k, v]) => (
                      <div key={k}>
                        <dt className="text-ink-3">{k}</dt>
                        <dd className="mt-1 break-all font-semibold tabular-nums">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="mt-4 text-xs text-ink-2">
                    波形降采样 · {s.retention.waveDays ? s.retention.waveDays + ' 天后' : '关闭'}
                    　重复轨迹清理 · {s.retention.traceDays ? s.retention.traceDays + ' 天后' : '关闭'}
                  </p>
                </section>
                <section className={card}>
                  <h2 className="font-semibold">线程事件循环利用率</h2>
                  <div className="mt-3 max-h-64 space-y-3 overflow-auto pr-2">
                    {[
                      { name: '主线程 · 最近 1 秒', util: s.loop / 100 },
                      ...s.lanes.map((l, i) => ({ name: i ? '数据库查询' : '数据库写入', util: l.util })),
                      ...s.workers,
                    ].map(({ name, util }, i) => (
                      <div
                        className="grid min-w-0 grid-cols-[minmax(0,1fr)_30%_48px] items-center gap-2 text-xs"
                        key={i}
                      >
                        <span className="break-all">{name}</span>
                        <progress className="h-1.5 w-full" max={1} value={util} />
                        <span className="text-right">{pct(util * 100)}</span>
                      </div>
                    ))}
                  </div>
                  {s.lanes.map((l, i) => (
                    <p key={i} className="mt-3 text-xs text-ink-2">
                      {i ? '查询' : '写入'} · 排队 {l.waiting} · 失败 {l.errors} · 耗时 {l.lastMs.toFixed(1)}{' '}
                      ms · 峰值 {l.peakMs.toFixed(1)} ms
                    </p>
                  ))}
                  <p className="mt-2 text-xs text-ink-3">工作线程显示启动以来的平均值。</p>
                </section>
              </div>
            </>
          )}
          <section className={card}>
            {pushOnly && (
              <label>
                调度范围{' '}
                <select
                  className="work-input mb-3"
                  aria-label="调度范围"
                  value={scope}
                  onChange={(e) => {
                    setScope(e.target.value);
                    setDraft({});
                    setSnapshot(undefined);
                  }}
                >
                  <option value="">全局默认 · 全部实例</option>
                  {s.instances.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.protocol} · {i.name} ·{' '}
                      {!i.reliable ? '未启用可靠推送' : i.running ? '运行中' : '已停止'}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className={pad}>
              <h2 className="font-semibold">可靠推送</h2>
              <span className="text-xs text-ink-2">Plain / Techown · 按挡板实例独立限速</span>
            </div>
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              {(['dr', 'mo'] as const).map((op) => {
                const group = s.pushes.queues.filter((g) => g.op === op && (!scope || scope === g.instance));
                const n = (state: string) =>
                  group.filter((g) => g.phase === state).reduce((a, g) => a + g.n, 0);
                const master = s.pushes.controls.find((c) => c.op === op);
                const local = s.pushes.overrides.find((c) => c.op === op && scope === c.instance);
                const cfg = local ?? master;
                const count = s.pushes.counts.find((c) => c.op === op);
                const paused = !!(local ?? (!scope ? master : null))?.paused;
                const oldest = Math.min(
                  ...group.filter((g) => g.phase === 'ready').map((g) => g.oldest),
                  s.time
                );
                const value = draft[op] ?? String(cfg?.tps ?? 0);
                return (
                  <div key={op} className="min-w-0 space-y-3 rounded-lg bg-bench p-3 text-xs">
                    <div className={pad}>
                      <strong>{label(op)}</strong>
                      <span>
                        {scope && master?.paused ? '全局暂停中' : paused ? '已暂停' : '调度开启'}{' '}
                        {scope && (local ? '· 独立配置' : '· 继承全局')}
                      </span>
                    </div>
                    <p>
                      待推送 {n('ready')} · 发送中 {n('sending')} · 等待拉取 {n('pull')} · 失败待处理{' '}
                      {n('failed')}
                    </p>
                    <p>
                      全局推送成功 {count?.sent ?? 0} 次 · 失败 {count?.failed ?? 0} 次 · 最长排队{' '}
                      {oldest ? Math.max(0, Math.floor((s.time - oldest) / 1000)) : 0} 秒
                    </p>
                    <div className="flex flex-wrap items-end gap-2">
                      <label>
                        条/秒（0 不限）
                        <input
                          className="work-input mt-1 block w-28"
                          type="number"
                          min="0"
                          max="100000"
                          aria-label={label(op) + '限速'}
                          value={value}
                          onChange={(e) => setDraft({ ...draft, [op]: e.target.value })}
                        />
                      </label>
                      <button
                        className={button}
                        disabled={!value || error}
                        onClick={() => control(op, paused, Number(value))}
                      >
                        应用限速
                      </button>
                      <button
                        className={button}
                        disabled={error}
                        onClick={() => control(op, !paused, cfg?.tps ?? 0)}
                      >
                        {paused ? '恢复' : '暂停'}
                        {label(op)}
                      </button>
                      {local && (
                        <button
                          className={button}
                          disabled={error}
                          onClick={() => control(op, false, 0, true)}
                        >
                          恢复继承
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {pushOnly &&
              (scope ? (
                <Jobs key={scope} data={s.pushes} retry={retry} disabled={error} />
              ) : (
                <p className="my-3 text-xs">
                  {s.instances.length
                    ? '选择实例可查看脱敏任务、等待时间、重试记录与应答。'
                    : '暂无 Plain 或 Techown 实例。'}{' '}
                  <a className="text-brand" href="#mock/instances">
                    管理挡板实例
                  </a>
                </p>
              ))}
            {!scope && !!s.pushes.failed.length && (
              <div className="mt-4 divide-y divide-line text-xs">
                <div className={pad}>
                  <strong>最近失败记录</strong>
                  <button
                    className={button}
                    disabled={error}
                    onClick={() => retry(s.pushes.failed.map((j) => j.id))}
                  >
                    重推本页 {s.pushes.failed.length} 条
                  </button>
                </div>
                {s.pushes.failed.map((j) => (
                  <div className={pad + ' py-2'} key={j.id}>
                    <span className="break-all">
                      #{j.id} · {label(j.op)} · {j.instance} · {new Date(j.created).toLocaleString()} ·{' '}
                      {j.attempts} 次 · {j.error}
                    </span>
                    <button className={button} disabled={error} onClick={() => retry([j.id])}>
                      单条重推
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </section>
  );
}

const phases: Record<string, string> = {
  ready: '待推送',
  sending: '发送中',
  pull: '等待拉取',
  failed: '失败',
};
function Jobs({
  data,
  retry,
  disabled,
}: {
  data: Sample['pushes'];
  retry: (ids: number[]) => void;
  disabled: boolean;
}) {
  const [op, type] = useState(''),
    [state, phase] = useState(''),
    [search, filter] = useState(''),
    [ids, check] = useState<number[]>([]);
  const rows = (data.jobs ?? []).filter(
    (j) =>
      (!op || j.op === op) &&
      (!state || j.phase === state) &&
      (j.account + ' #' + j.id).includes(search.trim())
  );
  const failed = rows.filter((j) => j.phase === 'failed').map((j) => j.id);
  const selected = failed.filter((id) => ids.includes(id));
  return (
    <div className="my-4 space-y-2 text-xs">
      <h3>实例队列 · 优先显示失败，最多 200 条</h3>
      <div className={pad}>
        <select
          aria-label="推送类型"
          className="work-input"
          value={op}
          onChange={(e) => type(e.target.value)}
        >
          <option value="">全部类型</option>
          <option value="dr">状态报告</option>
          <option value="mo">上行短信</option>
        </select>
        <select
          aria-label="推送状态"
          className="work-input"
          value={state}
          onChange={(e) => phase(e.target.value)}
        >
          <option value="">全部状态</option>
          {Object.entries(phases).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <input
          className="work-input"
          aria-label="搜索脱敏账号或编号"
          placeholder="脱敏账号或 #编号"
          value={search}
          onChange={(e) => filter(e.target.value)}
        />
        <button
          disabled={!failed.length}
          className={button}
          onClick={() => check(selected.length ? [] : failed.slice(0, 100))}
        >
          {selected.length ? '取消选择' : '选择失败（最多 100 条）'}
        </button>
        <button className={button} disabled={disabled || !selected.length} onClick={() => retry(selected)}>
          重推所选 {selected.length}
        </button>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {['任务', '账号', '类型', '状态', '等待秒数', '计划时间', '尝试次数', '原因'].map((k) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((j) => (
              <tr key={j.id}>
                <td>
                  <label>
                    <input
                      type="checkbox"
                      disabled={j.phase !== 'failed' || (!selected.includes(j.id) && selected.length >= 100)}
                      checked={selected.includes(j.id)}
                      onChange={(e) =>
                        check(e.target.checked ? [...selected, j.id] : selected.filter((x) => x !== j.id))
                      }
                    />{' '}
                    #{j.id}
                  </label>
                </td>
                <td>{j.account}</td>
                <td>{label(j.op)}</td>
                <td>{phases[j.phase]}</td>
                <td>{Math.max(0, Math.floor((Date.now() - j.created) / 1000))}</td>
                <td>{new Date(j.due).toLocaleString()}</td>
                <td>{j.attempts}</td>
                <td>{j.error || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <p>未找到排队任务</p>}
      <details>
        <summary>最近投递记录（最多 100 条）</summary>
        {data.history
          ?.filter((r) => !op || op === r.op)
          .map((r) => (
            <p className="py-2 border-b border-line" key={r.id}>
              #{r.job} · {label(r.op)} · {new Date(r.at).toLocaleString()} · 第 {r.attempt} 次 · {r.result} ·{' '}
              {r.ms} ms
            </p>
          ))}
      </details>
    </div>
  );
}
const thresholds = {
  'CPU %': 85,
  '主线程 P99 ms': 50,
  '写队列 %': 70,
  '磁盘剩余 GiB 以下': 2,
  'HTTP 等待数': 100,
  '线程负载差 %': 70,
  持续秒数: 10,
};
type Limits = typeof thresholds;
const setting = 'smslab.ui.limits';
function Alerts({ s }: { s: Sample }) {
  const [limits, set] = useState<Limits>(() => {
    try {
      return { ...thresholds, ...JSON.parse(localStorage.getItem(setting) || '{}') };
    } catch {
      return thresholds;
    }
  });
  const [since, mark] = useState<Record<string, number>>({});
  const { pushToast } = useToast();
  const util = s.workers.map((w) => w.util * 100);
  const values = [
    s.cpu,
    s.p99,
    (s.storage.queued / Math.max(1, s.storage.capacity)) * 100,
    s.free === null ? Infinity : s.free / 2 ** 30,
    s.connections.queued,
    util.length < 2 ? 0 : Math.max(...util) - Math.min(...util),
  ];
  const keys = Object.keys(thresholds) as (keyof Limits)[];
  const over = keys.slice(0, -1).filter((k, i) => (i === 3 ? values[i] < limits[k] : values[i] >= limits[k]));
  useEffect(() => {
    mark((prev) => Object.fromEntries(over.map((k) => [k, prev[k] ?? s.time])));
  }, [s.time, limits]);
  const active = over.filter((k) => s.time - since[k] >= limits.持续秒数 * 1000);
  const alert = active.join('、');
  useEffect(() => {
    if (alert) pushToast('error', '持续超阈值 · ' + alert);
  }, [alert]);
  return (
    <div className="work-card space-y-2 text-xs">
      {alert && (
        <p role="alert" className="text-danger">
          持续超阈值 · {alert}
        </p>
      )}
      {s.storage.failed + s.storage.rejected > 0 && (
        <p className="text-danger">
          启动以来写入失败 {s.storage.failed} · 拒绝 {s.storage.rejected}
        </p>
      )}
      <details>
        <summary>
          告警阈值 · {over.length ? '当前超限 ' + over.join('、') : '当前正常'}（本机页面打开期间）
        </summary>
        <form
          className="mt-3 flex flex-wrap gap-3 items-end"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const next = Object.fromEntries(keys.map((k) => [k, Number(f.get(k))])) as Limits;
            set(next);
            mark({});
            try {
              localStorage.setItem(setting, JSON.stringify(next));
              pushToast('success', '告警设置已保存');
            } catch {
              pushToast('info', '仅当前页面生效');
            }
          }}
        >
          {keys.map((k) => (
            <label key={k}>
              {k}
              <input
                className="work-input mt-1 block w-24"
                type="number"
                name={k}
                required
                min={k === '持续秒数' ? 0 : 0.1}
                step="0.1"
                max={k.includes('%') ? 100 : 1000000}
                defaultValue={limits[k]}
              />
            </label>
          ))}
          <button className={button}>保存阈值</button>
        </form>
      </details>
    </div>
  );
}
