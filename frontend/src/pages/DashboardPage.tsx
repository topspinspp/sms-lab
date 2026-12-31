import { dispatchTarget, isLocalMock } from '@sms-lab/shared';
import { useEffect, useMemo, useState } from 'react';
import type {
  ChannelConfig,
  ChannelPoolStatus,
  FailedSample,
  MetricsSnapshot,
  MockGatewayConfig,
  StubTelemetrySnapshot,
  TestRunRecord,
} from '@sms-lab/shared';
import { CircleCheckBig, MailCheck, Radio, Timer, Send, ArrowRight, History, Play, ShieldAlert, ShieldCheck, Square, Zap } from 'lucide-react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api/client.ts';
import { PerformanceAnalysisPanel } from '../components/PerformanceAnalysisPanel.tsx';
import { ProtocolBadge, RunStatusBadge } from '../components/StatusBadge.tsx';
import {
  downsampleSeries,
  formatElapsedAxis,
  formatWindowDuration,
  TimeWindowSelector,
  type TimeWindowSec,
} from '../components/TimeWindowSelector.tsx';
import { useToast } from '../components/Toast.tsx';

type ScopeMode = 'throughput' | 'latency' | 'split';

export function DashboardPage({view,
  activeRun,
  activeRuns = [],
  onSelectRun,
  latestSnapshot,
  historySeries,
  channels,
  channelPoolStatuses = {},
  mocks = [],
  stubTelemetry = null,
  latestHistoryRun,
  onLoadLastReport,
  onNavigateLoadTest,
  onNavigateMock,
}: {
  view:string;activeRun: TestRunRecord | null;
  activeRuns?: TestRunRecord[];
  onSelectRun?: (runId: string) => void;
  latestSnapshot: MetricsSnapshot | null;
  historySeries: MetricsSnapshot[];
  channels: ChannelConfig[];
  channelPoolStatuses?: Record<string, ChannelPoolStatus>;
  mocks?: MockGatewayConfig[];
  stubTelemetry?: StubTelemetrySnapshot | null;
  latestHistoryRun: TestRunRecord | null;
  onLoadLastReport: () => Promise<boolean>;
  onNavigateLoadTest: () => void;
  onNavigateMock?: () => void;
}) {
  const { pushToast } = useToast();
  const [qpsInput, setQpsInput] = useState('200');
  const [scopeMode, setScopeMode] = useState<ScopeMode>('throughput');
  const [windowSec, setWindowSec] = useState<TimeWindowSec>(300);
  const [diagTab, setDiagTab] = useState<'errors' | 'failures'>('errors');
  const [connViewTab, setConnViewTab] = useState<'channels' | 'stubs'>('channels');
  const [activeFailures, setActiveFailures] = useState<FailedSample[]>([]);
  const [busy, setBusy] = useState(false);

  const activeRunId = activeRun?.id ?? null;
  const activeTargetQps = activeRun?.config.targetQps;
  useEffect(() => {
    if (activeRunId && typeof activeTargetQps === 'number' && activeTargetQps >= 1) {
      setQpsInput(String(activeTargetQps));
    }
  }, [activeRunId, activeTargetQps]);

  useEffect(() => {
    if (diagTab !== 'failures') return;
    let cancelled = false;
    if (activeRunId) {
      const fetchFailures = () => {
        api
          .getActiveFailures(activeRunId)
          .then((list) => {
            if (!cancelled) setActiveFailures(list);
          })
          .catch(() => {});
      };
      fetchFailures();
      const timer = setInterval(fetchFailures, 1500);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }
    setActiveFailures(latestHistoryRun?.failedSamples ?? []);
    return () => {
      cancelled = true;
    };
  }, [diagTab, activeRunId, latestHistoryRun]);

  const s = latestSnapshot;
  // Keep historical chart data separate from live connection gauges.
  const liveSnapshot = activeRun && s?.runId === activeRun.id &&
    (activeRun.status === 'running' || activeRun.status === 'draining') &&
    (s.status === 'running' || s.status === 'draining') ? s : null;
  const liveMocks = stubTelemetry?.instances?.length ? stubTelemetry.instances : mocks;
  const httpV3Channels = useMemo(
    () => channels.filter((c) => c.protocol === 'http_v3' && c.enabled !== false),
    [channels]
  );
  const httpV3Mocks = useMemo(
    () => liveMocks.filter((m) => m.protocol === 'http_v3'),
    [liveMocks]
  );
  const showHttpV3Strip = httpV3Channels.length > 0 || httpV3Mocks.length > 0;
  const v3ClientStats = useMemo(() => {
    const runV3 = (liveSnapshot?.channelMetrics ?? []).filter((c) => c.protocol === 'http_v3');
    const fromRun = runV3.length > 0;
    let active = 0;
    let free = 0;
    let max = 0;
    let queued = 0;
    let inFlight = 0;
    if (fromRun) {
      for (const c of runV3) {
        active += c.httpActiveSockets ?? 0;
        free += c.httpFreeSockets ?? 0;
        max += c.httpMaxSockets ?? c.windowCapacity ?? 0;
        queued += c.httpQueuedRequests ?? 0;
        inFlight += c.inFlight;
      }
    }
    let persistentOnline = 0;
    let configuredMax = 0;
    let persistentActiveSock = 0;
    let persistentFreeSock = 0;
    for (const ch of httpV3Channels) {
      configuredMax += Math.max(1, ch.connections ?? 2);
      const pst = channelPoolStatuses[ch.id];
      if (pst) {
        persistentOnline += pst.connectedConnections;
        persistentActiveSock += pst.httpActiveSockets ?? 0;
        persistentFreeSock += pst.httpFreeSockets ?? 0;
      }
    }
    const established = fromRun
      ? active + free
      : persistentActiveSock + persistentFreeSock;
    return {
      fromRun,
      active: fromRun ? active : persistentActiveSock,
      free: fromRun ? free : persistentFreeSock,
      established,
      max: fromRun ? max : configuredMax,
      queued,
      inFlight,
      channelCount: fromRun ? runV3.length : httpV3Channels.length,
      persistentOnline,
    };
  }, [liveSnapshot, httpV3Channels, channelPoolStatuses]);
  const v3StubStats = useMemo(() => {
    let running = 0;
    let tcpConns = 0;
    let inFlight = 0;
    let cbActive = 0;
    let cbFree = 0;
    let inboundTps = 0;
    let reportTps = 0;
    const ports: number[] = [];
    for (const m of httpV3Mocks) {
      if (m.running) running++;
      tcpConns += m.activeTcpConnections ?? m.activeSessions ?? 0;
      inFlight += m.inFlightRequests ?? 0;
      cbActive += m.callbackActiveSockets ?? 0;
      cbFree += m.callbackFreeSockets ?? 0;
      inboundTps += m.inboundSubmitTps ?? 0;
      reportTps += m.outboundReportTps ?? 0;
      ports.push(m.port);
    }
    return {
      totalInstances: httpV3Mocks.length,
      running,
      tcpConns,
      inFlight,
      cbActive,
      cbFree,
      inboundTps,
      reportTps,
      ports,
    };
  }, [httpV3Mocks]);
  const totalStubTcp = useMemo(
    () =>
      stubTelemetry?.totalTcpConnections ??
      liveMocks.reduce((acc, m) => acc + (m.activeTcpConnections ?? m.activeSessions ?? 0), 0),
    [stubTelemetry, liveMocks]
  );
  const totalRunConns = useMemo(
    () => (liveSnapshot?.channelMetrics ?? []).reduce((acc, c) => acc + c.activeConnections, 0),
    [liveSnapshot]
  );
  const rateUnit =
    s?.rateLimitUnit ??
    activeRun?.config.rateLimitUnit ??
    latestHistoryRun?.config.rateLimitUnit ??
    'logical';
  const rateUnitLabel = rateUnit === 'pdu' ? 'PDU/s' : rateUnit === 'sms' ? '条/s' : '条/s';
  const hasBatchedSms =
    rateUnit === 'sms' ||
    (s !== null && (s.totalSmsCount ?? 0) > (s.totalPduSent ?? 0));
  const windowedSeries = useMemo(
    () => (windowSec > 0 ? historySeries.slice(-windowSec) : historySeries),
    [historySeries, windowSec]
  );

  const chartData = useMemo(() => {
    const maxSec =
      windowedSeries.length > 0
        ? Math.round(windowedSeries[windowedSeries.length - 1].elapsedMs / 1000)
        : 0;
    const useClock = maxSec >= 120;
    const mapped = windowedSeries.map((pt) => ({
      sec: formatElapsedAxis(pt.elapsedMs / 1000, useClock),
      pduTps: pt.pduTps,
      smsTps: pt.smsTps ?? pt.pduTps,
      logicalTps: pt.logicalTps,
      respTps: pt.respTps,
      reportTps: pt.reportTps,
      targetQps: pt.targetQps,
      p50: pt.submitLatency.p50,
      p95: pt.submitLatency.p95,
      p99: pt.submitLatency.p99,
    }));
    const round1 = (sum: number, n: number) => Math.round((sum / n) * 10) / 10;
    return downsampleSeries(mapped, 180, (bucket) => {
      let pduTps = 0,
        smsTps = 0,
        logicalTps = 0,
        respTps = 0,
        reportTps = 0,
        p50 = 0,
        p95 = 0,
        p99 = 0;
      const n = bucket.length;
      for (let i = 0; i < n; i++) {
        const b = bucket[i];
        pduTps += b.pduTps;
        smsTps += b.smsTps;
        logicalTps += b.logicalTps;
        respTps += b.respTps;
        reportTps += b.reportTps;
        p50 += b.p50;
        if (b.p95 > p95) p95 = b.p95;
        if (b.p99 > p99) p99 = b.p99;
      }
      return {
        sec: bucket[n - 1].sec,
        pduTps: round1(pduTps, n),
        smsTps: round1(smsTps, n),
        logicalTps: round1(logicalTps, n),
        respTps: round1(respTps, n),
        reportTps: round1(reportTps, n),
        targetQps: bucket[n - 1].targetQps,
        p50: round1(p50, n),
        p95: Math.round(p95 * 100) / 100,
        p99: Math.round(p99 * 100) / 100,
      };
    });
  }, [windowedSeries]);

  const handleStop = async () => {
    setBusy(true);
    try {
      await api.stopLoadTest(activeRun?.id);
      pushToast('info', '已发送停止指令，正在回收在途回执');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const applyQps = async (val: number) => {
    if (!Number.isFinite(val) || val < 1 || val > 100000) {
      pushToast('error', '目标速率需在 1 到 100000 之间');
      return;
    }
    setQpsInput(String(val));
    setBusy(true);
    try {
      await api.updateRunningQps(val, activeRun?.id);
      pushToast('success', `目标速率已实时调整为 ${val} ${rateUnitLabel}`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleQuickDemoRun = async () => {
    const local = channels.filter((c) => isLocalMock(c, liveMocks));
    const targetIds = local.map((c) => c.id);
    if (targetIds.length === 0) {
      pushToast('error', '没有可用的本机模拟通道，请先启用内置通道和对应挡板');
      return;
    }
    setBusy(true);
    try {
      await api.startLoadTest({
        name: '10 秒本机模拟体验压测',
        channelIds: targetIds,
        loadMode: 'constant',
        targetQps: 40,
        stepStartQps: 20,
        stepIncrementQps: 20,
        stepIntervalSec: 5,
        stepMaxQps: 100,
        burstBaseQps: 20,
        burstPeakQps: 80,
        burstCycleSec: 10,
        burstPeakSec: 3,
        totalMessages: 400,
        durationSec: 10,
        connectionsPerChannel: 1,
        windowSize: 32,
        encodingMode: 'auto',
        udhMode: '6byte',
        phoneMode: 'sequence',
        phonePrefix: '1380013',
        phonePool: [],
        scenarios: [
          { templateId: 'tpl-normal-otp', weight: 2 },
          { templateId: 'tpl-long-marketing', weight: 1 },
          { templateId: 'tpl-emoji-zwj-boundary', weight: 1 },
          { templateId: 'tpl-rare-cjk', weight: 1 },
        ],
        enableReportTracking: true,
        drainTimeoutSec: 2,
        normalizeCrlf: false,
      }, local.map((c) => dispatchTarget(c, liveMocks)));
      pushToast('success', `已使用 ${targetIds.length} 个本机模拟通道启动 10 秒体验压测 (40 QPS)`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const errorEntries = Object.entries(s?.errorCodes ?? {}).sort((a, b) => b[1] - a[1]);
  const totalErrors = errorEntries.reduce((acc, [, v]) => acc + v, 0);

  return (
    <div className="dashboard-flow space-y-6">
      {/* Concurrent Multi-Run Switcher Bar */}
      {activeRuns.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-panel px-4 py-2.5 text-xs shadow-panel">
          <span className="font-semibold text-ink-2">并行压测任务 ({activeRuns.length})：</span>
          {activeRuns.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => onSelectRun?.(r.id)}
              className={`inline-flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 font-medium transition-colors ${
                activeRun?.id === r.id
                  ? 'border-brand bg-brand text-white'
                  : 'border-line bg-bench text-ink-2 hover:border-brand hover:text-ink'
              }`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
              <span>{r.name}</span>
              <span className="text-[11px] opacity-80 tabular-nums">
                ({r.config.channelIds.length} 通道)
              </span>
            </button>
          ))}
        </div>
      )}

{view==='overview' && <>
      <section aria-label="关键压测指标" className="metric-grid">
        <div className="metric-box"><CircleCheckBig className="metric-icon" aria-hidden="true"/>
          <div className="flex items-center justify-between text-xs">
            <span className="text-ink-3">提交成功率</span>
            <span className="font-medium text-ok tabular-nums">
              响应 {s?.respTps ?? 0}/s
            </span>
          </div>
          <div className="mt-1.5 text-2xl font-bold tracking-tight text-ok tabular-nums">
            {s && s.totalPduSent > 0 ? `${s.submitSuccessRate}%` : '—'}
          </div>
          <div className="mt-2.5 flex items-center justify-between text-xs text-ink-2 tabular-nums">
            <span>成功 {(s?.totalPduSuccess ?? 0).toLocaleString()}</span>
            <span>失败 {(s?.totalPduFailed ?? 0).toLocaleString()}</span>
            <span>超时 {s?.totalSubmitTimeout ?? 0}</span>
          </div>
        </div>

        <div className="metric-box"><Timer className="metric-icon" aria-hidden="true"/>
          <div className="flex items-center justify-between text-xs">
            <span className="text-ink-3">响应延迟 P95</span>
            <span className="font-medium text-warn tabular-nums">
              P99 {s?.submitLatency.p99 ?? 0}ms
            </span>
          </div>
          <div className="mt-1.5 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-2xl font-bold tracking-tight text-ink">
              {s?.totalPduSent ? s.submitLatency.p95 : '—'}
            </span>
            <span className="text-xs text-ink-3">ms</span>
          </div>
          <div className="mt-2.5 flex items-center justify-between text-xs text-ink-2 tabular-nums">
            <span>P50 {s?.submitLatency.p50 ?? 0}ms</span>
            <span>均值 {s?.submitLatency.avg ?? 0}ms</span>
            <span>峰值 {s?.submitLatency.max ?? 0}ms</span>
          </div>
        </div>

        <div className="metric-box"><MailCheck className="metric-icon" aria-hidden="true"/>
          <div className="flex items-center justify-between text-xs">
            <span className="text-ink-3">状态回执送达率</span>
            <span className="font-medium text-ink-2 tabular-nums">
              回执 {s?.reportTps ?? 0}/s
            </span>
          </div>
          <div className="mt-1.5 text-2xl font-bold tracking-tight text-brand tabular-nums">
            {s && s.totalReportsReceived > 0 ? `${s.reportDeliveryRate}%` : '—'}
          </div>
          <div className="mt-2.5 flex items-center justify-between text-xs text-ink-2 tabular-nums">
            <span>已收 {(s?.totalReportsReceived ?? 0).toLocaleString()}</span>
            <span>送达 {(s?.totalReportsDelivered ?? 0).toLocaleString()}</span>
            <span>均耗 {s?.reportLatency.avg ?? 0}ms</span>
          </div>
        </div>

        <div className="metric-box"><Send className="metric-icon" aria-hidden="true"/>
          <div className="flex items-center justify-between text-xs">
            <span className="text-ink-3">
              {hasBatchedSms ? '累计下发短信 / 请求' : '累计发送总量'}
            </span>
            <span className="font-medium text-ink-2 tabular-nums">
              在途 {s?.pendingReports ?? 0}
            </span>
          </div>
          <div className="mt-1.5 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-2xl font-bold tracking-tight text-ink">
              {(hasBatchedSms
                ? (s?.totalSmsCount ?? s?.totalPduSent ?? 0)
                : (s?.totalPduSent ?? 0)
              ).toLocaleString()}
            </span>
            <span className="text-xs text-ink-3">{hasBatchedSms ? '条' : 'PDU'}</span>
          </div>
          <div className="mt-2.5 flex items-center justify-between text-xs text-ink-2 tabular-nums">
            <span>
              {hasBatchedSms
                ? `请求 ${(s?.totalPduSent ?? 0).toLocaleString()} 次`
                : `逻辑 ${(s?.totalLogicalSent ?? 0).toLocaleString()} 条`}
            </span>
            <span>
              目标 {s?.targetQps ?? 0} {rateUnitLabel}
            </span>
          </div>
        </div>
      </section>


      <section className="scope-surface overflow-hidden rounded-[12px] border border-scope-line bg-scope text-scope-ink">
        {/* Oscilloscope Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-scope-line bg-scope-bar px-5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-[15px] font-semibold text-scope-ink">
              {activeRun
                ? activeRun.name
                : s
                  ? chartData.length > 0
                    ? '最近一次压测波形快照'
                    : '最近一次压测摘要'
                  : '实时协议示波器待机中'}
            </h1>
            {s && <RunStatusBadge status={s.status} />}
            {s?.sla?.enabled && (
              <span
                className={`inline-flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-xs font-medium ${
                  s.sla.breached
                    ? 'border-danger/35 bg-danger/10 text-danger'
                    : 'border-ok/35 bg-ok/10 text-ok'
                }`}
                title={s.sla.reasons.join(' | ') || 'SLA 指标符合预期'}
              >
                {s.sla.breached ? (
                  <ShieldAlert className="h-3.5 w-3.5" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                <span>
                  {s.sla.circuitBroken
                    ? 'SLA 熔断终止'
                    : s.sla.breached
                      ? 'SLA 超限告警'
                      : 'SLA 达标'}
                </span>
              </span>
            )}
            {s?.probeStats && s.probeStats.total > 0 && (
              <span
                className={`inline-flex items-center gap-1 rounded-[5px] border px-2 py-0.5 text-xs font-medium tabular-nums ${
                  s.probeStats.failed > 0
                    ? 'border-danger/35 bg-danger/10 text-danger'
                    : 'border-ok/35 bg-ok/10 text-ok'
                }`}
                title={s.probeStats.lastError || '高并发伴随正确性探针全部无损还原'}
              >
                {s.probeStats.failed > 0 ? (
                  <ShieldAlert className="h-3.5 w-3.5" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                <span>
                  探针 {s.probeStats.passed}/{s.probeStats.total}
                </span>
              </span>
            )}
            {s && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-scope-ink-3 tabular-nums">
                <span>耗时 {(s.elapsedMs / 1000).toFixed(1)}s</span>
                <span>
                  目标 {s.targetQps} {rateUnitLabel}
                </span>
                <span>待回执 {s.pendingReports}</span>
                {v3ClientStats.fromRun ? (
                  <span>
                    HTTP V3 Socket {v3ClientStats.established}/{v3ClientStats.max} (活跃{' '}
                    {v3ClientStats.active} · 空闲 {v3ClientStats.free})
                    {v3ClientStats.queued > 0 && (
                      <span className="ml-1 rounded bg-amber-500/20 px-1 py-0.5 text-amber-400">
                        排队 {v3ClientStats.queued}
                      </span>
                    )}
                  </span>
                ) : totalRunConns > 0 ? (
                  <span>活动连接 {totalRunConns} 条</span>
                ) : null}
                {httpV3Mocks.length > 0 && (
                  <span>
                    挡板 HTTP V3 {v3StubStats.tcpConns} TCP (在途 {v3StubStats.inFlight})
                  </span>
                )}
                {historySeries.length > 0 && (
                  <span>
                    采样 {windowedSeries.length}s
                    {windowSec > 0 ? ` / ${formatWindowDuration(windowSec)}` : ' (全部)'}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <TimeWindowSelector
              value={windowSec}
              onChange={setWindowSec}
              includeAll
              ariaLabel="压测监控采样时间窗口"
            />
            <div className="flex items-center rounded-[6px] border border-scope-line bg-scope p-0.5 text-xs">
              {(
                [
                  { id: 'throughput', label: '吞吐波形' },
                  { id: 'latency', label: '延迟分位' },
                  { id: 'split', label: '双图并排' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  onClick={() => setScopeMode(opt.id)}
                  className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                    scopeMode === opt.id
                      ? 'bg-scope-pill text-scope-ink'
                      : 'text-scope-ink-3 hover:text-scope-ink'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Oscilloscope Main Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_316px]">
          {/* Left Waveform Display */}
          <div className="min-w-0 p-4">
            {chartData.length === 0 ? (
              <div className="scope-standby flex min-h-44 h-full flex-col items-center justify-center rounded-[8px] border border-dashed border-scope-line bg-scope-canvas px-6 text-center">
                <span className="standby-glyph" aria-hidden="true"><Radio size={30} strokeWidth={1.6}/></span>
                <p className="text-sm font-semibold text-scope-ink">
                  {activeRun ? '正在等待首个采样点' : '尚无实时采样波形'}
                </p>
                <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-scope-ink-3">
                  {activeRun ? '采样开始后将显示发送、响应和回执速率。' : '启动压测后，这里会显示实时吞吐量和响应延迟。'}
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-5 text-xs text-scope-ink-3">
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-scope-sky" />
                    PDU 吞吐
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-scope-ok" />
                    网关响应
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-scope-violet" />
                    异步回执
                  </span>
                </div>
                {latestHistoryRun && (
                  <button
                    onClick={async () => {
                      const ok = await onLoadLastReport().catch(err => {
                        pushToast('error', err?.status === 404 ? '报告已删除，正在更新历史记录' : '报告波形加载失败，请稍后重试');
                        return null;
                      });
                      if (ok === null) return;
                      if (ok) {
                        pushToast('info', `已载入历史波形：${latestHistoryRun.name}`);
                      } else {
                        pushToast('info', '该历史报告暂无可用波形采样点');
                      }
                    }}
                    className="mt-4 inline-flex h-8 max-w-full items-center gap-1.5 rounded-[6px] border border-scope-line bg-scope-bar px-3.5 text-xs font-medium text-scope-ink-2 transition-colors hover:border-scope-sky hover:text-scope-ink"
                  >
                    <History className="h-3.5 w-3.5 shrink-0 text-scope-sky" />
                    <span className="truncate">载入上次报告波形（{latestHistoryRun.name}）</span>
                  </button>
                )}
              </div>
            ) : (
              <div
                className={`grid gap-4 ${
                  scopeMode === 'split' ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1'
                }`}
              >
                {(scopeMode === 'throughput' || scopeMode === 'split') && (
                  <div className="h-[276px] rounded-[8px] border border-scope-line bg-scope-canvas p-2">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={chartData}>
                        <defs>
                          <linearGradient id="scopePduGrad" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor="var(--scope-sky)" stopOpacity={0.28} />
                            <stop offset="95%" stopColor="var(--scope-sky)" stopOpacity={0} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                        <XAxis dataKey="sec" stroke="var(--scope-axis)" fontSize={11} minTickGap={32} />
                        <YAxis stroke="var(--scope-axis)" fontSize={11} />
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
                        <Area
                          type="monotone"
                          dataKey={hasBatchedSms ? 'smsTps' : 'pduTps'}
                          name={hasBatchedSms ? '下发短信 TPS' : 'PDU TPS'}
                          stroke="var(--scope-sky)"
                          fill="url(#scopePduGrad)"
                          strokeWidth={2}
                          isAnimationActive={false}
                        />
                        {hasBatchedSms && (
                          <Area
                            type="monotone"
                            dataKey="pduTps"
                            name="请求 TPS"
                            stroke="var(--accent-brand)"
                            fill="transparent"
                            strokeWidth={1.6}
                            strokeDasharray="3 3"
                            isAnimationActive={false}
                          />
                        )}
                        <Area
                          type="monotone"
                          dataKey="respTps"
                          name="响应 TPS"
                          stroke="var(--scope-ok)"
                          fill="transparent"
                          strokeWidth={1.8}
                          isAnimationActive={false}
                        />
                        <Area
                          type="monotone"
                          dataKey="reportTps"
                          name="回执 TPS"
                          stroke="var(--scope-violet)"
                          fill="transparent"
                          strokeWidth={1.6}
                          isAnimationActive={false}
                        />
                        <Line
                          type="stepAfter"
                          dataKey="targetQps"
                          name={`目标 (${rateUnitLabel})`}
                          stroke="var(--scope-warn)"
                          strokeDasharray="4 4"
                          dot={false}
                          isAnimationActive={false}
                        />
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                )}

                {(scopeMode === 'latency' || scopeMode === 'split') && (
                  <div className="h-[276px] rounded-[8px] border border-scope-line bg-scope-canvas p-2">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={chartData}>
                        <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                        <XAxis dataKey="sec" stroke="var(--scope-axis)" fontSize={11} minTickGap={32} />
                        <YAxis stroke="var(--scope-axis)" fontSize={11} unit="ms" />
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
                        <Line
                          type="monotone"
                          dataKey="p50"
                          name="P50"
                          stroke="var(--scope-ok)"
                          dot={false}
                          strokeWidth={1.8}
                          isAnimationActive={false}
                        />
                        <Line
                          type="monotone"
                          dataKey="p95"
                          name="P95"
                          stroke="var(--scope-warn)"
                          dot={false}
                          strokeWidth={2}
                          isAnimationActive={false}
                        />
                        <Line
                          type="monotone"
                          dataKey="p99"
                          name="P99"
                          stroke="var(--scope-danger)"
                          dot={false}
                          strokeWidth={2}
                          isAnimationActive={false}
                        />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right Rate Control Bay */}
          <div className="scope-controls flex flex-col justify-between border-t border-scope-line bg-scope-bar p-5 lg:border-t-0 lg:border-l">
            <div className="space-y-4">
              <div>
                <div className="text-xs text-scope-ink-3">
                  {hasBatchedSms ? '实时折合短信速率' : '实时 PDU 吞吐'}
                </div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-3xl font-bold tracking-tight text-scope-sky tabular-nums">
                    {(hasBatchedSms
                      ? (s?.smsTps ?? s?.avgSmsTps ?? s?.pduTps ?? 0)
                      : (s?.pduTps ?? 0)
                    ).toLocaleString()}
                  </span>
                  <span className="text-xs text-scope-ink-3">
                    {hasBatchedSms ? '条/s' : 'PDU/s'}
                  </span>
                </div>
                <div className="mt-1 text-xs text-scope-ink-2 tabular-nums">
                  {hasBatchedSms
                    ? `请求速率 ${(s?.pduTps ?? 0).toLocaleString()} req/s · 均值 ${(s?.avgSmsTps ?? 0).toLocaleString()} 条/s`
                    : `逻辑短信速率 ${s?.logicalTps ?? 0} 条/s`}
                </div>
              </div>

              {activeRun ? (
                <div className="space-y-2.5 border-t border-scope-line pt-3.5">
                  <div className="text-xs font-medium text-scope-ink-2">
                    运行中调速 ({rateUnitLabel})
                  </div>
                  <div className="grid grid-cols-4 divide-x divide-scope-line overflow-hidden rounded-[6px] border border-scope-line bg-scope">
                    {[50, 200, 500, 1000].map((preset) => (
                      <button
                        key={preset}
                        onClick={() => applyQps(preset)}
                        disabled={busy}
                        className="py-1.5 text-xs font-medium text-scope-ink-2 tabular-nums transition-colors hover:bg-scope-bar hover:text-scope-sky disabled:opacity-50"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={100000}
                      value={qpsInput}
                      onChange={(e) => setQpsInput(e.target.value)}
                      aria-label="目标QPS"
                      className="min-w-0 flex-1 rounded-[6px] border border-scope-line bg-scope px-2.5 py-1.5 text-sm text-scope-ink tabular-nums focus:border-scope-sky focus:outline-none"
                    />
                    <button
                      onClick={() => applyQps(Number(qpsInput))}
                      disabled={busy}
                      className="rounded-[6px] bg-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-hover disabled:opacity-50"
                    >
                      应用速率
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5 border-t border-scope-line pt-3.5 text-xs leading-relaxed text-scope-ink-3">
                  <p>支持恒定、阶梯、脉冲、多阶段与总量施压。</p>
                  <p>协议覆盖 CMPP / SGIP / SMGP / SMPP / HTTP。</p>
                </div>
              )}
            </div>

            <div className="mt-4 space-y-2 border-t border-scope-line pt-3.5">
              {activeRun ? (
                <button
                  onClick={handleStop}
                  disabled={busy}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-[6px] bg-danger px-4 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  <span>停止压测</span>
                </button>
              ) : (
                <>
                  <button
                    onClick={handleQuickDemoRun}
                    disabled={busy}
                    className="flex h-9 w-full items-center justify-center gap-1.5 rounded-[6px] border border-scope-line bg-scope px-4 text-xs font-medium text-scope-sky transition-colors hover:border-scope-sky hover:bg-scope-hover disabled:opacity-50"
                  >
                    <Zap className="h-3.5 w-3.5" />
                    <span>一键 10 秒体验压测</span>
                  </button>
                  <button
                    onClick={onNavigateLoadTest}
                    className="flex h-9 w-full items-center justify-center gap-2 rounded-[6px] bg-brand px-4 text-sm font-medium text-white transition-colors hover:bg-brand-hover"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    <span>编排新压测</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

{s && <nav className="work-card delivery-flow" aria-label="业务漏斗">
{([['已提交 PDU',s.totalPduSent,'reports'],['提交成功',s.totalPduSuccess,'reports'],['提交失败',s.totalPduFailed,'dashboard/failures'],['返回 ID',s.totalReturnedSmsIds,'reports'],['待回执',s.pendingReports,'receipts'],['唯一回执',s.totalReportsUnique,'receipts'],['送达',s.totalReportsDelivered,'receipts'],['失败回执',s.totalReportsFailed,'dashboard/failures'],['重复',s.totalReportsDuplicate,'receipts']] as const).map(([label,count,path])=><a key={label} className="work-action grow" href={'#'+path+(s.runId&&!path.includes('/')?'?run='+encodeURIComponent(s.runId):'')}><span>{label}</span><strong>{count?.toLocaleString()??'—'}</strong></a>)}
</nav>}</>}
{view!=='channels'&&
      (s || activeRun || windowedSeries.length > 0) && <PerformanceAnalysisPanel
        snapshot={s ?? null}
        snapshots={windowedSeries}
        live={Boolean(activeRun)}
      />}

      {/* HTTP V3 Dual-Side Live Connection Monitor Strip */}
      {view!=='failures'&&showHttpV3Strip && (
        <section
          aria-label="HTTP V3 双侧实时连接状态"
          className="grid grid-cols-1 gap-4 rounded-[12px] border border-line bg-panel p-4 shadow-panel lg:grid-cols-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-line bg-bench/70 px-4 py-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <ProtocolBadge protocol="http_v3" />
                <span className="font-semibold text-ink">压测端 HTTP V3 实时连接</span>
                <span className="text-[11px] text-ink-3 tabular-nums">
                  {v3ClientStats.fromRun
                    ? `${v3ClientStats.channelCount} 个发压通道`
                    : `${v3ClientStats.channelCount} 个启用通道 · ${v3ClientStats.persistentOnline} 常驻`}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-2 tabular-nums">
                <span>活跃请求 Socket：{v3ClientStats.active}</span>
                <span>空闲保活：{v3ClientStats.free}</span>
                <span>在途并发：{v3ClientStats.inFlight}</span>
                {v3ClientStats.queued > 0 && (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-600 dark:text-amber-400">
                    排队等待 {v3ClientStats.queued}
                  </span>
                )}
              </div>
            </div>
            <div className="shrink-0 text-right tabular-nums">
              <div className="text-[11px] text-ink-3">
                {v3ClientStats.fromRun ? '已建 Socket / 池上限' : '常驻 Socket / 池上限'}
              </div>
              <div className="font-mono text-lg font-bold text-[#0891B2]">
                {v3ClientStats.established}
                <span className="mx-0.5 text-xs font-normal text-ink-3">/</span>
                <span className="text-sm font-semibold text-ink-2">{v3ClientStats.max}</span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-line bg-bench/70 px-4 py-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span
                  className={`h-2 w-2 rounded-full ${
                    v3StubStats.running > 0 ? 'bg-ok' : 'bg-ink-3'
                  }`}
                />
                <span className="font-semibold text-ink">挡板侧 HTTP V3 实时连接</span>
                <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                  在线 {v3StubStats.running}/{v3StubStats.totalInstances}
                  {v3StubStats.ports.length > 0 ? ` · :${v3StubStats.ports.join('/:')}` : ''}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-2 tabular-nums">
                <span>在途请求：{v3StubStats.inFlight}</span>
                <span>
                  回调 Socket：{v3StubStats.cbActive} 活跃 / {v3StubStats.cbFree} 空闲
                </span>
                <span>
                  入站 {v3StubStats.inboundTps}/s · 回执 {v3StubStats.reportTps}/s
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <div className="text-right tabular-nums">
                <div className="text-[11px] text-ink-3">实时接入 TCP</div>
                <div className="font-mono text-lg font-bold text-brand">
                  {v3StubStats.tcpConns}
                  <span className="ml-1 text-xs font-normal text-ink-3">条</span>
                </div>
              </div>
              {onNavigateMock && (
                <button
                  type="button"
                  onClick={onNavigateMock}
                  className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-line-strong bg-panel px-2.5 text-[11px] font-medium text-ink-2 transition-colors hover:border-brand hover:text-brand"
                >
                  <span>挡板监控</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
</section>)}

      {/* Bottom Asymmetric Split */}
<div className="space-y-4">
{view==='channels'&&
        <section className="flex flex-col overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-sm font-semibold text-ink">
                通道连接与滑动窗口水位
              </h2>
              <div className="flex items-center gap-1 rounded-[5px] border border-line bg-bench p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setConnViewTab('channels')}
                  className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                    connViewTab === 'channels'
                      ? 'bg-panel text-ink shadow-xs'
                      : 'text-ink-3 hover:text-ink'
                  }`}
                >
                  发压通道连接
                </button>
                <button
                  type="button"
                  onClick={() => setConnViewTab('stubs')}
                  className={`inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                    connViewTab === 'stubs'
                      ? 'bg-panel text-ink shadow-xs'
                      : 'text-ink-3 hover:text-ink'
                  }`}
                >
                  <span>挡板接入连接</span>
                  <span className="rounded bg-brand/12 px-1.5 py-0.5 font-mono text-[10px] text-brand tabular-nums">
                    {totalStubTcp}
                  </span>
                </button>
              </div>
            </div>
            <span className="text-xs text-ink-3 tabular-nums">
              {connViewTab === 'channels'
                ? (liveSnapshot?.channelMetrics ?? []).length > 0
                  ? `${liveSnapshot?.channelMetrics.length ?? 0} 个活动通道`
                  : `${channels.filter((c) => c.enabled !== false).length} 个启用通道（待机）`
                : `${liveMocks.filter((m) => m.running).length}/${liveMocks.length} 在线挡板 · ${totalStubTcp} TCP`}
            </span>
          </div>
          <div className="flex-1 overflow-x-auto">
            {connViewTab === 'stubs' ? (
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line bg-bench text-xs text-ink-2">
                    <th className="py-2.5 pl-4 pr-3 font-medium">挡板实例</th>
                    <th className="px-3 py-2.5 font-medium">协议 / 端口</th>
                    <th className="px-3 py-2.5 font-medium">实时连接</th>
                    <th className="px-3 py-2.5 font-medium">入站 / 回执 TPS</th>
                    <th className="px-3 py-2.5 font-medium">累计收 / 拒 / 回执</th>
                    <th className="px-3 py-2.5 pr-4 text-right font-medium">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {liveMocks.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-ink-3">
                        暂无已加载的运营商挡板实例
                      </td>
                    </tr>
                  ) : (
                    liveMocks.map((m) => {
                      const tcp = m.activeTcpConnections ?? m.activeSessions ?? 0;
                      const isHttp = m.protocol.startsWith('http_');
                      return (
                        <tr
                          key={m.id ?? `${m.protocol}-${m.port}`}
                          className="border-b border-line/60 last:border-b-0 hover:bg-hover"
                        >
                          <td className="py-2.5 pl-4 pr-3 font-medium text-ink">{m.name}</td>
                          <td className="px-3 py-2.5">
                            <div className="flex items-center gap-1.5">
                              <ProtocolBadge protocol={m.protocol} />
                              <span className="font-mono text-xs text-ink-2 tabular-nums">
                                :{m.port}
                              </span>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 tabular-nums">
                            <div className="font-semibold text-brand">{tcp} 条</div>
                            {isHttp && (
                              <div className="text-[11px] text-ink-3">
                                在途 {m.inFlightRequests ?? 0}
                                {m.protocol === 'http_v3' &&
                                  ` · 回调 ${m.callbackActiveSockets ?? 0}/${
                                    (m.callbackActiveSockets ?? 0) + (m.callbackFreeSockets ?? 0)
                                  }`}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-xs tabular-nums">
                            <span className="font-semibold text-brand">
                              {m.inboundSubmitTps ?? 0}
                            </span>
                            <span className="mx-1 text-line-strong">/</span>
                            <span className="font-semibold text-ok">
                              {m.outboundReportTps ?? 0}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-xs text-ink-2 tabular-nums">
                            {m.totalReceived.toLocaleString()} /{' '}
                            <span className="text-danger">{m.totalFailed.toLocaleString()}</span> /{' '}
                            {m.totalReportsSent.toLocaleString()}
                          </td>
                          <td className="px-3 py-2.5 pr-4 text-right">
                            <span
                              className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                                m.running ? 'bg-ok/12 text-ok' : 'bg-well text-ink-3'
                              }`}
                            >
                              {m.running ? '运行中' : '已停止'}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            ) : (
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line bg-bench text-xs text-ink-2">
                    <th className="py-2.5 pl-4 pr-3 font-medium">通道名称</th>
                    <th className="px-3 py-2.5 font-medium">协议</th>
                    <th className="px-3 py-2.5 font-medium">连接</th>
                    <th className="px-3 py-2.5 font-medium">窗口占用</th>
                    <th className="px-3 py-2.5 font-medium">当前 TPS</th>
                    <th className="px-3 py-2.5 font-medium">成功 / 失败</th>
                    <th className="px-3 py-2.5 pr-4 font-medium">回执</th>
                  </tr>
                </thead>
                <tbody>
                  {(liveSnapshot?.channelMetrics ?? []).length === 0 ? (
                    channels.filter((ch) => ch.enabled !== false).length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-ink-3">
                          压测启动后将在此实时显示各通道 TCP 连接数与滑动窗口水位
                        </td>
                      </tr>
                    ) : (
                      channels
                        .filter((ch) => ch.enabled !== false)
                        .map((ch) => {
                          const pst = channelPoolStatuses[ch.id];
                          const poolOnline = pst?.connectedConnections ?? 0;
                          const poolMax =
                            pst?.httpMaxSockets ?? Math.max(1, ch.connections ?? 2);
                          const httpSocketsTotal =
                            (pst?.httpActiveSockets ?? 0) + (pst?.httpFreeSockets ?? 0);
                          return (
                            <tr
                              key={ch.id}
                              className="border-b border-line/60 last:border-b-0 hover:bg-hover"
                            >
                              <td className="py-2.5 pl-4 pr-3 font-medium text-ink">
                                {ch.name}
                                <span className="ml-2 font-mono text-[11px] font-normal text-ink-3">
                                  {ch.host}:{ch.port}
                                </span>
                              </td>
                              <td className="px-3 py-2.5">
                                <ProtocolBadge protocol={ch.protocol} />
                              </td>
                              <td className="px-3 py-2.5 text-ink-2 tabular-nums">
                                {ch.protocol === 'http_v3' ? (
                                  <div className="space-y-0.5">
                                    <div>
                                      {pst?.keepConnected
                                        ? `${httpSocketsTotal}/${ch.connections ?? 2} 条`
                                        : `0/${ch.connections ?? 2} 条（按需建连）`}
                                    </div>
                                    {pst?.keepConnected && (
                                      <div className="text-[11px] text-ink-3">
                                        常驻 {poolOnline} · 活跃 {pst.httpActiveSockets ?? 0} · 空闲{' '}
                                        {pst.httpFreeSockets ?? 0}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span>
                                    {poolOnline}/{poolMax} 条
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-xs text-ink-3 tabular-nums">
                                0/{ch.windowSize}（待机）
                              </td>
                              <td className="px-3 py-2.5 text-ink-3 tabular-nums">0</td>
                              <td className="px-3 py-2.5 text-ink-3 tabular-nums">0 / 0</td>
                              <td className="px-3 py-2.5 pr-4 text-ink-3 tabular-nums">0/0</td>
                            </tr>
                          );
                        })
                    )
                  ) : (
                    liveSnapshot?.channelMetrics.map((c) => {
                      const winPct =
                        c.windowCapacity > 0
                          ? Math.min(100, Math.round((c.inFlight / c.windowCapacity) * 100))
                          : 0;
                      return (
                        <tr
                          key={c.channelId}
                          className="border-b border-line/60 last:border-b-0 hover:bg-hover"
                        >
                          <td className="py-2.5 pl-4 pr-3 font-medium text-ink">
                            {c.channelName}
                          </td>
                          <td className="px-3 py-2.5">
                            <ProtocolBadge protocol={c.protocol} />
                          </td>
                          <td className="px-3 py-2.5 text-ink-2 tabular-nums">
                            {c.protocol === 'http_v3' && c.httpMaxSockets !== undefined ? (
                              <div className="space-y-0.5">
                                <div>
                                  {c.activeConnections}/{c.httpMaxSockets} 条
                                </div>
                                <div className="text-[11px] text-ink-3">
                                  活跃 {c.httpActiveSockets ?? 0} · 空闲 {c.httpFreeSockets ?? 0}
                                  {(c.httpQueuedRequests ?? 0) > 0 && (
                                    <span
                                      title="请求正在 Agent 队列等待空闲 Socket，说明已触及公网 RTT 并发上限，建议调大并发连接数"
                                      className="ml-1 inline-flex rounded bg-amber-500/15 px-1 py-0.5 font-medium text-amber-600 dark:text-amber-400"
                                    >
                                      排队 {c.httpQueuedRequests}
                                    </span>
                                  )}
                                </div>
                              </div>
                            ) : (
                              <span>{c.activeConnections} 条</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="flex items-center gap-2">
                              <div className="h-1.5 w-20 overflow-hidden rounded-full bg-well">
                                <div
                                  className="h-full bg-brand"
                                  style={{ width: `${winPct}%` }}
                                />
                              </div>
                              <span className="text-xs text-ink-2 tabular-nums">
                                {c.inFlight}/{c.windowCapacity}
                              </span>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 font-semibold text-brand tabular-nums">
                            {c.currentPduTps}
                          </td>
                          <td className="px-3 py-2.5 tabular-nums">
                            <span className="font-medium text-ok">{c.pduSuccess}</span>
                            <span className="mx-1 text-line-strong">/</span>
                            <span className="font-medium text-danger">{c.pduFailed}</span>
                          </td>
                          <td className="px-3 py-2.5 pr-4 text-ink-2 tabular-nums">
                            {c.reportsDelivered}/{c.reportsReceived}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>
        </section>}
{view==='failures'&&

        <section className="flex flex-col overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <div className="flex items-center gap-1 rounded-[5px] border border-line bg-bench p-0.5 text-xs">
              <button
                onClick={() => setDiagTab('errors')}
                className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                  diagTab === 'errors'
                    ? 'bg-panel text-ink shadow-xs'
                    : 'text-ink-3 hover:text-ink'
                }`}
              >
                错误码 ({totalErrors})
              </button>
              <button
                onClick={() => setDiagTab('failures')}
                className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                  diagTab === 'failures'
                    ? 'bg-panel text-ink shadow-xs'
                    : 'text-ink-3 hover:text-ink'
                }`}
              >
                失败样本 ({s?.failedSamplesCount ?? latestHistoryRun?.failedSamples?.length ?? 0})
              </button>
            </div>
            <span className="text-xs text-ink-3 tabular-nums">
              最近 100 条留样
            </span>
          </div>
          <div className="flex flex-1 flex-col justify-center p-4">
            {diagTab === 'errors' ? (
              errorEntries.length === 0 ? (
                <div className="flex items-center justify-center gap-2 rounded-[6px] bg-ok/8 px-4 py-7 text-xs font-medium text-ok">
                  <span className="h-2 w-2 rounded-full bg-ok" />
                  <span>当前全程 0 错误码，协议响应与回执状态正常</span>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {errorEntries.map(([code, cnt]) => {
                    const pct = totalErrors > 0 ? Math.round((cnt / totalErrors) * 100) : 0;
                    return (
                      <div key={code} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-mono font-medium text-danger">{code}</span>
                          <span className="font-mono text-ink-2 tabular-nums">
                            {cnt} ({pct}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                          <div
                            className="h-full bg-danger"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : activeFailures.length === 0 ? (
              <div className="flex items-center justify-center gap-2 rounded-[6px] bg-ok/8 px-4 py-7 text-xs font-medium text-ok">
                <span className="h-2 w-2 rounded-full bg-ok" />
                <span>暂无失败或异常回执样本</span>
              </div>
            ) : (
              <div className="max-h-[220px] space-y-1.5 overflow-y-auto pr-1 text-xs">
                {activeFailures.slice(0, 20).map((f) => (
                  <div
                    key={f.id}
                    className="rounded-[5px] border border-line bg-bench px-2.5 py-1.5"
                  >
                    <div className="flex items-center justify-between font-mono text-[11px]">
                      <span className="font-semibold text-danger">
                        {f.kind === 'report_failed'
                          ? '回执异常'
                          : f.kind === 'timeout'
                            ? '提交超时'
                            : f.kind === 'net_error'
                              ? '网络异常'
                              : '提交拒收'}{' '}
                        · {f.code}
                      </span>
                      <span className="text-ink-3">{f.protocol.toUpperCase()}</span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[11px] text-ink-2">
                      <span className="truncate">{f.message || f.phone || '-'}</span>
                      {f.msgId && (
                        <span className="ml-2 shrink-0 font-mono text-[10px] text-ink-3">
                          {f.msgId.slice(-8)}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>}
      </div>
    </div>
  );
}
