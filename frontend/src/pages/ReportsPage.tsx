import { outcomes } from '@sms-lab/shared';
import { PROTOCOL_META } from '../components/StatusBadge.tsx';
import { ReceiptInbox } from './ReceiptInbox.tsx';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LoadTestConfig, MetricsSnapshot, TestRunRecord } from '@sms-lab/shared';
import {
  Archive,
  BarChart3,
  Download,
  GitCompare,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { useDownload } from '../components/useDownload.ts';
import { api } from '../api/client.ts';
import { PerformanceAnalysisPanel } from '../components/PerformanceAnalysisPanel.tsx';
import { ProtocolBadge, RunStatusBadge } from '../components/StatusBadge.tsx';
import { StubTraceabilityPanel } from '../components/StubTraceabilityPanel.tsx';
import {
  downsampleSeries,
  formatElapsedAxis,
  TimeWindowSelector,
  type TimeWindowSec,
} from '../components/TimeWindowSelector.tsx';
import { useToast } from '../components/Toast.tsx';

interface CompareRow {
  label: string;
  unit: string;
  valA: number;
  valB: number;
  higherIsBetter: boolean;
}

function buildCompareRows(a: TestRunRecord, b: TestRunRecord): CompareRow[] {
  const sa = a.summary;
  const sb = b.summary;
  const flowA = sa && outcomes(sa, !!a.config.enableReportTracking);
  const flowB = sb && outcomes(sb, !!b.config.enableReportTracking);
  const avgPduTps = (r: TestRunRecord) => {
    const ms = r.summary?.elapsedMs || 1000;
    return Number((((r.summary?.totalPduSent ?? 0) * 1000) / Math.max(100, ms)).toFixed(1));
  };
  return [
    {
      label: '总 PDU 提交量',
      unit: 'PDU',
      valA: sa?.totalPduSent ?? 0,
      valB: sb?.totalPduSent ?? 0,
      higherIsBetter: true,
    },
    {
      label: '逻辑短信发送量',
      unit: '条',
      valA: sa?.totalLogicalSent ?? 0,
      valB: sb?.totalLogicalSent ?? 0,
      higherIsBetter: true,
    },
    {
      label: '平均 PDU 吞吐',
      unit: 'PDU/s',
      valA: avgPduTps(a),
      valB: avgPduTps(b),
      higherIsBetter: true,
    },
    {
      label: 'Submit 提交成功率',
      unit: '%',
      valA: sa?.totalPduSent ? sa.submitSuccessRate ?? NaN : NaN,
      valB: sb?.totalPduSent ? sb.submitSuccessRate ?? NaN : NaN,
      higherIsBetter: true,
    },
    {
      label: 'Submit 平均延迟',
      unit: 'ms',
      valA: sa?.totalPduSent ? sa.submitLatency?.avg ?? NaN : NaN,
      valB: sb?.totalPduSent ? sb.submitLatency?.avg ?? NaN : NaN,
      higherIsBetter: false,
    },
    {
      label: 'Submit P95 延迟',
      unit: 'ms',
      valA: sa?.totalPduSent ? sa.submitLatency?.p95 ?? NaN : NaN,
      valB: sb?.totalPduSent ? sb.submitLatency?.p95 ?? NaN : NaN,
      higherIsBetter: false,
    },
    {
      label: 'Submit P99 延迟',
      unit: 'ms',
      valA: sa?.totalPduSent ? sa.submitLatency?.p99 ?? NaN : NaN,
      valB: sb?.totalPduSent ? sb.submitLatency?.p99 ?? NaN : NaN,
      higherIsBetter: false,
    },
    {
      label: '端到端成功率',
      unit: '%',
      valA: flowA?.end ?? NaN,
      valB: flowB?.end ?? NaN,
      higherIsBetter: true,
    },
    {
      label: '回执送达率',
      unit: '%',
      valA: flowA?.delivery ?? NaN,
      valB: flowB?.delivery ?? NaN,
      higherIsBetter: true,
    },
    {
      label: '回执端到端均值',
      unit: 'ms',
      valA: sa?.totalReportsReceived ? sa.reportLatency?.avg ?? NaN : NaN,
      valB: sb?.totalReportsReceived ? sb.reportLatency?.avg ?? NaN : NaN,
      higherIsBetter: false,
    },
  ];
}

export function ReportsPage({channels,linkedRun,initial,
  receipts,
  onNavigate,
  onRerunConfig,
  hasDraft,
  onDeleted,
}: {
  channels:{id:string;name:string}[];linkedRun:string;initial?:{channelId:string;messageId:string};receipts: boolean;
  onNavigate: (page: 'reports' | 'receipts' | 'loadtest') => void;
  hasDraft: boolean;
  onDeleted: (id: string, next: TestRunRecord | null) => void;
  onRerunConfig?: (cfg: LoadTestConfig) => void;
}) {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const download = useDownload();
  const [historyTab, setHistoryTab] = useState<'loadtest' | 'stub'>('loadtest');
  const reportDomain = receipts ? 'receipts' : historyTab;
  const [search, setSearch] = useState('');
const blank = { mode: '', protocol: '', channel: '', since: '', until: '' };
const [filters, apply] = useState(blank);
const [index, page] = useState(0);
const [more, next] = useState(false);
const [target, focusRun] = useState(linkedRun);
const reset = () => {
  setSearch('');
  apply(blank);
  page(0);
  focusRun('');
};
const update = (k: string, v: string) => {
  apply({ ...filters, [k]: v });
  page(0);
  focusRun('');
};
const filtered = !!(search || target || Object.values(filters).some(Boolean));
useEffect(() => {
  if (linkedRun) {
    setSearch('');
    apply(blank);
    focusRun(linkedRun);
    setReceiptRun(linkedRun);
    page(0);
  }
}, [linkedRun]);
  const setReportDomain = (view: 'loadtest' | 'stub' | 'receipts') => {
    if (view === 'receipts') {
      setHistoryTab('loadtest');
      onNavigate('receipts');
    } else {
      setHistoryTab(view);
      if (receipts) onNavigate('reports');
    }
  };
  const [receiptRun, setReceiptRun] = useState(linkedRun);
  useEffect(() => {
    if (!receipts) setReceiptRun('');
  }, [receipts]);
  const [runs, setRuns] = useState<TestRunRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [replayWindowSec, setReplayWindowSec] = useState<TimeWindowSec>(0);

  const [detail, setDetail] = useState<{
    run: TestRunRecord;
    snapshots: MetricsSnapshot[];
  } | null>(null);

  const [reload, setReload] = useState(0);
  const [detailError, setDetailError] = useState(false);
  const openFromKeyboard = useRef(false);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  const listVersion = useRef(0);
  const retry = () => setReload(v => v + 1);
  const loadRuns = async () => {
    const version = ++listVersion.current;
    const params = new URLSearchParams();
    if (receipts) params.set('limit', '201');
    else if (target) params.set('id', target);
    else if (index || filtered) {
      params.set('limit', '51');
      params.set('offset', String(index * 50));
      if (search.trim()) params.set('search', search.trim());
      for (const [key, value] of Object.entries(filters)) {
        if (!value) continue;
        if (key === 'since' || key === 'until') {
          const date = new Date(value + 'T00:00:00');
          if (!Number.isFinite(date.getTime())) continue;
          if (key === 'until') date.setDate(date.getDate() + 1);
          params.set(key, date.toISOString());
        } else params.set(key, value);
      }
    }
    const list = await api.listRuns(params.size ? params : undefined).catch(() => {
      pushToast('error', '压测报告列表加载失败，请稍后重试');
      return null;
    });
    if (!list || version !== listVersion.current) return;
    let results = receipts ? list : list.slice(0, 50);
    if (receipts && receiptRun && !list.some((r) => r.id === receiptRun)) {
      const pinned = await api.listRuns(new URLSearchParams({ id: receiptRun })).catch(() => []);
      if (version !== listVersion.current) return;
      results = [...pinned, ...results];
    }
    if (index && !list.length && !receipts) {
      page((p) => Math.max(0, p - 1));
      return;
    }
    let hasMore = list.length > 50;
    if (!params.size && list.length === 50) {
      const extra = await api.listRuns(new URLSearchParams({ offset: '50', limit: '1' })).catch(() => null);
      if (version !== listVersion.current) return;
      hasMore = extra === null || extra.length > 0;
    }
    next(hasMore);
    setRuns(results);
    setSelectedId((current) => (results.some((r) => r.id === current) ? current : (results[0]?.id ?? null)));
    retry();
    setCompareIds((prev) => prev.filter((id) => results.some((r) => r.id === id)));
  };

  useEffect(() => {
    const timer = setTimeout(() => void loadRuns(), search ? 200 : 0);
    return () => {
      clearTimeout(timer);
      ++listVersion.current;
    };
  }, [index, filters, search, receipts, target, receiptRun]);

  useEffect(() => {
    setReplayWindowSec(0);
    setDetailError(false);
    setDetail(null);
    if (!selectedId || reportDomain !== 'loadtest') return;
    let cancelled = false;
    api
      .getRunDetail(selectedId)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch(() => {
        if (!cancelled) {
          setDetail(null);
          setDetailError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, reload, reportDomain]);

  useEffect(() => {
    if (detail && openFromKeyboard.current) {
      detailTitle.current?.focus();
      openFromKeyboard.current = false;
    }
  }, [detail]);

  const toggleCompare = (id: string) => {
    if (compareIds.includes(id)) {
      setCompareIds((prev) => prev.filter((x) => x !== id));
      return;
    }
    if (compareIds.length >= 2) {
      pushToast('info', '最多选择 2 份报告进行并排对比，已替换最早勾选项');
      setCompareIds((prev) => (prev.length >= 2 ? [prev[1], id] : [...prev, id]));
      return;
    }
    setCompareIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  };

  const handleDelete = async (id: string, name: string) => {
    try {
      await api.deleteRun(id);
      ++listVersion.current;
      onDeleted(id, runs.find(r => r.id !== id) ?? null);
      setRuns((prev) => prev.filter((run) => run.id !== id));
      if (selectedId === id) {
        setSelectedId(null);
        setDetail(null);
      }
      setCompareIds((prev) => prev.filter((x) => x !== id));
      pushToast('info', `已删除压测报告「${name}」`);
      await loadRuns();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const comparePair =
    compareIds.length === 2
      ? [
          runs.find((r) => r.id === compareIds[0]),
          runs.find((r) => r.id === compareIds[1]),
        ].filter((r): r is TestRunRecord => Boolean(r))
      : [];

  const rawSnapshots = detail?.snapshots ?? [];
  const windowedSnapshots = useMemo(
    () => (replayWindowSec > 0 ? rawSnapshots.slice(-replayWindowSec) : rawSnapshots),
    [rawSnapshots, replayWindowSec]
  );

  const chartData = useMemo(() => {
    const mapped = windowedSnapshots.map((pt) => ({
      elapsedSec: Number((pt.elapsedMs / 1000).toFixed(1)),
      pduTps: pt.pduTps,
      respTps: pt.respTps,
      reportTps: pt.reportTps,
    }));
    const avg1 = (arr: number[]) =>
      Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10;
    return downsampleSeries(mapped, 200, (bucket) => ({
      elapsedSec: bucket[bucket.length - 1].elapsedSec,
      pduTps: avg1(bucket.map((b) => b.pduTps)),
      respTps: avg1(bucket.map((b) => b.respTps)),
      reportTps: avg1(bucket.map((b) => b.reportTps)),
    }));
  }, [windowedSnapshots]);

  const useClockAxis =
    chartData.length > 0 && chartData[chartData.length - 1].elapsedSec >= 120;

  const query = search.trim().toLowerCase();
  const visibleRuns = runs.filter(r => [r.id, r.name].some(value => value.toLowerCase().includes(query)));
  const summary = detail?.run.summary;
  const flow = summary && outcomes(summary, !!detail?.run.config.enableReportTracking);
  const rateText = (value?: number) => value == null ? '无数据' : Number(value.toFixed(2)) + '%';
  const errorEntries = Object.entries(summary?.errorCodes ?? {}).sort(
    (a, b) => b[1] - a[1]
  );

  return (
    <div className="space-y-5">
      {!receipts && <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-line bg-panel px-4 py-3 shadow-panel">
        <div className="flex max-w-full flex-wrap items-center gap-1 rounded-[6px] border border-line bg-well p-0.5 text-xs">
          <button
            type="button"
            onClick={() => { setReportDomain('loadtest'); void loadRuns(); }}
            className={`inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1.5 font-medium transition-colors ${
              reportDomain === 'loadtest'
                ? 'bg-panel text-ink shadow-xs'
                : 'text-ink-2 hover:text-ink'
            }`}
          >
            <BarChart3 className="h-3.5 w-3.5" />
            <span>压测历史报告 ({runs.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setReportDomain('stub')}
            className={`inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1.5 font-medium transition-colors ${
              reportDomain === 'stub'
                ? 'bg-panel text-ink shadow-xs'
                : 'text-ink-2 hover:text-ink'
            }`}
          >
            <Archive className="h-3.5 w-3.5" />
            <span>挡板数据留存与追溯</span>
          </button>
          <button type="button" className="rounded px-3 py-1.5 font-medium text-brand hover:bg-panel"
            onClick={() => { setReceiptRun(''); setReportDomain('receipts'); }}>
            状态报告收件箱
          </button>
        </div>
        <span className="text-xs text-ink-3">
          {reportDomain === 'loadtest'
            ? '回放历史压测曲线、对比双报告指标、导出 JSON/CSV/HTML 报告'
            : '查询 SQLite 持久留存的挡板归档快照、MT/MO 短信明细与客户会话审计事件'}
        </span>
      </div>}

      {reportDomain === 'receipts' ? (
        <ReceiptInbox key={receiptRun} initial={initial} runs={runs} initialRun={receiptRun} reload={loadRuns} openRun={id => {
reset();focusRun(id);setCompareIds([]);setSelectedId(id);setReportDomain('loadtest');
        }} />
      ) : reportDomain === 'stub' ? (
        <StubTraceabilityPanel />
      ) : (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[332px_minmax(0,1fr)]">
      {/* Left Sticky Master List */}
      <aside className="flex max-h-[48dvh] min-h-44 flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel lg:sticky lg:top-20 lg:max-h-[calc(100vh-104px)]">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-3.5">
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-semibold text-ink">
              历史压测记录 ({runs.length})
            </h1>
            {compareIds.length > 0 && (
              <span className="rounded-[4px] bg-brand/12 px-1.5 py-0.5 text-[11px] font-medium text-brand tabular-nums">
                对比 {compareIds.length}/2
              </span>
            )}
          </div>
          <button
            onClick={loadRuns}
            title="刷新列表"
            className="rounded-[5px] p-1 text-ink-2 transition-colors hover:bg-well hover:text-ink"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

<div className="border-b border-line px-3 py-2 space-y-2 text-xs">
<input className="work-input w-full" type="search" maxLength={160} aria-label="筛选历史任务" placeholder="搜索任务名称或 ID" value={search} onChange={e=>{focusRun('');page(0);setSearch(e.target.value)}}/>
<details><summary>按日期、模式、协议和通道筛选</summary>
<div className="grid gap-1 my-2">
{(['since','until'] as const).map(k=><label key={k}>{k==='since'?'起始日期':'结束日期'} <input className="work-input" type="date" value={filters[k]} onChange={e=>update(k,e.target.value)}/></label>)}
{filters.since>filters.until&&filters.until&&<span role="alert">结束日期早于起始日期</span>}
<select aria-label="历史运行模式" className="work-input" value={filters.mode} onChange={e=>update('mode',e.target.value)}><option value="">全部模式</option><option value="standard">标准压测</option><option value="verification">完整业务验证</option><option value="performance">极限性能</option></select>
<select aria-label="历史协议" className="work-input" value={filters.protocol} onChange={e=>update('protocol',e.target.value)}><option value="">全部协议</option>{Object.entries(PROTOCOL_META).map(([k,m])=><option key={k} value={k}>{m.label}</option>)}</select>
<select aria-label="历史通道" className="work-input" value={filters.channel} onChange={e=>update('channel',e.target.value)}><option value="">全部通道</option>{channels.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></div></details>
<div className="flex items-center flex-wrap gap-2">
<button disabled={!index} className="work-action" onClick={()=>page(index-1)}>上一页</button>第 {index+1} 页
<button disabled={!more} className="work-action" onClick={()=>page(index+1)}>下一页</button>
{filtered&&<button className="text-brand" onClick={reset}>清除筛选</button>}</div></div>
        <div className="flex-1 divide-y divide-line overflow-y-auto">
          {runs.length === 0 ? (
            <div className="px-4 py-12 text-center text-xs text-ink-3">
              {filtered?'没有匹配的任务':'暂无历史压测报告'}
            </div>
          ) : (
            !visibleRuns.length ? <p className="p-4 text-xs text-ink-2">没有匹配的任务

            </p> : visibleRuns.map((r) => {
              const active = selectedId === r.id && comparePair.length < 2;
              const checkedCompare = compareIds.includes(r.id);
              const inProgress = r.status === 'running' || r.status === 'draining';
              return (
                <div
                  key={r.id}
                  onClick={() => { setSelectedId(r.id); setCompareIds([]); retry(); }}
                  className={`cursor-pointer px-4 py-3 transition-colors ${
                    active ? 'bg-brand/10 border-l-2 border-l-brand' : 'hover:bg-hover'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <input
                        type="checkbox"
                        checked={checkedCompare}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleCompare(r.id)}
                        title="勾选加入双报告对比"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-brand"
                      />
                      <button type="button" ref={active ? selectedButton : undefined} aria-pressed={active} title={r.name}
                        onClick={(event) => {
                          event.stopPropagation();
                          openFromKeyboard.current = event.detail === 0;
                          setSelectedId(r.id);
                          setCompareIds([]);
                          retry();
                        }}
                        className="line-clamp-2 min-w-0 flex-1 break-all text-left text-[13px] font-medium leading-snug text-ink focus-visible:ring-2 focus-visible:ring-brand">
                        {r.name}
                      </button>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <RunStatusBadge status={r.status} />
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          confirm({
                            title: '删除压测报告',
                            detail: `将永久删除「${r.name}」及该任务的全部快照、关联回执和提交索引。`,
                            accept: '确认删除',
                            run: () => handleDelete(r.id, r.name),
                          });
                        }}
                        disabled={inProgress}
                        title={inProgress ? '压测结束后才能删除报告' : '删除报告'}
                        className="rounded-[4px] p-1 text-ink-3 transition-colors hover:bg-danger/10 hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-1.5 pl-5.5 text-xs text-ink-3 tabular-nums">
                    {new Date(r.startedAt).toLocaleString('zh-CN')}
                  </div>

                  <div className="mt-1.5 flex items-center justify-between pl-5.5 text-xs text-ink-2 tabular-nums">
                    <span>{(r.summary?.totalPduSent ?? 0).toLocaleString()} PDU</span>
                    <span className="font-medium text-ok">
                      成功率 {r.summary?.totalPduSent && r.summary.submitSuccessRate!=null?r.summary.submitSuccessRate+"%":"—"}
                    </span>
                    <span>P95 {r.summary?.totalPduSent&&r.summary.submitLatency?.p95!=null?r.summary.submitLatency.p95+'ms':'—'}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Report Replay OR 2-Run Comparison Workbench */}
      <section className="min-w-0 space-y-5">
        {comparePair.length === 2 ? (
          <div className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
              <div className="flex items-center gap-2.5">
                <GitCompare className="h-4 w-4 text-brand" />
                <div>
                  <h2 className="text-base font-semibold text-ink">双报告并排对比</h2>
                  <p className="text-xs text-ink-3">
                    基准 A：{comparePair[0].name} vs 对比 B：{comparePair[1].name}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setCompareIds([])}
                className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-3 text-xs font-medium text-ink hover:bg-well"
              >
                <X className="h-3.5 w-3.5" />
                <span>退出对比</span>
              </button>
            </div>

            {/* Executive Delta Summary Strip */}
            {(() => {
              const rows = buildCompareRows(comparePair[0], comparePair[1]);
              const tpsRow = rows[2];
              const p95Row = rows[5];
              const dlvRow = rows[7];
              const tpsDiff = Number((tpsRow.valB - tpsRow.valA).toFixed(1));
              const tpsPct =
                tpsRow.valA > 0
                  ? `${tpsDiff >= 0 ? '+' : ''}${((tpsDiff / tpsRow.valA) * 100).toFixed(1)}%`
                  : '--';
              const p95Diff = Number((p95Row.valB - p95Row.valA).toFixed(2));
              const p95Pct =
                Number.isFinite(p95Diff) && p95Row.valA > 0
                  ? `${p95Diff >= 0 ? '+' : ''}${((p95Diff / p95Row.valA) * 100).toFixed(1)}%`
                  : '--';
              const dlvDiff = Number((dlvRow.valB - dlvRow.valA).toFixed(2));
              return (
                <div className="grid grid-cols-1 gap-px border-b border-line bg-line sm:grid-cols-3">
                  <div className="bg-bench/60 px-5 py-3">
                    <div className="text-xs text-ink-3">平均 PDU 吞吐变化</div>
                    <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                      <span
                        className={`text-lg font-semibold ${
                          tpsDiff >= 0 ? 'text-ok' : 'text-danger'
                        }`}
                      >
                        {tpsDiff >= 0 ? `+${tpsDiff}` : tpsDiff} PDU/s
                      </span>
                      <span className="text-xs text-ink-2">({tpsPct})</span>
                    </div>
                  </div>
                  <div className="bg-bench/60 px-5 py-3">
                    <div className="text-xs text-ink-3">Submit P95 延迟变化</div>
                    <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                      <span
                        className={`text-lg font-semibold ${
                          !Number.isFinite(p95Diff)?'text-ink-3':p95Diff <= 0 ? 'text-ok' : 'text-danger'
                        }`}
                      >
                        {!Number.isFinite(p95Diff)?'样本不足':(p95Diff>0?'+':'')+p95Diff+' ms'}
                      </span>
                      <span className="text-xs text-ink-2">({p95Pct})</span>
                    </div>
                  </div>
                  <div className="bg-bench/60 px-5 py-3">
                    <div className="text-xs text-ink-3">状态回执送达率变化</div>
                    <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                      <span
                        className={`text-lg font-semibold ${
                          !Number.isFinite(dlvDiff)?'text-ink-3':dlvDiff >= 0 ? 'text-ok' : 'text-danger'
                        }`}
                      >
                        {!Number.isFinite(dlvDiff)?"样本不足":dlvDiff === 0 ? '持平' : `${dlvDiff > 0 ? '+' : ''}${dlvDiff}%`}
                      </span>
                      <span className="text-xs text-ink-2">
                        {Number.isFinite(dlvDiff) && "("+dlvRow.valA+"% → "+dlvRow.valB+"%)"}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line bg-bench text-xs text-ink-2">
                    <th className="py-2.5 pl-5 pr-3 font-medium">核心指标</th>
                    <th className="px-3 py-2.5 font-medium">
                      基准 A（{comparePair[0].name}）
                    </th>
                    <th className="px-3 py-2.5 font-medium">
                      对比 B（{comparePair[1].name}）
                    </th>
                    <th className="py-2.5 pl-3 pr-5 text-right font-medium">
                      变化差值 (B - A)
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {buildCompareRows(comparePair[0], comparePair[1]).map((row) => {
                    const diff = Number((row.valB - row.valA).toFixed(2));
                    const pct =
                      row.valA !== 0
                        ? `${diff > 0 ? '+' : ''}${((diff / row.valA) * 100).toFixed(1)}%`
                        : null;
                    const improved =
                      diff === 0 ? null : row.higherIsBetter ? diff > 0 : diff < 0;
                    return (
                      <tr key={row.label} className="hover:bg-hover">
                        <td className="py-3 pl-5 pr-3 font-medium text-ink">
                          {row.label}
                        </td>
                        <td className="px-3 py-3 text-ink-2 tabular-nums">
                          {Number.isFinite(row.valA)?row.valA+' '+row.unit:'—'}
                        </td>
                        <td className="px-3 py-3 font-semibold text-ink tabular-nums">
                          {Number.isFinite(row.valB)?row.valB+' '+row.unit:'—'}
                        </td>
                        <td className="py-3 pl-3 pr-5 text-right tabular-nums">
                          {!Number.isFinite(diff)?"—":diff === 0 ? (
                            <span className="text-xs text-ink-3">持平</span>
                          ) : (
                            <span
                              className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-xs font-medium ${
                                improved
                                  ? 'bg-ok/12 text-ok'
                                  : 'bg-danger/12 text-danger'
                              }`}
                            >
                              <span>
                                {diff > 0 ? `+${diff}` : diff} {row.unit}
                              </span>
                              {pct && <span className="opacity-80">({pct})</span>}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : detailError ? (
          <div role="alert" className="p-6 text-sm text-danger">
            压测报告详情加载失败
            <button className="ml-3 text-brand underline" onClick={retry}>重试加载</button>
          </div>
        ) : selectedId && !detail ? (
          <p role="status" className="p-6 text-sm text-ink-2">正在加载报告详情…</p>
        ) : !detail ? (
          <div className="flex min-h-[260px] flex-col items-center justify-center rounded-[10px] border border-line bg-panel p-8 text-center shadow-panel">
            <p className="text-sm font-medium text-ink">{runs.length ? '未选中压测报告' : '完成首次压测后，可在这里查看结果'}</p>
            <p className="mt-1 text-xs text-ink-3">
              {runs.length ? '选择任务回放波形或导出报告，勾选两项可并排对比' :
                <button className="mt-2 rounded-md bg-brand px-4 py-2 text-white" onClick={() => onNavigate('loadtest')}>前往压测编排</button>}
            </p>
          </div>
        ) : (
          <>
            {/* Top Bar + Exports (Clean Single-Row Desktop Alignment) */}
            <div className="flex flex-col gap-3 rounded-[12px] border border-line bg-panel px-5 py-4 shadow-panel xl:flex-row xl:items-center xl:justify-between">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 ref={detailTitle} tabIndex={-1} className="truncate text-[15px] font-semibold text-ink">
                    {detail.run.name}
                  </h2>
                  <button className="text-xs text-brand" onClick={() => selectedButton.current?.focus()}>返回报告列表</button>
                  <RunStatusBadge status={detail.run.status} />
                  {summary?.sla?.enabled && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-xs font-medium ${
                        summary.sla.breached
                          ? 'border-danger/35 bg-danger/10 text-danger'
                          : 'border-ok/35 bg-ok/10 text-ok'
                      }`}
                    >
                      {summary.sla.breached ? (
                        <ShieldAlert className="h-3 w-3" />
                      ) : (
                        <ShieldCheck className="h-3 w-3" />
                      )}
                      <span>{summary.sla.breached ? 'SLA 未达标' : 'SLA 达标'}</span>
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-ink-3 tabular-nums">
                  <span className="font-mono">ID {detail.run.id}</span>
                  <span>采样 {detail.snapshots.length} 点</span>
                  <span>{new Date(detail.run.startedAt).toLocaleString('zh-CN')}</span>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {onRerunConfig && (
                  <button
                    type="button"
                    onClick={() => {
                      const apply = () => onRerunConfig(detail.run.config);
                      if (!hasDraft) return apply();
                      confirm({
                        title: '载入报告配置', detail: '将替换当前压测编排，载入后仍可恢复之前的草稿。',
                        accept: '确认载入', run: async () => apply(),
                      });
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-brand/40 bg-brand/10 px-3 text-xs font-medium text-brand transition-colors hover:bg-brand/15"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>以此配置复压</span>
                  </button>
                )}
                {detail.run.finishedAt&&<a className="work-action text-brand" href={'#studio?run='+encodeURIComponent(detail.run.id)}>生成交付报告</a>}
              <div className="inline-flex h-8 divide-x divide-line overflow-hidden rounded-[6px] border border-line-strong bg-bench">
                  {(['json', 'csv', 'html'] as const).map((fmt) => {
                    const exportUrl = api.getRunExportUrl(detail.run.id, fmt);
                    return (
                      <a
                        key={fmt}
                        href={exportUrl}
                        download
                        onClick={(e) => {
                          e.preventDefault();
                          void download(exportUrl, `sms-lab-report-${detail.run.id}.${fmt}`);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 text-xs font-medium uppercase text-ink transition-colors hover:bg-panel hover:text-brand"
                      >
                        <Download className="h-3 w-3" />
                        <span>导出 {fmt}</span>
                      </a>
                    );
                  })}
                </div>
              </div>
            </div>

            {summary?.failureReason && (
              <div className="rounded-[8px] border border-danger/35 bg-danger/10 px-4 py-2.5 text-xs text-danger">
                {summary.failureReason}
              </div>
            )}

            {summary?.sla?.breached && summary.sla.reasons.length > 0 && (
              <div className="rounded-[8px] border border-danger/35 bg-danger/10 px-4 py-2.5 text-xs text-danger">
                <strong>SLA 违例触发详情：</strong>
                {summary.sla.reasons.join('；')}
              </div>
            )}

            {/* Summary Ledger */}
            <div className="report-ledger grid grid-cols-2 gap-px overflow-hidden rounded-[10px] border border-line bg-line shadow-panel sm:grid-cols-4">
              <div className="bg-panel p-4">
                <div className="text-xs text-ink-3">总 PDU / 逻辑短信</div>
                <div className="mt-1 font-mono text-lg font-semibold text-ink tabular-nums">
                  {summary?.totalPduSent ?? 0} / {summary?.totalLogicalSent ?? 0}
                </div>
              </div>
              <div className="bg-panel p-4">
                <div className="text-xs text-ink-3">提交成功率</div>
                <div className="mt-1 font-mono text-lg font-semibold text-ok tabular-nums">
                  {summary?.totalPduSent && summary.submitSuccessRate!=null?summary.submitSuccessRate+"%":"—"}
                </div>
              </div>
              <div className="bg-panel p-4">
                <div className="text-xs text-ink-3">Submit P95 / P99</div>
                <div className="mt-1 font-mono text-lg font-semibold text-warn tabular-nums">
                  {summary?.totalPduSent&&summary.submitLatency?(summary.submitLatency.p95??'—')+' / '+(summary.submitLatency.p99??'—')+' ms':'—'}
                </div>
              </div>
              <div className="bg-panel p-4">
                <div className="text-xs text-ink-3">回执送达率</div>
                <div className="mt-1 font-mono text-lg font-semibold text-brand tabular-nums">
                  {rateText(flow?.delivery)} ({summary?.totalReportsDelivered ?? 0})
                </div>
              </div>
            </div>

            <div className="report-totals flex flex-wrap items-center gap-3 rounded-lg border border-line bg-panel p-3 text-xs text-ink-2">
              <span>端到端成功率（按提交号码人次） <strong>{rateText(flow?.end)}</strong></span>
              <span>回执回收率（按返回标识） <strong>{rateText(flow?.recovery)}</strong></span>
              <span>唯一回执 {summary?.totalReportsUnique ?? summary?.totalReportsReceived ?? 0}</span>
              <span>待回收 {summary?.pendingReports ?? 0}</span>
              <span>重复 {summary?.totalReportsDuplicate ?? 0}</span>
              <span>冲突 {summary?.totalReportConflicts ?? 0}</span>
              <span>已修正 {summary?.totalReportCorrections ?? 0}</span>
              <span>{detail.run.config.executionMode==='performance'?'运行期计费估算':'计费'} {summary?.totalBilledCost ?? 0}</span>
              <span className="text-brand">迟到补记 {summary?.lateReports ?? 0}</span>
              {detail.run.config.executionMode==='performance' ?
                <span className="text-warn">极限性能模式未保留提交索引，无法补记历史回执。</span> :
              <button className="ml-auto font-medium text-brand" onClick={() => {
                setReceiptRun(detail.run.id); setReportDomain('receipts');
              }}>查看任务回执 →</button>}
              {!!(summary?.lateReports || summary?.totalReportCorrections) && <p className="w-full">汇总已更新，原始时序、延迟和失败样本保留运行期记录。</p>}
            </div>
            {/* Theme-aware Scope Chart Replay */}
            <div className="scope-surface rounded-[10px] border border-scope-line bg-scope p-4 text-scope-ink">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 text-xs font-medium text-scope-ink-3">
                  <span>历史吞吐波形回放</span>
                  <span className="font-mono text-[11px] tabular-nums">
                    ({windowedSnapshots.length} / {rawSnapshots.length}s)
                  </span>
                </div>
                <TimeWindowSelector
                  value={replayWindowSec}
                  onChange={setReplayWindowSec}
                  includeAll
                  ariaLabel="历史波形采样时间窗口"
                />
              </div>
              <div className="h-64 rounded-[6px] border border-scope-line bg-scope-canvas p-2">
                {chartData.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-xs text-scope-ink-3">
                    该历史任务暂无每秒时序采样数据
                  </div>
                ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData}>
                    <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                    <XAxis
                      dataKey="elapsedSec"
                      type="number"
                      domain={['dataMin', 'dataMax']}
                      tickFormatter={(v) => formatElapsedAxis(Number(v), useClockAxis)}
                      stroke="var(--scope-axis)"
                      fontSize={11}
                      minTickGap={32}
                    />
                    <YAxis stroke="var(--scope-axis)" fontSize={11} />
                    <Tooltip
                      labelFormatter={(v) =>
                        useClockAxis
                          ? `时间 ${formatElapsedAxis(Number(v), true)}`
                          : `第 ${v} 秒`
                      }
                      contentStyle={{
                        backgroundColor: 'var(--scope-tooltip-bg)',
                        borderColor: 'var(--scope-tooltip-border)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: 'var(--scope-tooltip-ink)',
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Area
                      type="monotone"
                      dataKey="pduTps"
                      name="PDU TPS"
                      stroke="var(--scope-sky)"
                      fill="var(--scope-sky)"
                      fillOpacity={0.18}
                      isAnimationActive={false}
                    />
                    <Area
                      type="monotone"
                      dataKey="respTps"
                      name="响应 TPS"
                      stroke="var(--scope-ok)"
                      fill="transparent"
                      isAnimationActive={false}
                    />
                    <Area
                      type="monotone"
                      dataKey="reportTps"
                      name="回执 TPS"
                      stroke="var(--scope-violet)"
                      fill="transparent"
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
                )}
              </div>
            </div>

            {/* Deep Performance Analytics (Throughput, Success/Failure & Latency Distribution) */}
            <PerformanceAnalysisPanel
              snapshot={summary ?? null}
              snapshots={windowedSnapshots}
              live={false}
            />

            {/* Per-Channel Summary + Error Code Breakdown */}
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.7fr_1fr]">
              <div className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
                <div className="border-b border-line px-4 py-3 text-sm font-semibold text-ink">
                  分通道统计明细
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[13px]">
                    <thead>
                      <tr className="border-b border-line bg-bench text-xs text-ink-2">
                        <th className="py-2 pl-4 pr-3 font-medium">通道</th>
                        <th className="px-3 py-2 font-medium">协议</th>
                        <th className="px-3 py-2 font-medium">逻辑短信</th>
                        <th className="px-3 py-2 font-medium">PDU 成功 / 失败</th>
                        <th className="py-2 pl-3 pr-4 font-medium">回执送达 / 接收</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {(summary?.channelMetrics ?? []).map((c) => (
                        <tr key={c.channelId} className="hover:bg-hover">
                          <td className="py-2.5 pl-4 pr-3 font-medium text-ink">
                            {c.channelName}
                          </td>
                          <td className="px-3 py-2.5">
                            <ProtocolBadge protocol={c.protocol} />
                          </td>
                          <td className="px-3 py-2.5 font-mono tabular-nums">
                            {c.logicalSent}
                          </td>
                          <td className="px-3 py-2.5 font-mono tabular-nums">
                            <span className="text-ok">{c.pduSuccess}</span>
                            <span className="mx-1 text-line-strong">/</span>
                            <span className="text-danger">{c.pduFailed}</span>
                          </td>
                          <td className="py-2.5 pl-3 pr-4 font-mono tabular-nums">
                            {c.reportsDelivered} / {c.reportsReceived}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="rounded-[10px] border border-line bg-panel shadow-panel">
                <div className="border-b border-line px-4 py-3 text-sm font-semibold text-ink">
                  错误码汇总
                </div>
                <div className="p-4">
                  {errorEntries.length === 0 ? (
                    <div className="rounded-[6px] border border-ok/30 bg-ok/10 px-4 py-5 text-center text-xs font-medium text-ok">
                      全程无错误码 (0 errors)
                    </div>
                  ) : (
                    <div className="space-y-2 text-xs">
                      {errorEntries.map(([code, cnt]) => (
                        <div
                          key={code}
                          className="flex items-center justify-between rounded-[5px] border border-line bg-bench px-3 py-2 font-mono"
                        >
                          <span className="text-danger">{code}</span>
                          <span className="font-semibold text-ink tabular-nums">
                            {cnt}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {(detail.run.failedSamples?.length ?? 0) > 0 && (
              <div className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
                <div className="flex items-center justify-between border-b border-line px-4 py-3">
                  <h3 className="text-sm font-semibold text-ink">
                    失败与异常回执样本明细 ({detail.run.failedSamples!.length})
                  </h3>
                  <span className="text-xs text-ink-3">最多留样最近 100 条异常</span>
                </div>
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 border-b border-line bg-bench text-ink-2">
                      <tr>
                        <th className="py-2 pl-4 pr-2 font-medium">时间</th>
                        <th className="px-2 py-2 font-medium">协议</th>
                        <th className="px-2 py-2 font-medium">阶段</th>
                        <th className="px-2 py-2 font-medium">错误码</th>
                        <th className="px-2 py-2 font-medium">号码 / MsgID</th>
                        <th className="py-2 pl-2 pr-4 font-medium">诊断说明</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {detail.run.failedSamples!.map((f) => (
                        <tr key={f.id} className="hover:bg-hover">
                          <td className="whitespace-nowrap py-2 pl-4 pr-2 font-mono text-[11px] text-ink-3 tabular-nums">
                            {new Date(f.timestamp).toLocaleTimeString('zh-CN')}
                          </td>
                          <td className="px-2 py-2">
                            <ProtocolBadge protocol={f.protocol} />
                          </td>
                          <td className="px-2 py-2 text-ink-2">
                            {f.kind === 'report_failed'
                              ? '状态回执'
                              : f.kind === 'timeout'
                                ? '提交超时'
                                : f.kind === 'net_error'
                                  ? '网络异常'
                                  : 'Submit 拒收'}
                          </td>
                          <td className="px-2 py-2 font-mono font-semibold text-danger">
                            {f.code}
                          </td>
                          <td className="px-2 py-2 font-mono text-[11px] text-ink-2">
                            {f.phone || f.msgId || '-'}
                          </td>
                          <td className="py-2 pl-2 pr-4 text-ink-2">
                            {f.message || '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </section>
        </div>
      )}
    </div>
  );
}
