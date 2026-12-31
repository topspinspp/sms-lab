import { useMemo, useState } from 'react';
import type { LatencyBucket, LatencyStats, MetricsSnapshot } from '@sms-lab/shared';
import { Activity, AlertTriangle, BarChart3, Clock, Gauge, TrendingUp } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { downsampleSeries, formatElapsedAxis } from './TimeWindowSelector.tsx';

type LatencyKind = 'submit' | 'report';

function getBucketColor(idx: number, total: number): string {
  const ratio = total > 1 ? idx / (total - 1) : 0;
  if (ratio <= 0.25) return 'var(--scope-ok)';
  if (ratio <= 0.55) return 'var(--scope-sky)';
  if (ratio <= 0.8) return 'var(--scope-warn)';
  return 'var(--scope-danger)';
}

function formatDurationCompact(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ${s}s`;
}

function classifyFailures(snapshot: MetricsSnapshot): {
  rejected: number;
  timeout: number;
  netErr: number;
  reportFailed: number;
} {
  let netErr = 0;
  for (const [k, cnt] of Object.entries(snapshot.errorCodes ?? {})) {
    const upper = k.toUpperCase();
    if (upper.endsWith(':NET_ERR') || upper.includes('ECONN') || upper.includes('ENCODE_ERROR')) {
      netErr += cnt;
    }
  }
  const timeout = snapshot.totalSubmitTimeout ?? 0;
  const totalSubmitFailed = snapshot.totalPduFailed ?? 0;
  const clampedNet = Math.min(netErr, Math.max(0, totalSubmitFailed - timeout));
  const rejected = Math.max(0, totalSubmitFailed - timeout - clampedNet);
  const reportFailed = snapshot.totalReportsFailed ?? 0;
  return { rejected, timeout, netErr: clampedNet, reportFailed };
}

export function PerformanceAnalysisPanel({
  snapshot,
  snapshots,
  live = false,
}: {
  snapshot: MetricsSnapshot | null;
  snapshots: MetricsSnapshot[];
  live?: boolean;
}) {
  const [latencyKind, setLatencyKind] = useState<LatencyKind>('submit');

  const throughputStats = useMemo(() => {
    if (!snapshot) {
      return {
        avgPduTps: 0,
        avgLogicalTps: 0,
        avgSmsTps: 0,
        peakPduTps: 0,
        peakLogicalTps: 0,
        peakSmsTps: 0,
        peakRespTps: 0,
        peakReportTps: 0,
        totalSmsCount: 0,
        hasBatchedSms: false,
        targetAchievementPct: 0,
      };
    }
    const elapsedSec = Math.max(0.05, (snapshot.elapsedMs || 0) / 1000);
    const avgPduTps =
      snapshot.avgPduTps !== undefined
        ? snapshot.avgPduTps
        : Number((snapshot.totalPduSent / elapsedSec).toFixed(1));
    const avgLogicalTps =
      snapshot.avgLogicalTps !== undefined
        ? snapshot.avgLogicalTps
        : Number((snapshot.totalLogicalSent / elapsedSec).toFixed(1));
    const totalSmsCount = snapshot.totalSmsCount ?? snapshot.totalPduSent;
    const avgSmsTps =
      snapshot.avgSmsTps !== undefined
        ? snapshot.avgSmsTps
        : Number((totalSmsCount / elapsedSec).toFixed(1));

    let peakPdu = snapshot.peakPduTps ?? snapshot.pduTps;
    let peakLogical = snapshot.peakLogicalTps ?? snapshot.logicalTps;
    let peakSms = snapshot.peakSmsTps ?? snapshot.smsTps ?? peakPdu;
    let peakResp = snapshot.peakRespTps ?? snapshot.respTps;
    let peakReport = snapshot.peakReportTps ?? snapshot.reportTps;
    for (let i = 0; i < snapshots.length; i++) {
      const pt = snapshots[i];
      if (pt.pduTps > peakPdu) peakPdu = pt.pduTps;
      if (pt.logicalTps > peakLogical) peakLogical = pt.logicalTps;
      if ((pt.smsTps ?? 0) > peakSms) peakSms = pt.smsTps ?? 0;
      if (pt.respTps > peakResp) peakResp = pt.respTps;
      if (pt.reportTps > peakReport) peakReport = pt.reportTps;
    }

    const actualForTarget =
      snapshot.rateLimitUnit === 'sms'
        ? avgSmsTps
        : snapshot.rateLimitUnit === 'pdu'
          ? avgPduTps
          : avgLogicalTps;
    const targetAchievementPct =
      snapshot.targetQps > 0
        ? Math.min(200, Number(((actualForTarget / snapshot.targetQps) * 100).toFixed(1)))
        : 0;

    return {
      avgPduTps,
      avgLogicalTps,
      avgSmsTps,
      peakPduTps: Number(peakPdu.toFixed(1)),
      peakLogicalTps: Number(peakLogical.toFixed(1)),
      peakSmsTps: Number(peakSms.toFixed(1)),
      peakRespTps: Number(peakResp.toFixed(1)),
      peakReportTps: Number(peakReport.toFixed(1)),
      totalSmsCount,
      hasBatchedSms: totalSmsCount > snapshot.totalPduSent,
      targetAchievementPct,
    };
  }, [snapshot, snapshots]);

  const failureBreakdown = useMemo(
    () =>
      snapshot
        ? classifyFailures(snapshot)
        : { rejected: 0, timeout: 0, netErr: 0, reportFailed: 0 },
    [snapshot]
  );

  const activeLatency: LatencyStats | undefined = snapshot
    ? latencyKind === 'submit'
      ? snapshot.submitLatency
      : snapshot.reportLatency
    : undefined;

  const bucketRows = useMemo(() => {
    const raw: LatencyBucket[] = activeLatency?.buckets ?? [];
    let cum = 0;
    return raw.map((b, idx) => {
      cum = Math.min(100, Number((cum + b.pct).toFixed(2)));
      return {
        ...b,
        cumPct: cum,
        color: getBucketColor(idx, raw.length),
      };
    });
  }, [activeLatency]);

  const trendData = useMemo(() => {
    if (snapshots.length < 2) return [];
    const maxSec = Math.round(snapshots[snapshots.length - 1].elapsedMs / 1000);
    const useClock = maxSec >= 120;
    const raw = snapshots.map((pt, idx) => {
      const prev = idx > 0 ? snapshots[idx - 1] : null;
      const deltaFail = prev ? Math.max(0, pt.totalPduFailed - prev.totalPduFailed) : pt.totalPduFailed;
      const deltaTimeout = prev
        ? Math.max(0, pt.totalSubmitTimeout - prev.totalSubmitTimeout)
        : pt.totalSubmitTimeout;
      const deltaRptFail = prev
        ? Math.max(0, pt.totalReportsFailed - prev.totalReportsFailed)
        : pt.totalReportsFailed;
      return {
        sec: formatElapsedAxis(pt.elapsedMs / 1000, useClock),
        submitSuccessRate: pt.submitSuccessRate,
        reportDeliveryRate: pt.reportDeliveryRate,
        deltaFail,
        deltaTimeout,
        deltaRptFail,
      };
    });
    return downsampleSeries(raw, 180, (chunk) => {
      let minSubmitRate = 100;
      let minReportRate = 100;
      let sumFail = 0;
      let sumTimeout = 0;
      let sumRptFail = 0;
      for (const c of chunk) {
        if (c.submitSuccessRate < minSubmitRate) minSubmitRate = c.submitSuccessRate;
        if (c.reportDeliveryRate < minReportRate) minReportRate = c.reportDeliveryRate;
        sumFail += c.deltaFail;
        sumTimeout += c.deltaTimeout;
        sumRptFail += c.deltaRptFail;
      }
      return {
        sec: chunk[chunk.length - 1].sec,
        submitSuccessRate: Number(minSubmitRate.toFixed(2)),
        reportDeliveryRate: Number(minReportRate.toFixed(2)),
        deltaFail: sumFail,
        deltaTimeout: sumTimeout,
        deltaRptFail: sumRptFail,
      };
    });
  }, [snapshots]);

  if (!snapshot) {
    return (
      <section className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-brand" />
            <h2 className="text-sm font-semibold text-ink">性能数据分析（速率 · 成功率 · 失败 · 延迟分布）</h2>
          </div>
          <span className="text-xs text-ink-3">待压测数据</span>
        </div>
        <div className="px-4 py-8 text-center text-xs text-ink-3">
          启动任意压测任务后，将在此实时展示全程平均/峰值速率、成功率与失败分类剖析、Submit/回执各时间延迟分布直方图及累计占比 (CDF)
        </div>
      </section>
    );
  }

  const totalCompleted = snapshot.totalPduSuccess + snapshot.totalPduFailed;
  const failRatePct =
    totalCompleted > 0 ? Number(((snapshot.totalPduFailed / totalCompleted) * 100).toFixed(2)) : 0;
  const okBarPct = totalCompleted > 0 ? (snapshot.totalPduSuccess / totalCompleted) * 100 : 100;
  const timeoutBarPct = totalCompleted > 0 ? (failureBreakdown.timeout / totalCompleted) * 100 : 0;
  const rejectAndNetBarPct = Math.max(0, 100 - okBarPct - timeoutBarPct);

  const achievementColor =
    throughputStats.targetAchievementPct >= 90
      ? 'text-ok'
      : throughputStats.targetAchievementPct >= 65
        ? 'text-warn'
        : 'text-danger';
  const achievementBarColor =
    throughputStats.targetAchievementPct >= 90
      ? 'bg-ok'
      : throughputStats.targetAchievementPct >= 65
        ? 'bg-warn'
        : 'bg-danger';

  const hasBuckets = bucketRows.length > 0;
  const activeSampleCount = activeLatency?.count ?? (latencyKind === 'submit' ? snapshot.totalPduSuccess : snapshot.totalReportsReceived);

  return (
    <section className="space-y-5">
      {/* Unified Performance Analytics Container (Throughput + Failure + Latency) */}
      <div className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
        {/* Top Summary Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <BarChart3 className="h-4 w-4 text-brand" />
            <h2 className="text-sm font-semibold text-ink">性能数据分析看板</h2>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                live ? 'text-ok' : 'text-ink-3'
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${live ? 'animate-pulse bg-ok' : 'bg-line-strong'}`} />
              <span>{live ? '实时采样分析中' : '全量汇总分析'}</span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-ink-2 tabular-nums">
            <span>耗时 {formatDurationCompact(snapshot.elapsedMs)}</span>
            <span>完成提交 {totalCompleted.toLocaleString()} PDU</span>
            <span>
              成功率 <strong className={failRatePct > 0 ? 'text-warn' : 'text-ok'}>{snapshot.submitSuccessRate}%</strong>
            </span>
            <span>
              均值速率 <strong className="text-brand">{throughputStats.avgPduTps} PDU/s</strong>
            </span>
          </div>
        </div>

        {/* Row 1: Throughput Analytics + Success/Failure Breakdown (Hairline Split, Zero Nested Card Cages) */}
        <div className="grid grid-cols-1 divide-y divide-line border-b border-line xl:grid-cols-2 xl:divide-x xl:divide-y-0">
          {/* Throughput Analytics Pane */}
          <div className="flex flex-col justify-between gap-4 p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
                <Gauge className="h-4 w-4 text-brand" />
                <span>速率性能分析</span>
              </div>
              <span className="text-xs text-ink-3 tabular-nums whitespace-nowrap">
                目标 {snapshot.targetQps}{' '}
                {snapshot.rateLimitUnit === 'sms'
                  ? '条/s'
                  : snapshot.rateLimitUnit === 'pdu'
                    ? 'PDU/s'
                    : '逻辑条/s'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[8px] border border-line bg-line sm:grid-cols-4">
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">平均 PDU 速率</div>
                <div className="mt-1 text-lg font-semibold text-brand tabular-nums whitespace-nowrap">
                  {throughputStats.avgPduTps}
                </div>
                <div className="text-[11px] text-ink-3">PDU/s</div>
              </div>
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">峰值 PDU 速率</div>
                <div className="mt-1 text-lg font-semibold text-ink tabular-nums whitespace-nowrap">
                  {throughputStats.peakPduTps}
                </div>
                <div className="text-[11px] text-ink-3 tabular-nums">当前 {snapshot.pduTps}/s</div>
              </div>
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">平均逻辑速率</div>
                <div className="mt-1 text-lg font-semibold text-ok tabular-nums whitespace-nowrap">
                  {throughputStats.avgLogicalTps}
                </div>
                <div className="text-[11px] text-ink-3 tabular-nums">峰值 {throughputStats.peakLogicalTps}/s</div>
              </div>
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">目标达成率</div>
                <div className={`mt-1 text-lg font-semibold tabular-nums whitespace-nowrap ${achievementColor}`}>
                  {snapshot.targetQps > 0 ? `${throughputStats.targetAchievementPct}%` : '--'}
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-well">
                  <div
                    className={`h-full ${achievementBarColor}`}
                    style={{ width: `${Math.min(100, throughputStats.targetAchievementPct)}%` }}
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 border-t border-line/70 pt-3 text-xs tabular-nums">
              <div className="min-w-0">
                <div className="text-ink-3">响应峰值</div>
                <div className="mt-0.5 font-semibold text-ink whitespace-nowrap">
                  {throughputStats.peakRespTps} <span className="font-normal text-ink-3">/s</span>
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-ink-3">回执峰值</div>
                <div className="mt-0.5 font-semibold text-ink whitespace-nowrap">
                  {throughputStats.peakReportTps} <span className="font-normal text-ink-3">/s</span>
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-ink-3 whitespace-nowrap">
                  {throughputStats.hasBatchedSms ? '折合短信速率' : '发送总量'}
                </div>
                <div className="mt-0.5 font-semibold text-ink whitespace-nowrap">
                  {throughputStats.hasBatchedSms
                    ? `${throughputStats.avgSmsTps}/s`
                    : snapshot.totalPduSent.toLocaleString()}
                </div>
                {throughputStats.hasBatchedSms && (
                  <div className="text-[11px] text-ink-3 whitespace-nowrap">
                    峰值 {throughputStats.peakSmsTps}/s
                  </div>
                )}
              </div>
            </div>

            {throughputStats.hasBatchedSms && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] bg-brand/8 px-3 py-1.5 text-xs text-brand tabular-nums">
                <span>
                  共 {snapshot.totalPduSent.toLocaleString()} 次请求 · 折合 {throughputStats.totalSmsCount.toLocaleString()} 条接收短信
                </span>
                <span className="font-medium whitespace-nowrap">
                  均值 {(throughputStats.totalSmsCount / Math.max(1, snapshot.totalPduSent)).toFixed(1)} 条/请求
                </span>
              </div>
            )}
          </div>

          {/* Success Rate & Failure Classification Pane */}
          <div className="flex flex-col justify-between gap-4 p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
                <AlertTriangle className="h-4 w-4 text-warn" />
                <span>成功率与失败构成分析</span>
              </div>
              <span className="text-xs text-ink-3 tabular-nums whitespace-nowrap">
                失败率 {failRatePct}% · 回执异常 {failureBreakdown.reportFailed}
              </span>
            </div>

            {/* Stacked Success / Failure Bar */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs tabular-nums">
                <span className="text-ink-2">
                  Submit 提交构成（成功 <strong className="text-ok">{snapshot.totalPduSuccess.toLocaleString()}</strong> / 失败{' '}
                  <strong className="text-danger">{snapshot.totalPduFailed.toLocaleString()}</strong>）
                </span>
                <span className="font-semibold text-ok">{snapshot.submitSuccessRate}%</span>
              </div>
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-well">
                <div className="h-full bg-ok" style={{ width: `${okBarPct}%` }} title={`成功 ${snapshot.submitSuccessRate}%`} />
                <div className="h-full bg-warn" style={{ width: `${timeoutBarPct}%` }} title={`超时 ${failureBreakdown.timeout}`} />
                <div className="h-full bg-danger" style={{ width: `${rejectAndNetBarPct}%` }} title={`拒收/网络错 ${failureBreakdown.rejected + failureBreakdown.netErr}`} />
              </div>
              <div className="flex items-center justify-between text-xs text-ink-3 tabular-nums">
                <span>
                  回执送达率：<strong className="text-brand">{snapshot.totalReportsDelivered + snapshot.totalReportsFailed ? snapshot.reportDeliveryRate + '%' : '无数据'}</strong>（DELIVRD{' '}
                  {snapshot.totalReportsDelivered.toLocaleString()} / 最终状态 {(snapshot.totalReportsDelivered + snapshot.totalReportsFailed).toLocaleString()}）
                </span>
                <span>在途 {snapshot.pendingReports}</span>
              </div>
            </div>

            {/* 4-Way Failure Classification Hairline Strip */}
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[8px] border border-line bg-line sm:grid-cols-4">
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">业务/协议拒收</div>
                <div className={`mt-1 text-base font-semibold tabular-nums ${failureBreakdown.rejected > 0 ? 'text-danger' : 'text-ink-2'}`}>
                  {failureBreakdown.rejected}
                </div>
                <div className="text-[11px] text-ink-3 tabular-nums">
                  {totalCompleted > 0 ? `${((failureBreakdown.rejected / totalCompleted) * 100).toFixed(2)}%` : '0.00%'}
                </div>
              </div>
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">提交超时</div>
                <div className={`mt-1 text-base font-semibold tabular-nums ${failureBreakdown.timeout > 0 ? 'text-warn' : 'text-ink-2'}`}>
                  {failureBreakdown.timeout}
                </div>
                <div className="text-[11px] text-ink-3 tabular-nums">
                  {totalCompleted > 0 ? `${((failureBreakdown.timeout / totalCompleted) * 100).toFixed(2)}%` : '0.00%'}
                </div>
              </div>
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">网络/编解码</div>
                <div className={`mt-1 text-base font-semibold tabular-nums ${failureBreakdown.netErr > 0 ? 'text-danger' : 'text-ink-2'}`}>
                  {failureBreakdown.netErr}
                </div>
                <div className="text-[11px] text-ink-3 tabular-nums">
                  {totalCompleted > 0 ? `${((failureBreakdown.netErr / totalCompleted) * 100).toFixed(2)}%` : '0.00%'}
                </div>
              </div>
              <div className="bg-bench/65 px-3 py-2.5">
                <div className="text-xs text-ink-3">回执状态异常</div>
                <div className={`mt-1 text-base font-semibold tabular-nums ${failureBreakdown.reportFailed > 0 ? 'text-danger' : 'text-ink-2'}`}>
                  {failureBreakdown.reportFailed}
                </div>
                <div className="text-[11px] text-ink-3 tabular-nums">
                  {(snapshot.totalReportsUnique ?? snapshot.totalReportsReceived) > 0
                    ? `${((failureBreakdown.reportFailed / (snapshot.totalReportsUnique ?? snapshot.totalReportsReceived)) * 100).toFixed(2)}%`
                    : '0.00%'}
                </div>
              </div>
            </div>

            {Object.keys(snapshot.errorCodes ?? {}).length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line/70 pt-2.5 text-xs">
                <span className="text-ink-3">错误码明细</span>
                {Object.entries(snapshot.errorCodes)
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 6)
                  .map(([code, cnt]) => (
                    <span
                      key={code}
                      className="rounded-[4px] bg-danger/10 px-2 py-0.5 font-mono text-xs text-danger tabular-nums"
                    >
                      {code} ×{cnt}
                    </span>
                  ))}
              </div>
            )}
          </div>
        </div>

        {/* Row 2: Latency Distribution Histogram + Percentiles Table */}
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
                <Clock className="h-4 w-4 text-brand" />
                <span>各时间延迟分布与分位数分析</span>
              </div>
              <div className="flex items-center gap-0.5 rounded-[6px] border border-line bg-well p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setLatencyKind('submit')}
                  className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                    latencyKind === 'submit'
                      ? 'bg-panel text-ink shadow-xs'
                      : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  Submit 响应延迟
                </button>
                <button
                  type="button"
                  onClick={() => setLatencyKind('report')}
                  className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                    latencyKind === 'report'
                      ? 'bg-panel text-ink shadow-xs'
                      : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  状态回执延迟
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-2 tabular-nums">
              <span>样本 {activeSampleCount.toLocaleString()}</span>
              <span>均值 {activeLatency?.avg ?? 0}ms</span>
              {activeLatency?.stdDev !== undefined && <span>σ {activeLatency.stdDev}ms</span>}
              <span>区间 {activeLatency?.min ?? 0}–{activeLatency?.max ?? 0}ms</span>
            </div>
          </div>

          {/* Percentile Ribbon */}
          <div className="grid grid-cols-4 gap-px border-b border-line bg-line text-center text-xs tabular-nums sm:grid-cols-7">
            {[
              { label: 'Min', val: activeLatency?.min ?? 0, cls: 'text-ok' },
              { label: 'P50', val: activeLatency?.p50 ?? 0, cls: 'text-ink' },
              { label: 'P75', val: activeLatency?.p75 ?? activeLatency?.p50 ?? 0, cls: 'text-ink' },
              { label: 'P90', val: activeLatency?.p90 ?? 0, cls: 'text-brand' },
              { label: 'P95', val: activeLatency?.p95 ?? 0, cls: 'text-warn' },
              { label: 'P99', val: activeLatency?.p99 ?? 0, cls: 'text-danger' },
              { label: 'Max', val: activeLatency?.max ?? 0, cls: 'text-danger' },
            ].map((item) => (
              <div key={item.label} className="bg-bench/60 px-2.5 py-2.5">
                <div className="text-[11px] font-medium text-ink-3">{item.label}</div>
                <div className={`mt-0.5 text-sm font-semibold ${item.cls}`}>{item.val} ms</div>
              </div>
            ))}
          </div>

          {/* Histogram + Distribution Ledger */}
          {!hasBuckets ? (
            <div className="px-5 py-7 text-center text-xs text-ink-3">
              该历史报告为旧版采样数据，仅包含分位摘要（新发起的压测将自动采集全量精确时间区间分布直方图）
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 p-5 xl:grid-cols-[1.3fr_1fr]">
              <div className="scope-surface rounded-[8px] border border-scope-line bg-scope p-3.5">
                <div className="mb-2.5 flex items-center justify-between text-xs text-scope-ink-3">
                  <span>
                    {latencyKind === 'submit'
                      ? 'Submit 响应延迟分桶分布'
                      : '状态回执延迟分桶分布'}
                  </span>
                  <span className="tabular-nums">单位：ms / 笔数</span>
                </div>
                <div className="h-[236px] rounded-[6px] border border-scope-line bg-scope-canvas p-2">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={bucketRows} margin={{ top: 8, right: 10, left: 0, bottom: 16 }}>
                      <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" vertical={false} />
                      <XAxis
                        dataKey="label"
                        stroke="var(--scope-axis)"
                        fontSize={11}
                        interval={0}
                        angle={-24}
                        textAnchor="end"
                        height={36}
                        tickMargin={6}
                        tickFormatter={(v: string) =>
                          v.replace(/ms/g, '').replace('1000', '1s').replace('5000', '5s')
                        }
                        tick={{ fill: 'var(--scope-axis)' }}
                      />
                      <YAxis
                        stroke="var(--scope-axis)"
                        fontSize={11}
                        allowDecimals={false}
                        width={46}
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: 'var(--scope-tooltip-bg)',
                          borderColor: 'var(--scope-tooltip-border)',
                          borderRadius: '6px',
                          fontSize: '12px',
                          color: 'var(--scope-tooltip-ink)',
                        }}
                        formatter={(value, _name, item) => {
                          const row = item?.payload as
                            | { pct?: number; cumPct?: number }
                            | undefined;
                          return [
                            `${value} 笔（占比 ${row?.pct ?? 0}% · 累计 ${row?.cumPct ?? 0}%）`,
                            '分布统计',
                          ];
                        }}
                      />
                      <Bar dataKey="count" name="请求笔数" radius={[4, 4, 0, 0]} isAnimationActive={false}>
                        {bucketRows.map((entry) => (
                          <Cell key={entry.label} fill={entry.color} fillOpacity={0.88} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="overflow-x-auto rounded-[8px] border border-line bg-bench/35">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-line bg-bench text-ink-2">
                      <th className="py-2.5 pl-3.5 pr-2 font-medium">时间区间</th>
                      <th className="px-2 py-2.5 text-right font-medium">笔数</th>
                      <th className="px-2 py-2.5 text-right font-medium">占比</th>
                      <th className="py-2.5 pl-2 pr-3.5 text-right font-medium">累计占比</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/60 tabular-nums">
                    {bucketRows.map((row) => (
                      <tr key={row.label} className="hover:bg-hover">
                        <td className="py-2 pl-3.5 pr-2 font-medium text-ink">{row.label}</td>
                        <td className="px-2 py-2 text-right text-ink-2">{row.count.toLocaleString()}</td>
                        <td className="px-2 py-2 text-right">
                          <div className="inline-flex items-center gap-2">
                            <div className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-well sm:block">
                              <div
                                className="h-full rounded-full"
                                style={{ width: `${Math.min(100, row.pct)}%`, backgroundColor: row.color }}
                              />
                            </div>
                            <span className="w-11 text-right font-medium text-ink">{row.pct.toFixed(1)}%</span>
                          </div>
                        </td>
                        <td className="py-2 pl-2 pr-3.5 text-right text-ink-3">{row.cumPct.toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Row 3: Success Rate & Failure Spike Trend (when time series >= 2 points) */}
      {trendData.length >= 2 && (
        <div className="scope-surface overflow-hidden rounded-[12px] border border-scope-line bg-scope p-4 text-scope-ink">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-scope-ink">
              <TrendingUp className="h-4 w-4 text-scope-ok" />
              <span>成功率与每秒失败趋势分析</span>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs text-scope-ink-3">
              <Activity className="h-3.5 w-3.5 text-scope-ok" />
              左轴：成功率 (%) · 右轴：每秒新增失败/超时
            </span>
          </div>
          <div className="h-[200px] rounded-[6px] border border-scope-line bg-scope-canvas p-2">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={trendData} margin={{ top: 6, right: 8, left: 0, bottom: 2 }}>
                <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                <XAxis dataKey="sec" stroke="var(--scope-axis)" fontSize={11} minTickGap={32} />
                <YAxis
                  yAxisId="rate"
                  domain={[0, 100]}
                  stroke="var(--scope-axis)"
                  fontSize={11}
                  width={40}
                  unit="%"
                />
                <YAxis
                  yAxisId="fail"
                  orientation="right"
                  allowDecimals={false}
                  stroke="var(--scope-axis)"
                  fontSize={11}
                  width={36}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'var(--scope-tooltip-bg)',
                    borderColor: 'var(--scope-tooltip-border)',
                    borderRadius: '6px',
                    fontSize: '12px',
                    color: 'var(--scope-tooltip-ink)',
                  }}
                />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
                <Bar
                  yAxisId="fail"
                  dataKey="deltaFail"
                  name="每秒新增失败"
                  fill="var(--scope-danger)"
                  fillOpacity={0.7}
                  radius={[2, 2, 0, 0]}
                  isAnimationActive={false}
                />
                <Bar
                  yAxisId="fail"
                  dataKey="deltaTimeout"
                  name="每秒新增超时"
                  fill="var(--scope-warn)"
                  fillOpacity={0.8}
                  radius={[2, 2, 0, 0]}
                  isAnimationActive={false}
                />
                <Line
                  yAxisId="rate"
                  type="monotone"
                  dataKey="submitSuccessRate"
                  name="提交成功率 (%)"
                  stroke="var(--scope-ok)"
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
                <Line
                  yAxisId="rate"
                  type="monotone"
                  dataKey="reportDeliveryRate"
                  name="回执送达率 (%)"
                  stroke="var(--scope-sky)"
                  strokeWidth={1.75}
                  dot={false}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Row 4: Mixed-Scenario Category Breakdown & Scheme Acceptance Matrix */}
      {snapshot.categoryMetrics && snapshot.categoryMetrics.length > 0 && (
        <div className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line px-5 py-3.5">
            <div className="text-[13px] font-semibold text-ink">
              分业务类型混合压测指标
            </div>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-ink-2 tabular-nums">
              <span>号码返回率 <strong className="text-ink">{snapshot.totalSubmittedPhones && snapshot.phoneReturnRate != null ? snapshot.phoneReturnRate + '%' : '无数据'}</strong></span>
              <span>回执回收率 <strong className="text-ink">{snapshot.totalReturnedSmsIds && snapshot.reportRecoveryRate != null ? snapshot.reportRecoveryRate + '%' : '无数据'}</strong></span>
              <span>冲突 {snapshot.totalReportConflicts ?? 0} · 修正 {snapshot.totalReportCorrections ?? 0}</span>
              <span>重复推送率 <strong className="text-ink">{snapshot.duplicateReportRate ?? 0}%</strong></span>
              <span>总计费 <strong className="text-ink">{(snapshot.totalBilledCost ?? 0).toLocaleString()}</strong> 条</span>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-line bg-bench text-ink-2">
                <tr>
                  <th className="whitespace-nowrap py-2.5 pl-5 pr-3 font-medium">消息类型</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">请求数</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">下发 smsId</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">号码返回率</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">接口成功率</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">响应 Avg / P95 / P99</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">状态率 (DELIVRD)</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">10s / 30s 到达率</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">重推率</th>
                  <th className="whitespace-nowrap py-2.5 pl-3 pr-5 text-right font-medium">计费 cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line tabular-nums">
                {snapshot.categoryMetrics.map((cm) => {
                  const catLabel =
                    cm.category === 'batch'
                      ? '批量 (batch)'
                      : cm.category === 'notify'
                        ? '动参通知 (notify)'
                        : cm.category === 'otp'
                          ? '验证码 (otp)'
                          : '其他';
                  return (
                    <tr key={cm.category} className="hover:bg-hover">
                      <td className="whitespace-nowrap py-2.5 pl-5 pr-3 font-medium text-ink">{catLabel}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right text-ink">{cm.requestsSent.toLocaleString()}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-semibold text-brand">
                        {cm.returnedSmsIds.toLocaleString()}
                      </td>
                      <td
                        className={`whitespace-nowrap px-3 py-2.5 text-right font-medium ${
                          cm.phoneReturnRate < 100 ? 'text-danger' : 'text-ok'
                        }`}
                      >
                        {cm.phoneReturnRate}%
                      </td>
                      <td
                        className={`whitespace-nowrap px-3 py-2.5 text-right font-medium ${
                          cm.submitSuccessRate < 99.9 ? 'text-warn' : 'text-ok'
                        }`}
                      >
                        {cm.submitSuccessRate}%
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right text-ink-2">
                        {cm.submitAvgMs} / {cm.submitP95Ms} / {cm.submitP99Ms} ms
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right text-ink">{cm.deliveryRate}%</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right text-ink-2">
                        {cm.within10sRate}% / {cm.within30sRate}%
                      </td>
                      <td
                        className={`whitespace-nowrap px-3 py-2.5 text-right font-medium ${
                          cm.duplicateRate > 1 ? 'text-danger' : 'text-ok'
                        }`}
                      >
                        {cm.duplicateRate}%
                      </td>
                      <td className="whitespace-nowrap py-2.5 pl-3 pr-5 text-right text-ink-2">
                        {cm.billedCost.toLocaleString()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {snapshot.acceptanceChecks && snapshot.acceptanceChecks.length > 0 && (
        <div className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <div className="text-[13px] font-semibold text-ink">
              压测达标自动验收矩阵
            </div>
            <span className="text-xs font-medium text-ink-2 tabular-nums">
              通过 <strong className="text-ok">{snapshot.acceptanceChecks.filter((c) => c.passed).length}</strong> /{' '}
              {snapshot.acceptanceChecks.length} 项
            </span>
          </div>
          <div className="grid grid-cols-1 gap-px bg-line md:grid-cols-2">
            {snapshot.acceptanceChecks.map((ck) => (
              <div
                key={ck.key}
                className="flex items-center justify-between gap-4 bg-panel px-5 py-3 text-xs hover:bg-hover/60"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <span
                    className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                      ck.passed ? 'bg-ok' : 'bg-danger'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="font-medium text-ink">{ck.name}</div>
                    <div className="mt-0.5 text-[11px] text-ink-3">标准：{ck.target}</div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3 text-right tabular-nums">
                  <span className="font-semibold text-ink whitespace-nowrap">{ck.actual}</span>
                  <span
                    className={`inline-flex w-11 justify-center rounded-[4px] py-0.5 font-mono text-[11px] font-semibold ${
                      ck.passed ? 'bg-ok/12 text-ok' : 'bg-danger/12 text-danger'
                    }`}
                  >
                    {ck.passed ? 'PASS' : 'FAIL'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
