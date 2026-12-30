import { useEffect, useState } from 'react';
import { request } from '../api/client.ts';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useToast } from '../components/Toast.tsx';

type Op = 'mo' | 'dr';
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
  pushes: {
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
  const max = Math.max(1, ...series);
  const points = series
    .map((v, i) => [(i + 60 - series.length) * 3, 34 - (32 * v) / max].join(','))
    .join(' ');
  return (
    <div className={card}>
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
        <path d="M0 34H177" stroke="currentColor" opacity=".17" />
        <polyline
          points={points}
          stroke="currentColor"
          fill="none"
          strokeWidth="1.7"
          vectorEffect="non-scaling-stroke"
        />
        <circle cx="175" cy={34 - (32 * series[series.length - 1]) / max} r="2" fill="currentColor" />
      </svg>
    </div>
  );
}

export function PerformancePage() {
  const [samples, setSamples] = useState<Sample[]>([]);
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
        const sample = await request<Sample>('/api/system/performance');
        if (!cancelled) {
          setSamples((s) => [...s.slice(-59), sample]);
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
  }, [revision]);
  const s = samples.at(-1);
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
  const control = (op: Op, paused: boolean, tps: number) => {
    if (!Number.isInteger(tps) || tps < 0 || tps > 100000)
      return pushToast('error', '请输入 0 至 100000 的整数');
    confirm({
      title: '确认调整可靠推送',
      detail:
        label(op) +
        ' · 所有可靠推送挡板将' +
        (paused ? '暂停计划发送' : '启用计划发送') +
        '，每个实例' +
        (tps ? '每秒最多 ' + tps + ' 条' : '不限速') +
        '。已发出的请求会继续执行。',
      accept: '确认应用',
      run: async () => {
        await request('/api/system/push/control', {
          method: 'POST',
          body: JSON.stringify({ op, paused, tps }),
        });
        setDraft((prev) => ({ ...prev, [op]: undefined }));
        pushToast('success', '已更新可靠推送设置');
        update();
      },
    });
  };
  return (
    <section className="min-w-0 space-y-4 text-sm text-ink">
      <header className={pad}>
        <div>
          <h1 className="text-lg font-semibold">系统性能</h1>
          <p className="mt-1 text-xs text-ink-2">
            每 2 秒采样 · 最近 60 个点 {s && ' · ' + new Date(s.time).toLocaleTimeString()}
          </p>
        </div>
        <button className={button} onClick={update}>
          刷新指标
        </button>
      </header>
      {error && (
        <p role="alert" className="text-danger">
          监控数据暂不可用，正在重试。上次数据可能已过期。
        </p>
      )}
      {!s && !error && <p>正在读取性能指标…</p>}
      {s && (
        <>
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
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className={card}>
              <div className={pad}>
                <h2 className="font-semibold">写入队列</h2>
                <span className={s.storage.queued >= s.storage.capacity * 0.7 ? 'text-warn' : 'text-brand'}>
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
                波形降采样 · {s.retention.waveDays ? s.retention.waveDays + ' 天后' : '关闭'}　重复轨迹清理 ·{' '}
                {s.retention.traceDays ? s.retention.traceDays + ' 天后' : '关闭'}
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
                  {i ? '查询' : '写入'} · 排队 {l.waiting} · 失败 {l.errors} · 耗时 {l.lastMs.toFixed(1)} ms ·
                  峰值 {l.peakMs.toFixed(1)} ms
                </p>
              ))}
              <p className="mt-2 text-xs text-ink-3">工作线程显示启动以来的平均值。</p>
            </section>
          </div>
          <section className={card}>
            <div className={pad}>
              <h2 className="font-semibold">可靠推送</h2>
              <span className="text-xs text-ink-2">Plain / Techown · 按挡板实例独立限速</span>
            </div>
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              {(['dr', 'mo'] as const).map((op) => {
                const group = s.pushes.groups.filter((g) => g.op === op);
                const n = (state: string) => group.find((g) => g.state === state)?.n ?? 0;
                const cfg = s.pushes.controls.find((c) => c.op === op);
                const count = s.pushes.counts.find((c) => c.op === op);
                const paused = !!cfg?.paused;
                const oldest = group.find((g) => g.state === 'ready')?.oldest;
                const value = draft[op] ?? String(cfg?.tps ?? 0);
                return (
                  <div key={op} className="min-w-0 space-y-3 rounded-lg bg-bench p-3 text-xs">
                    <div className={pad}>
                      <strong>{label(op)}</strong>
                      <span>{paused ? '已暂停' : '调度开启'}</span>
                    </div>
                    <p>
                      待推送 {n('ready')} · 等待拉取 {n('pull')} · 失败待处理 {n('failed')}
                    </p>
                    <p>
                      推送成功 {count?.sent ?? 0} 次 · 失败 {count?.failed ?? 0} 次 · 最长排队{' '}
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
                    </div>
                  </div>
                );
              })}
            </div>
            {!!s.pushes.failed.length && (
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
