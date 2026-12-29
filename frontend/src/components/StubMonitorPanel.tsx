import { useConfirmAction } from './ConfirmAction.tsx';
import { useEffect, useMemo, useState } from 'react';
import type {
  CarrierKey,
  MockGatewayConfig,
  StubCarrierSummary,
  StubTelemetryPoint,
  StubTelemetryRollupPoint,
  StubTelemetrySnapshot,
} from '@sms-lab/shared';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Download,
  History,
  Layers,
  ShieldCheck,
  UserCheck,
  Users,
  VolumeX,
  ZapOff,
} from 'lucide-react';
import {
  Area,
  AreaChart,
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
import { useDownload } from '../components/useDownload.ts';
import { api } from '../api/client.ts';
import { ProtocolBadge } from './StatusBadge.tsx';
import {
  downsampleSeries,
  formatWindowDuration,
  TimeWindowSelector,
  type TimeWindowSec,
} from './TimeWindowSelector.tsx';

type MonitorScope = 'all' | CarrierKey;
type AllChartMode = 'total' | 'carriers' | 'split';
type LongTermRange = null | '6h' | '24h' | '7d' | '30d';

const CARRIER_UI: Record<
  CarrierKey,
  {
    shortLabel: string;
    color: string;
    scopeLineColor: string;
    protocolText: string;
  }
> = {
  cmcc: {
    shortLabel: '中国移动 CMPP',
    color: '#0284C7',
    scopeLineColor: 'var(--scope-cmcc)',
    protocolText: 'CMPP 2.0 / 3.0',
  },
  cucc: {
    shortLabel: '中国联通 SGIP',
    color: '#E11D48',
    scopeLineColor: 'var(--scope-cucc)',
    protocolText: 'SGIP 1.2',
  },
  ctcc: {
    shortLabel: '中国电信 SMGP',
    color: '#059669',
    scopeLineColor: 'var(--scope-ctcc)',
    protocolText: 'SMGP 3.0',
  },
  intl: {
    shortLabel: '国际 SMPP',
    color: '#7C3AED',
    scopeLineColor: '#A78BFA',
    protocolText: 'SMPP 3.4',
  },
  http: {
    shortLabel: 'HTTP / V3',
    color: '#0891B2',
    scopeLineColor: '#22D3EE',
    protocolText: 'HTTP GW / HTTP V3',
  },
};

function protocolCarrier(proto: MockGatewayConfig['protocol']): CarrierKey {
  if (proto === 'sgip12') return 'cucc';
  if (proto === 'smgp3') return 'ctcc';
  if (proto === 'smpp34') return 'intl';
  if (proto.startsWith('http_')) return 'http';
  return 'cmcc';
}

function buildFallbackTelemetry(
  mocks: MockGatewayConfig[],
  rulesCount: number,
  accountsCount: number
): StubTelemetrySnapshot {
  const buckets: Record<CarrierKey, MockGatewayConfig[]> = {
    cmcc: [],
    cucc: [],
    ctcc: [],
    intl: [],
    http: [],
  };
  const errMap: Record<string, number> = {};
  let totalSessions = 0;
  let totalTcpConnections = 0;
  let totalInFlightRequests = 0;
  let runningInstances = 0;
  let totalInboundTps = 0;
  let totalOutboundReportTps = 0;
  let totalReceived = 0;
  let totalFailed = 0;
  let totalReportsSent = 0;
  let totalThrottled = 0;
  let totalDropped = 0;

  for (const m of mocks) {
    if (m.running) runningInstances++;
    totalSessions += m.activeSessions;
    totalTcpConnections += m.activeTcpConnections ?? m.activeSessions;
    totalInFlightRequests += m.inFlightRequests ?? 0;
    totalInboundTps += m.inboundSubmitTps ?? 0;
    totalOutboundReportTps += m.outboundReportTps ?? 0;
    totalReceived += m.totalReceived;
    totalFailed += m.totalFailed;
    totalReportsSent += m.totalReportsSent;
    totalThrottled += m.totalThrottled ?? 0;
    totalDropped += m.totalDropped ?? 0;
    for (const [k, v] of Object.entries(m.errorCodeCounts ?? {})) {
      errMap[k] = (errMap[k] ?? 0) + v;
    }
    buckets[protocolCarrier(m.protocol)].push(m);
  }

  const totalAccepted = Math.max(0, totalReceived - totalFailed);
  const metaList: Array<{ carrier: CarrierKey; label: string; protocols: MockGatewayConfig['protocol'][] }> = [
    { carrier: 'cmcc', label: '中国移动 (CMPP)', protocols: ['cmpp2', 'cmpp3'] },
    { carrier: 'cucc', label: '中国联通 (SGIP)', protocols: ['sgip12'] },
    { carrier: 'ctcc', label: '中国电信 (SMGP)', protocols: ['smgp3'] },
    ...(buckets.intl.length > 0
      ? [{ carrier: 'intl' as const, label: '国际短信 (SMPP)', protocols: ['smpp34' as const] }]
      : []),
    ...(buckets.http.length > 0
      ? [
          {
            carrier: 'http' as const,
            label: 'HTTP 网关',
            protocols: ['http_gw' as const, 'http_v3' as const, 'http_plain' as const, 'http_techown' as const],
          },
        ]
      : []),
  ];

  const carriers: StubCarrierSummary[] = metaList.map((meta) => {
    const list = buckets[meta.carrier];
    let rx = 0;
    let fail = 0;
    let inTps = 0;
    let rptTps = 0;
    let sess = 0;
    let tcpConns = 0;
    let inFlightReqs = 0;
    let cbActive = 0;
    let running = 0;
    let throttled = 0;
    let dropped = 0;
    let rpts = 0;
    const cErr: Record<string, number> = {};
    for (const m of list) {
      if (m.running) running++;
      sess += m.activeSessions;
      tcpConns += m.activeTcpConnections ?? m.activeSessions;
      inFlightReqs += m.inFlightRequests ?? 0;
      cbActive += m.callbackActiveSockets ?? 0;
      inTps += m.inboundSubmitTps ?? 0;
      rptTps += m.outboundReportTps ?? 0;
      rx += m.totalReceived;
      fail += m.totalFailed;
      throttled += m.totalThrottled ?? 0;
      dropped += m.totalDropped ?? 0;
      rpts += m.totalReportsSent;
      for (const [k, v] of Object.entries(m.errorCodeCounts ?? {})) {
        cErr[k] = (cErr[k] ?? 0) + v;
      }
    }
    const acc = Math.max(0, rx - fail);
    return {
      carrier: meta.carrier,
      label: meta.label,
      protocols: meta.protocols,
      runningInstances: running,
      totalInstances: list.length,
      activeSessions: sess,
      activeTcpConnections: tcpConns,
      inFlightRequests: inFlightReqs,
      callbackActiveSockets: cbActive,
      inboundSubmitTps: inTps,
      outboundReportTps: rptTps,
      peakInboundTps: inTps,
      totalReceived: rx,
      totalAccepted: acc,
      totalFailed: fail,
      totalThrottled: throttled,
      totalDropped: dropped,
      totalReportsSent: rpts,
      acceptRatePct: rx > 0 ? Number(((acc / rx) * 100).toFixed(2)) : 100,
      errorCodeCounts: cErr,
    };
  });

  const perProtocol: StubTelemetryPoint['perProtocol'] = {
    cmpp2: { inboundTps: 0, reportTps: 0, sessions: 0 },
    cmpp3: { inboundTps: 0, reportTps: 0, sessions: 0 },
    sgip12: { inboundTps: 0, reportTps: 0, sessions: 0 },
    smgp3: { inboundTps: 0, reportTps: 0, sessions: 0 },
    smpp34: { inboundTps: 0, reportTps: 0, sessions: 0 },
    http_plain: { inboundTps: 0, reportTps: 0, sessions: 0 },
    http_techown: { inboundTps: 0, reportTps: 0, sessions: 0 },
    http_gw: { inboundTps: 0, reportTps: 0, sessions: 0 },
    http_v3: { inboundTps: 0, reportTps: 0, sessions: 0 },
  };
  for (const m of mocks) {
    const slot = perProtocol[m.protocol];
    if (slot) {
      slot.inboundTps += m.inboundSubmitTps ?? 0;
      slot.reportTps += m.outboundReportTps ?? 0;
      slot.sessions += m.activeSessions;
    }
  }

  const now = new Date();
  const pt: StubTelemetryPoint = {
    timestamp: now.toISOString(),
    timeLabel: now.toLocaleTimeString('zh-CN', { hour12: false }),
    totalInboundTps,
    totalOutboundReportTps,
    totalSessions,
    cmccInboundTps: carriers[0].inboundSubmitTps,
    cuccInboundTps: carriers[1].inboundSubmitTps,
    ctccInboundTps: carriers[2].inboundSubmitTps,
    intlInboundTps: carriers.find((c) => c.carrier === 'intl')?.inboundSubmitTps ?? 0,
    httpInboundTps: carriers.find((c) => c.carrier === 'http')?.inboundSubmitTps ?? 0,
    cmccReportTps: carriers[0].outboundReportTps,
    cuccReportTps: carriers[1].outboundReportTps,
    ctccReportTps: carriers[2].outboundReportTps,
    intlReportTps: carriers.find((c) => c.carrier === 'intl')?.outboundReportTps ?? 0,
    httpReportTps: carriers.find((c) => c.carrier === 'http')?.outboundReportTps ?? 0,
    perProtocol,
    perInstance: {},
  };

  return {
    timestamp: pt.timestamp,
    totalSessions,
    totalTcpConnections,
    totalInFlightRequests,
    runningInstances,
    totalInstances: mocks.length,
    totalInboundTps,
    totalOutboundReportTps,
    peakInboundTps: totalInboundTps,
    totalReceived,
    totalAccepted,
    totalFailed,
    totalReportsSent,
    totalThrottled,
    totalDropped,
    acceptRatePct:
      totalReceived > 0 ? Number(((totalAccepted / totalReceived) * 100).toFixed(2)) : 100,
    rulesCount,
    totalRuleHits: 0,
    accountsCount,
    errorCodeCounts: errMap,
    carriers,
    instances: mocks,
    history: [pt],
  };
}

function ErrorCodeList({
  counts,
  emptyText,
}: {
  counts: Record<string, number>;
  emptyText: string;
}) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((acc, [, v]) => acc + v, 0);

  if (entries.length === 0) {
    return (
      <div className="flex h-36 flex-col items-center justify-center text-center text-xs text-ink-3">
        <ShieldCheck className="mb-1.5 h-5 w-5 text-ok" />
        <span>{emptyText}</span>
      </div>
    );
  }

  return (
    <div className="space-y-2.5 p-4">
      {entries.map(([code, count]) => {
        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
        return (
          <div key={code} className="space-y-1 text-xs">
            <div className="flex items-center justify-between font-mono tabular-nums">
              <span className="font-medium text-ink">{code}</span>
              <span className="text-danger">
                {count} 次 ({pct}%)
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-well">
              <div
                className="h-full bg-danger transition-[width] duration-200 ease-out"
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function StubMonitorPanel({
  telemetry,
  telemetryUnavailable = false,
  mocks,
  rulesCount,
  accountsCount,
}: {
  telemetry: StubTelemetrySnapshot | null;
  telemetryUnavailable?: boolean;
  mocks: MockGatewayConfig[];
  rulesCount: number;
  accountsCount: number;
}) {
  const [scope, setScope] = useState<MonitorScope>('all');
  const [chartMode, setChartMode] = useState<AllChartMode>('total');
  const [respChartMode, setRespChartMode] = useState<'quantiles' | 'carriers'>('quantiles');
  const [windowSec, setWindowSec] = useState<TimeWindowSec>(300);
  const [longTermRange, setLongTermRange] = useState<LongTermRange>(null);
  const [longTermHistory, setLongTermHistory] = useState<StubTelemetryRollupPoint[]>([]);
  const [loadingLongTerm, setLoadingLongTerm] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const confirm = useConfirmAction();
  const downloadAuthenticated = useDownload();
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (!longTermRange) return;
    let active = true;
    setLoadingLongTerm(true);
    api
      .getStubTelemetryHistory(longTermRange)
      .then((rows) => {
        if (active) setLongTermHistory(rows);
      })
      .catch(() => {
        if (active) setLongTermHistory([]);
      })
      .finally(() => {
        if (active) setLoadingLongTerm(false);
      });
    return () => {
      active = false;
    };
  }, [longTermRange]);

  const handleSessionKick = async (
    instanceId: string,
    sessionId: string,
    mode: 'graceful' | 'rst'
  ) => {
    setActionBusy(`${sessionId}:${mode}`);
    try {
      await api.kickStubSession(instanceId, sessionId, mode);
      setActionFeedback(
        mode === 'rst' ? `已向会话 ${sessionId} 发送 TCP RST 闪断` : `已优雅踢断会话 ${sessionId}`
      );
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : '操作失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleSessionBlackhole = async (
    instanceId: string,
    sessionId: string,
    nextEnabled: boolean
  ) => {
    setActionBusy(`${sessionId}:bh`);
    try {
      await api.setStubSessionBlackhole(instanceId, sessionId, nextEnabled);
      setActionFeedback(
        nextEnabled ? `会话 ${sessionId} 已进入黑洞静音（不回包）` : `会话 ${sessionId} 已解除黑洞`
      );
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : '操作失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleAccountKick = async (account: string, mode: 'graceful' | 'rst') => {
    setActionBusy(`acc:${account}`);
    try {
      const targetInsts = (data.instances.length > 0 ? data.instances : mocks).filter((m) =>
        m.sessions?.some((s) => s.account === account)
      );
      let totalKicked = 0;
      for (const inst of targetInsts) {
        const res = await api.kickStubAccount(inst.id ?? inst.protocol, account, mode);
        totalKicked += res.kickedCount;
      }
      setActionFeedback(`已断开账号 ${account} 的 ${totalKicked} 条在线连接`);
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : '踢断账号失败');
    } finally {
      setActionBusy(null);
    }
  };

  const data = useMemo(
    () => telemetry ?? buildFallbackTelemetry(mocks, rulesCount, accountsCount),
    [telemetry, mocks, rulesCount, accountsCount]
  );

  const rawHistory = useMemo(
    () =>
      data.history.length > 0
        ? data.history
        : buildFallbackTelemetry(mocks, rulesCount, accountsCount).history,
    [data.history, mocks, rulesCount, accountsCount]
  );

  const windowedHistory = useMemo(
    () => (windowSec > 0 ? rawHistory.slice(-windowSec) : rawHistory),
    [rawHistory, windowSec]
  );

  const chartSeries = useMemo(() => {
    const mapped = windowedHistory.map((p) => ({
      t: p.timeLabel,
      totalIn: p.totalInboundTps,
      totalRpt: p.totalOutboundReportTps,
      cmccIn: p.cmccInboundTps,
      cuccIn: p.cuccInboundTps,
      ctccIn: p.ctccInboundTps,
      intlIn: p.intlInboundTps ?? 0,
      httpIn: p.httpInboundTps ?? 0,
      cmccRpt: p.cmccReportTps,
      cuccRpt: p.cuccReportTps,
      ctccRpt: p.ctccReportTps,
      intlRpt: p.intlReportTps ?? 0,
      httpRpt: p.httpReportTps ?? 0,
      cmpp2In: p.perProtocol?.cmpp2?.inboundTps ?? 0,
      cmpp3In: p.perProtocol?.cmpp3?.inboundTps ?? 0,
      respAvg: p.reportRespAvgMs ?? 0,
      respP95: p.reportRespP95Ms ?? 0,
      respP99: p.reportRespP99Ms ?? 0,
      respMax: p.reportRespMaxMs ?? 0,
      cmccRespAvg: p.cmccReportRespAvgMs ?? 0,
      cuccRespAvg: p.cuccReportRespAvgMs ?? 0,
      ctccRespAvg: p.ctccReportRespAvgMs ?? 0,
      intlRespAvg: p.intlReportRespAvgMs ?? 0,
      httpRespAvg: p.httpReportRespAvgMs ?? 0,
      cmccRespP95: p.cmccReportRespP95Ms ?? 0,
      cuccRespP95: p.cuccReportRespP95Ms ?? 0,
      ctccRespP95: p.ctccReportRespP95Ms ?? 0,
      intlRespP95: p.intlReportRespP95Ms ?? 0,
      httpRespP95: p.httpReportRespP95Ms ?? 0,
    }));
    const round1 = (sum: number, n: number) => Math.round((sum / n) * 10) / 10;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    return downsampleSeries(mapped, 180, (bucket) => {
      let totalIn = 0,
        totalRpt = 0,
        cmccIn = 0,
        cuccIn = 0,
        ctccIn = 0,
        intlIn = 0,
        httpIn = 0,
        cmccRpt = 0,
        cuccRpt = 0,
        ctccRpt = 0,
        intlRpt = 0,
        httpRpt = 0,
        cmpp2In = 0,
        cmpp3In = 0,
        respAvg = 0,
        respP95 = 0,
        respP99 = 0,
        respMax = 0,
        cmccRespAvg = 0,
        cuccRespAvg = 0,
        ctccRespAvg = 0,
        intlRespAvg = 0,
        httpRespAvg = 0,
        cmccRespP95 = 0,
        cuccRespP95 = 0,
        ctccRespP95 = 0,
        intlRespP95 = 0,
        httpRespP95 = 0;
      const n = bucket.length;
      for (let i = 0; i < n; i++) {
        const b = bucket[i];
        totalIn += b.totalIn;
        totalRpt += b.totalRpt;
        cmccIn += b.cmccIn;
        cuccIn += b.cuccIn;
        ctccIn += b.ctccIn;
        intlIn += b.intlIn;
        httpIn += b.httpIn;
        cmccRpt += b.cmccRpt;
        cuccRpt += b.cuccRpt;
        ctccRpt += b.ctccRpt;
        intlRpt += b.intlRpt;
        httpRpt += b.httpRpt;
        cmpp2In += b.cmpp2In;
        cmpp3In += b.cmpp3In;
        respAvg += b.respAvg;
        if (b.respP95 > respP95) respP95 = b.respP95;
        if (b.respP99 > respP99) respP99 = b.respP99;
        if (b.respMax > respMax) respMax = b.respMax;
        cmccRespAvg += b.cmccRespAvg;
        cuccRespAvg += b.cuccRespAvg;
        ctccRespAvg += b.ctccRespAvg;
        intlRespAvg += b.intlRespAvg;
        httpRespAvg += b.httpRespAvg;
        if (b.cmccRespP95 > cmccRespP95) cmccRespP95 = b.cmccRespP95;
        if (b.cuccRespP95 > cuccRespP95) cuccRespP95 = b.cuccRespP95;
        if (b.ctccRespP95 > ctccRespP95) ctccRespP95 = b.ctccRespP95;
        if (b.intlRespP95 > intlRespP95) intlRespP95 = b.intlRespP95;
        if (b.httpRespP95 > httpRespP95) httpRespP95 = b.httpRespP95;
      }
      return {
        t: bucket[n - 1].t,
        totalIn: round1(totalIn, n),
        totalRpt: round1(totalRpt, n),
        cmccIn: round1(cmccIn, n),
        cuccIn: round1(cuccIn, n),
        ctccIn: round1(ctccIn, n),
        intlIn: round1(intlIn, n),
        httpIn: round1(httpIn, n),
        cmccRpt: round1(cmccRpt, n),
        cuccRpt: round1(cuccRpt, n),
        ctccRpt: round1(ctccRpt, n),
        intlRpt: round1(intlRpt, n),
        httpRpt: round1(httpRpt, n),
        cmpp2In: round1(cmpp2In, n),
        cmpp3In: round1(cmpp3In, n),
        respAvg: round2(respAvg / n),
        respP95: round2(respP95),
        respP99: round2(respP99),
        respMax: round2(respMax),
        cmccRespAvg: round2(cmccRespAvg / n),
        cuccRespAvg: round2(cuccRespAvg / n),
        ctccRespAvg: round2(ctccRespAvg / n),
        intlRespAvg: round2(intlRespAvg / n),
        httpRespAvg: round2(httpRespAvg / n),
        cmccRespP95: round2(cmccRespP95),
        cuccRespP95: round2(cuccRespP95),
        ctccRespP95: round2(ctccRespP95),
        intlRespP95: round2(intlRespP95),
        httpRespP95: round2(httpRespP95),
      };
    });
  }, [windowedHistory]);

  const sparkSeries = useMemo(() => {
    const round1 = (sum: number, n: number) => Math.round((sum / n) * 10) / 10;
    return downsampleSeries(chartSeries, 50, (bucket) => {
      let cmccIn = 0,
        cuccIn = 0,
        ctccIn = 0,
        intlIn = 0,
        httpIn = 0;
      const n = bucket.length;
      for (let i = 0; i < n; i++) {
        cmccIn += bucket[i].cmccIn;
        cuccIn += bucket[i].cuccIn;
        ctccIn += bucket[i].ctccIn;
        intlIn += bucket[i].intlIn;
        httpIn += bucket[i].httpIn;
      }
      return {
        ...bucket[n - 1],
        cmccIn: round1(cmccIn, n),
        cuccIn: round1(cuccIn, n),
        ctccIn: round1(ctccIn, n),
        intlIn: round1(intlIn, n),
        httpIn: round1(httpIn, n),
      };
    });
  }, [chartSeries]);

  const activeCarrier: StubCarrierSummary | null =
    scope === 'all' ? null : data.carriers.find((c) => c.carrier === scope) ?? null;

  const scopedInstances = useMemo(() => {
    const list = data.instances.length > 0 ? data.instances : mocks;
    if (scope === 'all') return list;
    return list.filter((m) => protocolCarrier(m.protocol) === scope);
  }, [data.instances, mocks, scope]);

  const httpV3Overview = useMemo(() => {
    const list = (data.instances.length > 0 ? data.instances : mocks).filter(
      (m) => m.protocol === 'http_v3'
    );
    let tcp = 0;
    let inFlight = 0;
    let cbActive = 0;
    let cbFree = 0;
    for (const inst of list) {
      tcp += inst.activeTcpConnections ?? inst.activeSessions ?? 0;
      inFlight += inst.inFlightRequests ?? 0;
      cbActive += inst.callbackActiveSockets ?? 0;
      cbFree += inst.callbackFreeSockets ?? 0;
    }
    return { count: list.length, tcp, inFlight, cbActive, cbFree };
  }, [data.instances, mocks]);

  const activeSessionsList = useMemo(() => {
    const rows: Array<{
      instanceId: string;
      instanceName: string;
      protocol: MockGatewayConfig['protocol'];
      port: number;
      sessionId: string;
      remoteIp: string;
      remotePort: number;
      account: string;
      authenticated: boolean;
      receivedCount: number;
      failedCount: number;
      blackhole?: boolean;
      missedHeartbeats?: number;
      tcpConnections?: number;
    }> = [];
    for (const inst of scopedInstances) {
      for (const s of inst.sessions ?? []) {
        rows.push({
          instanceId: inst.id ?? inst.protocol,
          instanceName: inst.name,
          protocol: inst.protocol,
          port: inst.port,
          sessionId: s.sessionId,
          remoteIp: s.remoteIp,
          remotePort: s.remotePort,
          account: s.account,
          authenticated: s.authenticated,
          receivedCount: s.receivedCount,
          failedCount: s.failedCount,
          blackhole: s.blackhole,
          missedHeartbeats: s.missedHeartbeats,
          tcpConnections: s.tcpConnections,
        });
      }
    }
    return rows;
  }, [scopedInstances]);

  const longTermSeries = useMemo(
    () =>
      longTermHistory.map((p) => ({
        t: p.timeLabel,
        avgIn: p.avgInboundTps,
        peakIn: p.peakInboundTps,
        avgRpt: p.avgReportTps,
        avgRespMs: p.avgReportRespMs ?? 0,
        p95RespMs: p.p95ReportRespMs ?? 0,
        maxRespMs: p.maxReportRespMs ?? 0,
        sessions: p.activeSessions,
      })),
    [longTermHistory]
  );

  const scopedErrorCounts =
    scope === 'all' ? data.errorCodeCounts : activeCarrier?.errorCodeCounts ?? {};

  return (
    <section
      aria-label="运营商挡板监控面板"
      className="space-y-4 rounded-[10px] border border-line bg-panel p-4 shadow-panel"
    >
      {/* Scope Switcher Bar */}
      {telemetryUnavailable && (
        <div className="flex items-center gap-2 rounded-[6px] border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            未检测到新版挡板遥测接口 (/api/stub/telemetry)，若本地后端仍运行旧进程，请重启后端服务 (npm start) 后刷新页面。
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setScope('all')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[5px] border px-3 text-xs font-medium transition-colors ${
              scope === 'all'
                ? 'border-brand bg-brand text-white'
                : 'border-line bg-bench text-ink-2 hover:border-brand hover:text-ink'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            <span>总监控面板</span>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                scope === 'all' ? 'bg-white/20 text-white' : 'bg-well text-ink-2'
              }`}
            >
              {data.totalInboundTps}/s
            </span>
          </button>

          {data.carriers.map((c) => {
            const ui = CARRIER_UI[c.carrier];
            const active = scope === c.carrier;
            return (
              <button
                key={c.carrier}
                type="button"
                onClick={() => setScope(c.carrier)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-[5px] border px-3 text-xs font-medium transition-colors ${
                  active
                    ? 'border-brand bg-brand text-white'
                    : 'border-line bg-bench text-ink-2 hover:border-line-strong hover:text-ink'
                }`}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: active ? '#ffffff' : ui.color }}
                />
                <span>{ui.shortLabel}</span>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                    active ? 'bg-white/20 text-white' : 'bg-well text-ink-3'
                  }`}
                >
                  {c.inboundSubmitTps}/s
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line bg-bench px-2.5 text-xs text-ink-2 hover:text-ink"
        >
          {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          <span>{collapsed ? '展开监控波形' : '收起监控面板'}</span>
        </button>
      </div>

      {!collapsed && (
        <>
          {/* Theme-aware Oscilloscope */}
          <div className="scope-surface overflow-hidden rounded-[8px] border border-scope-line bg-scope text-scope-ink">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-scope-line bg-scope-bar px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-semibold text-scope-ink">
                  {scope === 'all'
                    ? '三网运营商挡板总吞吐示波器'
                    : `${activeCarrier?.label ?? ''} 专属运行监控`}
                </span>
                <span className="rounded-[4px] border border-scope-line bg-scope px-2 py-0.5 font-mono text-[11px] text-scope-ink-2 tabular-nums">
                  {scope === 'all'
                    ? `在线实例 ${data.runningInstances}/${data.totalInstances}`
                    : `在线实例 ${activeCarrier?.runningInstances ?? 0}/${activeCarrier?.totalInstances ?? 0} · ${CARRIER_UI[scope].protocolText}`}
                </span>
                <span className="font-mono text-[11px] text-scope-ink-3 tabular-nums">
                  采样窗口 {windowedHistory.length}s / {formatWindowDuration(windowSec)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <TimeWindowSelector
                  value={windowSec}
                  onChange={(w) => {
                    setLongTermRange(null);
                    setWindowSec(w);
                  }}
                  ariaLabel="挡板监控采样时间窗口"
                />
                <div className="flex items-center rounded-[5px] border border-scope-line bg-scope p-0.5 text-xs">
                  <History className="mx-1.5 h-3 w-3 text-scope-ink-3" />
                  {(['6h', '24h', '7d', '30d'] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setLongTermRange(longTermRange === r ? null : r)}
                      className={`rounded-[4px] px-2 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                        longTermRange === r
                          ? 'bg-scope-pill text-scope-ink'
                          : 'text-scope-ink-3 hover:text-scope-ink'
                      }`}
                      title="查询 SQLite 持久化 1 分钟聚合长周期趋势"
                    >
                      {r}
                    </button>
                  ))}
                  {longTermRange && (
                    <button
                      type="button"
                      onClick={() =>
                        void downloadAuthenticated(
                          `/api/stub/telemetry/history/export?range=${longTermRange}&format=csv`,
                          `stub-telemetry-${longTermRange}.csv`
                        )
                      }
                      title={`导出 ${longTermRange} 分钟聚合 CSV`}
                      className="ml-0.5 inline-flex items-center gap-0.5 rounded-[4px] px-1.5 py-0.5 text-[11px] text-scope-ink-2 hover:bg-scope-pill hover:text-scope-ink"
                    >
                      <Download className="h-3 w-3" />
                      <span>CSV</span>
                    </button>
                  )}
                </div>
                {scope === 'all' && !longTermRange && (
                  <div className="flex items-center rounded-[5px] border border-scope-line bg-scope p-0.5 text-xs">
                    {(
                      [
                        { id: 'total', label: '总吞吐波形' },
                        { id: 'carriers', label: '三网对比' },
                        { id: 'split', label: '双图并排' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setChartMode(opt.id)}
                        className={`rounded-[4px] px-2.5 py-1 font-medium transition-colors ${
                          chartMode === opt.id
                            ? 'bg-scope-pill text-scope-ink'
                            : 'text-scope-ink-3 hover:text-scope-ink'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_336px]">
              {/* Left Chart Area */}
              <div className="min-w-0 p-4">
                {longTermRange ? (
                  <div className="h-[244px] rounded-[6px] border border-scope-line bg-scope-canvas p-2">
                    {loadingLongTerm ? (
                      <div className="flex h-full items-center justify-center text-xs text-scope-ink-3">
                        正在加载 {longTermRange} 持久化趋势...
                      </div>
                    ) : longTermSeries.length === 0 ? (
                      <div className="flex h-full items-center justify-center text-xs text-scope-ink-3">
                        暂无 {longTermRange} 持久化聚合数据（系统每分钟自动落库一次）
                      </div>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={longTermSeries}>
                          <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                          <XAxis dataKey="t" stroke="var(--scope-axis)" fontSize={11} minTickGap={36} interval="preserveStartEnd" />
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
                            dataKey="peakIn"
                            name={`峰值入站/s (${longTermRange})`}
                            stroke="var(--scope-warn)"
                            fill="transparent"
                            strokeWidth={1.6}
                            strokeDasharray="3 3"
                            isAnimationActive={false}
                          />
                          <Area
                            type="monotone"
                            dataKey="avgIn"
                            name="分钟均入站/s"
                            stroke="var(--scope-sky)"
                            fill="var(--scope-sky)"
                            fillOpacity={0.18}
                            strokeWidth={2}
                            isAnimationActive={false}
                          />
                          <Area
                            type="monotone"
                            dataKey="avgRpt"
                            name="分钟均回执/s"
                            stroke="var(--scope-ok)"
                            fill="transparent"
                            strokeWidth={1.6}
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    )}
                  </div>
                ) : scope === 'all' ? (
                  <div
                    className={`grid gap-4 ${
                      chartMode === 'split' ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1'
                    }`}
                  >
                    {(chartMode === 'total' || chartMode === 'split') && (
                      <div className="h-[244px] rounded-[6px] border border-scope-line bg-scope-canvas p-2">
                        <ResponsiveContainer width="100%" height="100%">
                          <AreaChart data={chartSeries}>
                            <defs>
                              <linearGradient id="stubTotalInGrad" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="var(--scope-sky)" stopOpacity={0.3} />
                                <stop offset="95%" stopColor="var(--scope-sky)" stopOpacity={0} />
                              </linearGradient>
                            </defs>
                            <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                            <XAxis dataKey="t" stroke="var(--scope-axis)" fontSize={11} minTickGap={36} interval="preserveStartEnd" />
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
                              dataKey="totalIn"
                              name="总入站 SUBMIT/s"
                              stroke="var(--scope-sky)"
                              fill="url(#stubTotalInGrad)"
                              strokeWidth={2}
                              isAnimationActive={false}
                            />
                            <Area
                              type="monotone"
                              dataKey="totalRpt"
                              name="总出站 REPORT/s"
                              stroke="var(--scope-ok)"
                              fill="transparent"
                              strokeWidth={1.8}
                              isAnimationActive={false}
                            />
                          </AreaChart>
                        </ResponsiveContainer>
                      </div>
                    )}

                    {(chartMode === 'carriers' || chartMode === 'split') && (
                      <div className="h-[244px] rounded-[6px] border border-scope-line bg-scope-canvas p-2">
                        <ResponsiveContainer width="100%" height="100%">
                          <LineChart data={chartSeries}>
                            <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                            <XAxis dataKey="t" stroke="var(--scope-axis)" fontSize={11} minTickGap={36} interval="preserveStartEnd" />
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
                            <Line
                              type="monotone"
                              dataKey="cmccIn"
                              name="移动 CMPP 入站/s"
                              stroke="var(--scope-cmcc)"
                              dot={false}
                              strokeWidth={2}
                              isAnimationActive={false}
                            />
                            <Line
                              type="monotone"
                              dataKey="cuccIn"
                              name="联通 SGIP 入站/s"
                              stroke="var(--scope-cucc)"
                              dot={false}
                              strokeWidth={2}
                              isAnimationActive={false}
                            />
                            <Line
                              type="monotone"
                              dataKey="ctccIn"
                              name="电信 SMGP 入站/s"
                              stroke="var(--scope-ctcc)"
                              dot={false}
                              strokeWidth={2}
                              isAnimationActive={false}
                            />
                            {data.carriers.some((c) => c.carrier === 'intl') && (
                              <Line
                                type="monotone"
                                dataKey="intlIn"
                                name="国际 SMPP 入站/s"
                                stroke="#A78BFA"
                                dot={false}
                                strokeWidth={2}
                                isAnimationActive={false}
                              />
                            )}
                            {data.carriers.some((c) => c.carrier === 'http') && (
                              <Line
                                type="monotone"
                                dataKey="httpIn"
                                name="HTTP / HTTP V3 入站/s"
                                stroke="#22D3EE"
                                dot={false}
                                strokeWidth={2}
                                isAnimationActive={false}
                              />
                            )}
                          </LineChart>
                        </ResponsiveContainer>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="h-[244px] rounded-[6px] border border-scope-line bg-scope-canvas p-2">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={chartSeries}>
                        <defs>
                          <linearGradient id="stubCarrierGrad" x1="0" y1="0" x2="0" y2="1">
                            <stop
                              offset="5%"
                              stopColor={CARRIER_UI[scope].scopeLineColor}
                              stopOpacity={0.3}
                            />
                            <stop
                              offset="95%"
                              stopColor={CARRIER_UI[scope].scopeLineColor}
                              stopOpacity={0}
                            />
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="2 4" stroke="var(--scope-grid)" />
                        <XAxis dataKey="t" stroke="var(--scope-axis)" fontSize={11} minTickGap={36} interval="preserveStartEnd" />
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
                          dataKey={
                            scope === 'cmcc'
                              ? 'cmccIn'
                              : scope === 'cucc'
                                ? 'cuccIn'
                                : scope === 'ctcc'
                                  ? 'ctccIn'
                                  : scope === 'intl'
                                    ? 'intlIn'
                                    : 'httpIn'
                          }
                          name={`${CARRIER_UI[scope].shortLabel} 入站/s`}
                          stroke={CARRIER_UI[scope].scopeLineColor}
                          fill="url(#stubCarrierGrad)"
                          strokeWidth={2.2}
                          isAnimationActive={false}
                        />
                        <Area
                          type="monotone"
                          dataKey={
                            scope === 'cmcc'
                              ? 'cmccRpt'
                              : scope === 'cucc'
                                ? 'cuccRpt'
                                : scope === 'ctcc'
                                  ? 'ctccRpt'
                                  : scope === 'intl'
                                    ? 'intlRpt'
                                    : 'httpRpt'
                          }
                          name="出站回执/s"
                          stroke="var(--scope-warn)"
                          fill="transparent"
                          strokeWidth={1.8}
                          isAnimationActive={false}
                        />
                        {scope === 'cmcc' && (
                          <>
                            <Line
                              type="monotone"
                              dataKey="cmpp2In"
                              name="CMPP 2.0/s"
                              stroke="var(--accent-brand)"
                              strokeDasharray="3 3"
                              dot={false}
                              isAnimationActive={false}
                            />
                            <Line
                              type="monotone"
                              dataKey="cmpp3In"
                              name="CMPP 3.0/s"
                              stroke="var(--scope-violet)"
                              strokeDasharray="3 3"
                              dot={false}
                              isAnimationActive={false}
                            />
                          </>
                        )}
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                )}

                {/* Report Push RESP Latency Curve */}
                <div className="mt-3 rounded-[6px] border border-scope-line bg-scope-canvas p-2.5">
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 px-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <span className="font-semibold text-scope-ink">
                        {longTermRange
                          ? `状态推送 RESP 响应延迟趋势 (${longTermRange} · ms)`
                          : '状态推送 RESP 响应延迟曲线 (ms)'}
                      </span>
                      <span className="font-mono text-scope-sky tabular-nums">
                        Avg{' '}
                        {scope === 'all'
                          ? (data.reportRespAvgMs ?? 0)
                          : (activeCarrier?.reportRespAvgMs ?? 0)}
                        ms
                      </span>
                      <span className="font-mono text-scope-warn tabular-nums">
                        P95{' '}
                        {scope === 'all'
                          ? (data.reportRespP95Ms ?? 0)
                          : (activeCarrier?.reportRespP95Ms ?? 0)}
                        ms
                      </span>
                      <span className="font-mono text-scope-danger tabular-nums">
                        P99{' '}
                        {scope === 'all'
                          ? (data.reportRespP99Ms ?? 0)
                          : (activeCarrier?.reportRespP99Ms ?? 0)}
                        ms
                      </span>
                      {(data.reportRespPending ?? 0) > 0 && (
                        <span className="rounded bg-scope-bar px-1.5 py-0.5 font-mono text-[10px] text-scope-warn tabular-nums">
                          待响应 {data.reportRespPending}
                        </span>
                      )}
                    </div>
                    {scope === 'all' && !longTermRange && (
                      <div className="flex items-center rounded-[4px] border border-scope-line bg-scope p-0.5 text-[10px]">
                        <button
                          type="button"
                          onClick={() => setRespChartMode('quantiles')}
                          className={`rounded-[3px] px-2 py-0.5 font-medium ${
                            respChartMode === 'quantiles'
                              ? 'bg-scope-pill text-scope-ink'
                              : 'text-scope-ink-3 hover:text-scope-ink'
                          }`}
                        >
                          Avg / P95 / P99
                        </button>
                        <button
                          type="button"
                          onClick={() => setRespChartMode('carriers')}
                          className={`rounded-[3px] px-2 py-0.5 font-medium ${
                            respChartMode === 'carriers'
                              ? 'bg-scope-pill text-scope-ink'
                              : 'text-scope-ink-3 hover:text-scope-ink'
                          }`}
                        >
                          分网均值对比
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="h-[156px]">
                    {longTermRange ? (
                      longTermSeries.length === 0 ? (
                        <div className="flex h-full items-center justify-center text-xs text-scope-ink-3">
                          暂无 {longTermRange} 回执 RESP 延迟持久化数据
                        </div>
                      ) : (
                        <ResponsiveContainer width="100%" height="100%">
                          <ComposedChart data={longTermSeries}>
                            <CartesianGrid strokeDasharray="2 3" stroke="var(--scope-grid)" />
                            <XAxis
                              dataKey="t"
                              tick={{ fill: 'var(--scope-axis)', fontSize: 10 }}
                              stroke="var(--scope-axis-line)"
                              minTickGap={24}
                            />
                            <YAxis
                              tick={{ fill: 'var(--scope-axis)', fontSize: 10 }}
                              stroke="var(--scope-axis-line)"
                              width={44}
                              unit="ms"
                            />
                            <Tooltip
                              contentStyle={{
                                backgroundColor: 'var(--scope-tooltip-bg)',
                                border: '1px solid var(--scope-tooltip-border)',
                                borderRadius: 6,
                                fontSize: 11,
                                color: 'var(--scope-ink)',
                              }}
                            />
                            <Legend wrapperStyle={{ fontSize: 11, color: 'var(--scope-ink-2)' }} />
                            <Area
                              type="monotone"
                              dataKey="avgRespMs"
                              name="均值延迟 (ms)"
                              stroke="var(--scope-sky)"
                              fill="var(--scope-sky)"
                              fillOpacity={0.14}
                              strokeWidth={2}
                              isAnimationActive={false}
                            />
                            <Line
                              type="monotone"
                              dataKey="p95RespMs"
                              name="P95 延迟 (ms)"
                              stroke="var(--scope-warn)"
                              strokeWidth={1.8}
                              dot={false}
                              isAnimationActive={false}
                            />
                            <Line
                              type="monotone"
                              dataKey="maxRespMs"
                              name="峰值延迟 (ms)"
                              stroke="var(--scope-danger)"
                              strokeWidth={1.3}
                              strokeDasharray="3 3"
                              dot={false}
                              isAnimationActive={false}
                            />
                          </ComposedChart>
                        </ResponsiveContainer>
                      )
                    ) : scope === 'all' && respChartMode === 'carriers' ? (
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={chartSeries}>
                          <CartesianGrid strokeDasharray="2 3" stroke="var(--scope-grid)" />
                          <XAxis
                            dataKey="t"
                            tick={{ fill: 'var(--scope-axis)', fontSize: 10 }}
                            stroke="var(--scope-axis-line)"
                            minTickGap={24}
                          />
                          <YAxis
                            tick={{ fill: 'var(--scope-axis)', fontSize: 10 }}
                            stroke="var(--scope-axis-line)"
                            width={44}
                            unit="ms"
                          />
                          <Tooltip
                            contentStyle={{
                              backgroundColor: 'var(--scope-tooltip-bg)',
                              border: '1px solid var(--scope-tooltip-border)',
                              borderRadius: 6,
                              fontSize: 11,
                              color: 'var(--scope-ink)',
                            }}
                          />
                          <Legend wrapperStyle={{ fontSize: 11, color: 'var(--scope-ink-2)' }} />
                          <Line
                            type="monotone"
                            dataKey="cmccRespAvg"
                            name="中国移动 CMPP (ms)"
                            stroke="var(--scope-cmcc)"
                            strokeWidth={2}
                            dot={false}
                            isAnimationActive={false}
                          />
                          <Line
                            type="monotone"
                            dataKey="cuccRespAvg"
                            name="中国联通 SGIP (ms)"
                            stroke="var(--scope-cucc)"
                            strokeWidth={2}
                            dot={false}
                            isAnimationActive={false}
                          />
                          <Line
                            type="monotone"
                            dataKey="ctccRespAvg"
                            name="中国电信 SMGP (ms)"
                            stroke="var(--scope-ctcc)"
                            strokeWidth={2}
                            dot={false}
                            isAnimationActive={false}
                          />
                          {data.carriers.some((c) => c.carrier === 'intl') && (
                            <Line
                              type="monotone"
                              dataKey="intlRespAvg"
                              name="国际 SMPP (ms)"
                              stroke="#A78BFA"
                              strokeWidth={2}
                              dot={false}
                              isAnimationActive={false}
                            />
                          )}
                          {data.carriers.some((c) => c.carrier === 'http') && (
                            <Line
                              type="monotone"
                              dataKey="httpRespAvg"
                              name="HTTP 网关 (ms)"
                              stroke="#FBBF24"
                              strokeWidth={2}
                              dot={false}
                              isAnimationActive={false}
                            />
                          )}
                        </LineChart>
                      </ResponsiveContainer>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <ComposedChart data={chartSeries}>
                          <CartesianGrid strokeDasharray="2 3" stroke="var(--scope-grid)" />
                          <XAxis
                            dataKey="t"
                            tick={{ fill: 'var(--scope-axis)', fontSize: 10 }}
                            stroke="var(--scope-axis-line)"
                            minTickGap={24}
                          />
                          <YAxis
                            tick={{ fill: 'var(--scope-axis)', fontSize: 10 }}
                            stroke="var(--scope-axis-line)"
                            width={44}
                            unit="ms"
                          />
                          <Tooltip
                            contentStyle={{
                              backgroundColor: 'var(--scope-tooltip-bg)',
                              border: '1px solid var(--scope-tooltip-border)',
                              borderRadius: 6,
                              fontSize: 11,
                              color: 'var(--scope-ink)',
                            }}
                          />
                          <Legend wrapperStyle={{ fontSize: 11, color: 'var(--scope-ink-2)' }} />
                          <Area
                            type="monotone"
                            dataKey={
                              scope === 'all'
                                ? 'respAvg'
                                : scope === 'cmcc'
                                  ? 'cmccRespAvg'
                                  : scope === 'cucc'
                                    ? 'cuccRespAvg'
                                    : scope === 'ctcc'
                                      ? 'ctccRespAvg'
                                      : scope === 'intl'
                                        ? 'intlRespAvg'
                                        : 'httpRespAvg'
                            }
                            name="RESP 均值 (ms)"
                            stroke="var(--scope-sky)"
                            fill="var(--scope-sky)"
                            fillOpacity={0.14}
                            strokeWidth={2}
                            isAnimationActive={false}
                          />
                          <Line
                            type="monotone"
                            dataKey={
                              scope === 'all'
                                ? 'respP95'
                                : scope === 'cmcc'
                                  ? 'cmccRespP95'
                                  : scope === 'cucc'
                                    ? 'cuccRespP95'
                                    : scope === 'ctcc'
                                      ? 'ctccRespP95'
                                      : scope === 'intl'
                                        ? 'intlRespP95'
                                        : 'httpRespP95'
                            }
                            name="RESP P95 (ms)"
                            stroke="var(--scope-warn)"
                            strokeWidth={1.8}
                            dot={false}
                            isAnimationActive={false}
                          />
                          {scope === 'all' && (
                            <Line
                              type="monotone"
                              dataKey="respP99"
                              name="RESP P99 (ms)"
                              stroke="var(--scope-danger)"
                              strokeWidth={1.4}
                              strokeDasharray="3 3"
                              dot={false}
                              isAnimationActive={false}
                            />
                          )}
                        </ComposedChart>
                      </ResponsiveContainer>
                    )}
                  </div>
                </div>
              </div>

              {/* Right Telemetry Bay */}
              <div className="flex flex-col gap-4 border-t border-scope-line bg-scope-bar p-4 lg:border-t-0 lg:border-l">
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[8px] border border-scope-line bg-scope-line text-xs">
                  <div className="bg-scope p-3">
                    <div className="text-[11px] text-scope-ink-3">实时入站 SUBMIT</div>
                    <div className="mt-1 text-xl font-bold text-scope-sky tabular-nums">
                      {scope === 'all'
                        ? data.totalInboundTps
                        : activeCarrier?.inboundSubmitTps ?? 0}
                      <span className="ml-1 text-[11px] font-normal text-scope-ink-3">/s</span>
                    </div>
                  </div>
                  <div className="bg-scope p-3">
                    <div className="text-[11px] text-scope-ink-3">峰值入站 Peak</div>
                    <div className="mt-1 text-xl font-bold text-scope-warn tabular-nums">
                      {scope === 'all'
                        ? data.peakInboundTps
                        : activeCarrier?.peakInboundTps ?? 0}
                      <span className="ml-1 text-[11px] font-normal text-scope-ink-3">/s</span>
                    </div>
                  </div>
                  <div className="bg-scope p-3">
                    <div className="text-[11px] text-scope-ink-3">出站回执 REPORT</div>
                    <div className="mt-1 text-xl font-bold text-scope-ok tabular-nums">
                      {scope === 'all'
                        ? data.totalOutboundReportTps
                        : activeCarrier?.outboundReportTps ?? 0}
                      <span className="ml-1 text-[11px] font-normal text-scope-ink-3">/s</span>
                    </div>
                  </div>
                  <div className="bg-scope p-3">
                    <div className="text-[11px] text-scope-ink-3">受理成功率</div>
                    <div className="mt-1 text-xl font-bold text-scope-ink tabular-nums">
                      {scope === 'all'
                        ? data.acceptRatePct
                        : activeCarrier?.acceptRatePct ?? 100}
                      %
                    </div>
                  </div>
                </div>

                <dl className="divide-y divide-scope-line rounded-[8px] border border-scope-line bg-scope px-3.5 text-xs tabular-nums">
                  <div className="flex items-center justify-between gap-2 py-2.5">
                    <dt className="whitespace-nowrap text-scope-ink-3">外部客户端连接</dt>
                    <dd className="whitespace-nowrap font-semibold text-scope-ink">
                      {scope === 'all'
                        ? (data.totalTcpConnections ?? data.totalSessions)
                        : (activeCarrier?.activeTcpConnections ?? activeCarrier?.activeSessions ?? 0)}{' '}
                      连接
                    </dd>
                  </div>
                  {(scope === 'all' || scope === 'http') && httpV3Overview.count > 0 && (
                    <div className="flex items-center justify-between gap-2 py-2.5">
                      <dt className="whitespace-nowrap text-scope-ink-3">HTTP V3 实时连接</dt>
                      <dd className="whitespace-nowrap font-medium text-scope-sky">
                        {httpV3Overview.tcp} TCP · 在途 {httpV3Overview.inFlight} · 回调{' '}
                        {httpV3Overview.cbActive}/{httpV3Overview.cbActive + httpV3Overview.cbFree}
                      </dd>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2 py-2.5">
                    <dt className="whitespace-nowrap text-scope-ink-3">累计接收 / 异常</dt>
                    <dd className="whitespace-nowrap font-medium">
                      <span className="text-scope-ok">
                        {(scope === 'all' ? data.totalReceived : activeCarrier?.totalReceived ?? 0).toLocaleString()}
                      </span>
                      <span className="mx-1 text-scope-ink-3">/</span>
                      <span className="text-scope-danger">
                        {(scope === 'all' ? data.totalFailed : activeCarrier?.totalFailed ?? 0).toLocaleString()}
                      </span>
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2 py-2.5">
                    <dt className="whitespace-nowrap text-scope-ink-3">回执 RESP (均/P95)</dt>
                    <dd className="whitespace-nowrap font-medium text-scope-sky">
                      {scope === 'all'
                        ? `${data.reportRespAvgMs ?? 0} / ${data.reportRespP95Ms ?? 0}ms`
                        : `${activeCarrier?.reportRespAvgMs ?? 0} / ${activeCarrier?.reportRespP95Ms ?? 0}ms`}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2 py-2.5">
                    <dt className="whitespace-nowrap text-scope-ink-3">流控 / 超时丢弃</dt>
                    <dd className="whitespace-nowrap text-scope-ink-2">
                      {scope === 'all'
                        ? `${data.totalThrottled} / ${data.totalDropped}`
                        : `${activeCarrier?.totalThrottled ?? 0} / ${activeCarrier?.totalDropped ?? 0}`}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2 py-2.5">
                    <dt className="whitespace-nowrap text-scope-ink-3">规则 / 账号</dt>
                    <dd className="whitespace-nowrap text-scope-ink-2">
                      {data.rulesCount} 规则 ({data.totalRuleHits} 命中) · {data.accountsCount} 账号
                    </dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>

          {/* All-Carrier Overview: Balanced Carrier Matrix Cards */}
          {scope === 'all' && (
            <div
              className={`grid grid-cols-1 gap-4 sm:grid-cols-2 ${
                data.carriers.length >= 4 ? 'xl:grid-cols-4' : 'lg:grid-cols-3'
              }`}
            >
              {data.carriers.map((c) => {
                const ui = CARRIER_UI[c.carrier];
                const sparkKey =
                  c.carrier === 'cmcc'
                    ? 'cmccIn'
                    : c.carrier === 'cucc'
                      ? 'cuccIn'
                      : c.carrier === 'ctcc'
                        ? 'ctccIn'
                        : c.carrier === 'intl'
                          ? 'intlIn'
                          : 'httpIn';
                return (
                  <div
                    key={c.carrier}
                    className="flex flex-col justify-between rounded-[10px] border border-line bg-bench/70 p-4 space-y-3"
                    style={{ borderTopWidth: '3px', borderTopColor: ui.color }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold text-ink">{c.label}</div>
                        <div className="text-xs text-ink-3">{ui.protocolText}</div>
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-[5px] px-2 py-0.5 text-xs font-medium tabular-nums ${
                          c.runningInstances > 0
                            ? 'bg-ok/10 text-ok'
                            : 'bg-well text-ink-3'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            c.runningInstances > 0 ? 'bg-ok' : 'bg-ink-3'
                          }`}
                        />
                        在线 {c.runningInstances}/{c.totalInstances}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 divide-x divide-line/70 border-y border-line/70 py-2 text-center tabular-nums">
                      <div>
                        <div className="text-[11px] text-ink-3">入站 TPS</div>
                        <div className="mt-0.5 text-sm font-semibold text-brand">
                          {c.inboundSubmitTps}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-ink-3">峰值 Peak</div>
                        <div className="mt-0.5 text-sm font-semibold text-ink">{c.peakInboundTps}</div>
                      </div>
                      <div>
                        <div className="text-[11px] text-ink-3">回执 TPS</div>
                        <div className="mt-0.5 text-sm font-semibold text-ok">{c.outboundReportTps}</div>
                      </div>
                    </div>

                    {/* Mini Sparkline */}
                    <div className="h-[52px] rounded-[6px] bg-panel/80 px-1.5 py-1">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={sparkSeries}>
                          <Area
                            type="monotone"
                            dataKey={sparkKey}
                            stroke={ui.color}
                            fill={ui.color}
                            fillOpacity={0.14}
                            strokeWidth={1.6}
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>

                    <div className="space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2 tabular-nums">
                        <span className="shrink-0 text-ink-3">受理率 {c.acceptRatePct}%</span>
                        <span className="truncate text-ink-2">
                          收 {c.totalReceived} / 拒 {c.totalFailed} / 连接{' '}
                          {c.activeTcpConnections ?? c.activeSessions}
                        </span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-well">
                        <div
                          className="h-full transition-[width] duration-200 ease-out"
                          style={{
                            width: `${Math.min(100, Math.max(0, c.acceptRatePct))}%`,
                            backgroundColor: ui.color,
                          }}
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-2.5 text-xs">
                      <span className="text-ink-3 tabular-nums">
                        {c.carrier === 'http'
                          ? `在途 ${c.inFlightRequests ?? 0} · 回调 ${c.callbackActiveSockets ?? 0} · 回执 ${c.totalReportsSent}`
                          : `流控 ${c.totalThrottled} · 回执 ${c.totalReportsSent}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setScope(c.carrier)}
                        className="inline-flex shrink-0 items-center gap-1 font-medium text-brand hover:underline"
                      >
                        <span>专属监控</span>
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Single-Carrier Instance Breakdown Table */}
          {scope !== 'all' && (
            <div className="overflow-hidden rounded-[8px] border border-line bg-bench">
              <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                  <Layers className="h-3.5 w-3.5 text-brand" />
                  <span>{activeCarrier?.label} 分端口实例监控明细</span>
                </div>
                <span className="font-mono text-[11px] text-ink-3">
                  共 {scopedInstances.length} 个挡板端口
                </span>
              </div>
              <div className="overflow-x-auto bg-panel">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-line bg-bench text-ink-2">
                    <tr>
                      <th className="py-2 pl-4 pr-2 font-medium">协议</th>
                      <th className="px-2 py-2 font-medium">实例名称</th>
                      <th className="px-2 py-2 font-medium">监听端点</th>
                      <th className="px-2 py-2 font-medium">运行模式</th>
                      <th className="px-2 py-2 font-medium">实时连接</th>
                      <th className="px-2 py-2 font-medium">入站 / 回执 TPS</th>
                      <th className="px-2 py-2 font-medium">累计收/拒/回执</th>
                      <th className="py-2 pl-2 pr-4 text-right font-medium">状态</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line font-mono tabular-nums">
                    {scopedInstances.map((inst) => (
                      <tr key={inst.id ?? inst.protocol} className="hover:bg-hover">
                        <td className="py-2.5 pl-4 pr-2">
                          <ProtocolBadge protocol={inst.protocol} />
                        </td>
                        <td className="px-2 py-2.5 font-sans font-medium text-ink">
                          {inst.name}
                        </td>
                        <td className="px-2 py-2.5 text-ink-2">
                          {inst.host}:{inst.port}
                        </td>
                        <td className="px-2 py-2.5 font-sans text-[11px] text-ink-2">
                          {inst.authMode === 'strict' ? '严格鉴权' : '宽松放行'} ·{' '}
                          {inst.performanceMode ? '高速模式' : '全抓包'}
                        </td>
                        <td className="px-2 py-2.5 font-semibold text-brand">
                          {inst.protocol.startsWith('http_') ? (
                            <div className="space-y-0.5">
                              <div>{inst.activeTcpConnections ?? inst.activeSessions} TCP</div>
                              <div className="font-sans text-[10.5px] font-normal text-ink-3">
                                在途 {inst.inFlightRequests ?? 0}
                                {inst.protocol === 'http_v3' &&
                                  ` · 回调 ${inst.callbackActiveSockets ?? 0}/${
                                    (inst.callbackActiveSockets ?? 0) + (inst.callbackFreeSockets ?? 0)
                                  }`}
                              </div>
                            </div>
                          ) : (
                            <span>{inst.activeSessions}</span>
                          )}
                        </td>
                        <td className="px-2 py-2.5">
                          <span className="text-brand">{inst.inboundSubmitTps ?? 0}</span>
                          <span className="mx-1 text-ink-3">/</span>
                          <span className="text-ok">{inst.outboundReportTps ?? 0}</span>
                        </td>
                        <td className="px-2 py-2.5 text-ink-2">
                          {inst.totalReceived} /{' '}
                          <span className="text-danger">{inst.totalFailed}</span> /{' '}
                          {inst.totalReportsSent}
                        </td>
                        <td className="py-2.5 pl-2 pr-4 text-right font-sans">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              inst.running
                                ? 'bg-ok/12 text-ok'
                                : 'bg-well text-ink-3'
                            }`}
                          >
                            {inst.running ? '运行中' : '已停止'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Per-SP Account Telemetry Drill-down */}
          {data.byAccount && data.byAccount.length > 0 && (
            <div className="overflow-hidden rounded-[8px] border border-line bg-bench">
              <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                  <UserCheck className="h-3.5 w-3.5 text-brand" />
                  <span>按 SP 账号实时流量、流控与日配额监控</span>
                </div>
                <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                  {data.byAccount.length} 个活跃账号
                </span>
              </div>
              <div className="overflow-x-auto bg-panel">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-line bg-bench text-ink-2">
                    <tr>
                      <th className="py-2 pl-4 pr-2 font-medium">SP 账号</th>
                      <th className="px-2 py-2 font-medium">在线会话</th>
                      <th className="px-2 py-2 font-medium">入站 TPS / 限速</th>
                      <th className="px-2 py-2 font-medium">今日用量 / 日配额</th>
                      <th className="px-2 py-2 font-medium">受理率 / 流控</th>
                      <th className="px-2 py-2 font-medium">接入端口</th>
                      <th className="py-2 pl-2 pr-4 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line font-mono tabular-nums">
                    {data.byAccount.map((acc) => (
                      <tr key={acc.account} className="hover:bg-hover">
                        <td className="py-2 pl-4 pr-2 font-semibold text-ink">{acc.account}</td>
                        <td className="px-2 py-2 text-brand">{acc.activeSessions}</td>
                        <td className="px-2 py-2">
                          <span className="text-brand">{acc.inboundTps}</span>
                          <span className="text-ink-3">
                            {' '}
                            / {acc.maxTps > 0 ? `${acc.maxTps}/s` : '不限'}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-ink-2">
                          {acc.dailyUsed} / {acc.dailyQuota > 0 ? acc.dailyQuota : '不限'}
                        </td>
                        <td className="px-2 py-2">
                          <span className={acc.acceptRatePct < 95 ? 'text-danger' : 'text-ok'}>
                            {acc.acceptRatePct}%
                          </span>
                          <span className="ml-2 text-ink-3">流控 {acc.throttled}</span>
                        </td>
                        <td className="px-2 py-2 font-sans text-[11px] text-ink-3">
                          {acc.instances.join(', ')}
                        </td>
                        <td className="py-2 pl-2 pr-4 text-right font-sans">
                          {acc.activeSessions > 0 && (
                            <button
                              type="button"
                              disabled={actionBusy === `acc:${acc.account}`}
                              onClick={() => confirm({
                                title: '断开账号全部连接',
                                detail: `将断开账号「${acc.account}」的所有活动连接。`,
                                accept: '确认断开',
                                run: () => handleAccountKick(acc.account, 'graceful'),
                              })}
                              className="rounded border border-danger/35 bg-danger/10 px-2 py-0.5 text-[11px] font-medium text-danger hover:bg-danger/20 disabled:opacity-50"
                            >
                              踢断全部
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {actionFeedback && (
            <div className="flex items-center justify-between rounded-[6px] border border-brand/30 bg-brand/5 px-3 py-1.5 text-xs text-ink">
              <span>{actionFeedback}</span>
              <button
                type="button"
                onClick={() => setActionFeedback(null)}
                className="text-ink-3 hover:text-ink"
              >
                关闭
              </button>
            </div>
          )}

          {/* Diagnostics Bottom Row: Error Code Distribution + Active External Client Sessions */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="overflow-hidden rounded-[8px] border border-line bg-bench">
              <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                  <AlertTriangle className="h-3.5 w-3.5 text-warn" />
                  <span>
                    {scope === 'all'
                      ? '全局挡板错误码与拒绝分布'
                      : `${activeCarrier?.label ?? ''} 错误码分布`}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                  {Object.keys(scopedErrorCounts).length} 类
                </span>
              </div>
              <div className="bg-panel">
                <ErrorCodeList
                  counts={scopedErrorCounts}
                  emptyText="当前周期未触发拒收、流控或鉴权失败错误码"
                />
              </div>
            </div>

            <div className="overflow-hidden rounded-[8px] border border-line bg-bench">
              <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                  <Users className="h-3.5 w-3.5 text-brand" />
                  <span>
                    {scope === 'all'
                      ? '活跃外部客户端 TCP 会话'
                      : `${activeCarrier?.label ?? ''} 接入客户端会话`}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                  {(() => {
                    const hasHttpRows = activeSessionsList.some(
                      (s) => s.protocol.startsWith('http_')
                    );
                    const totalTcp = activeSessionsList.reduce(
                      (acc, s) => acc + (s.tcpConnections ?? (s.protocol.startsWith('http_') ? 0 : 1)),
                      0
                    );
                    return hasHttpRows
                      ? `${activeSessionsList.length} 会话 / ${totalTcp} TCP`
                      : `${activeSessionsList.length} 条连接`;
                  })()}
                </span>
              </div>
              <div className="max-h-52 overflow-y-auto bg-panel">
                {activeSessionsList.length === 0 ? (
                  <div className="flex h-36 items-center justify-center text-xs text-ink-3">
                    暂无外部压测端保持连接，外部接入后将在此实时显示 IP、账号与收发计数
                  </div>
                ) : (
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-line bg-bench text-ink-2">
                      <tr>
                        <th className="py-2 pl-3 pr-2 font-medium">协议/端口</th>
                        <th className="px-2 py-2 font-medium">客户端地址</th>
                        <th className="px-2 py-2 font-medium">SP 账号</th>
                        <th className="px-2 py-2 text-right font-medium">收 / 拒</th>
                        <th className="py-2 pl-2 pr-3 text-right font-medium">会话混沌操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line font-mono tabular-nums">
                      {activeSessionsList.map((s) => (
                        <tr key={s.sessionId} className="hover:bg-hover">
                          <td className="py-2 pl-3 pr-2">
                            <span className="text-ink">
                              {s.protocol.toUpperCase()}:{s.port}
                            </span>
                          </td>
                          <td className="px-2 py-2 text-ink-2">
                            {s.remoteIp}:{s.remotePort}
                          </td>
                          <td className="px-2 py-2 text-ink">
                            <span>{s.account || '(未鉴权)'}</span>
                            {(s.protocol.startsWith('http_')) && (
                              <span className="ml-1.5 rounded bg-brand/12 px-1 py-0.5 text-[10px] font-medium text-brand">
                                {s.tcpConnections ?? 0} TCP
                              </span>
                            )}
                            {s.blackhole && (
                              <span className="ml-1.5 rounded bg-warn/15 px-1 py-0.5 font-sans text-[10px] font-medium text-warn">
                                黑洞中
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-2 text-right">
                            <span className="text-ok">{s.receivedCount}</span>
                            <span className="mx-1 text-ink-3">/</span>
                            <span className="text-danger">{s.failedCount}</span>
                          </td>
                          <td className="py-2 pl-2 pr-3 text-right font-sans">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                title={s.blackhole ? '恢复正常回包' : '开启黑洞静音（不回任何 ACK/回执）'}
                                disabled={actionBusy === `${s.sessionId}:bh`}
                                onClick={() =>
                                  handleSessionBlackhole(s.instanceId, s.sessionId, !s.blackhole)
                                }
                                className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                                  s.blackhole
                                    ? 'border-warn bg-warn/20 text-warn'
                                    : 'border-line bg-bench text-ink-2 hover:border-warn hover:text-warn'
                                }`}
                              >
                                <VolumeX className="h-3 w-3" />
                                <span>{s.blackhole ? '解除黑洞' : '黑洞'}</span>
                              </button>
                              <button
                                type="button"
                                title="发送 TCP FIN 优雅断开"
                                disabled={actionBusy === `${s.sessionId}:graceful`}
                                onClick={() => confirm({
                                  title: '断开会话',
                                  detail: `将断开挡板「${s.instanceId}」的会话 ${s.sessionId}。`,
                                  accept: '确认断开',
                                  run: () => handleSessionKick(s.instanceId, s.sessionId, 'graceful'),
                                })}
                                className="rounded border border-line bg-bench px-1.5 py-0.5 text-[10px] font-medium text-ink-2 hover:border-danger hover:text-danger"
                              >
                                踢断
                              </button>
                              <button
                                type="button"
                                title="发送 TCP RST 模拟链路闪断"
                                disabled={actionBusy === `${s.sessionId}:rst`}
                                onClick={() => confirm({
                                  title: '模拟 TCP 闪断',
                                  detail: `将断开挡板「${s.instanceId}」的会话 ${s.sessionId}。`,
                                  accept: '确认断开',
                                  run: () => handleSessionKick(s.instanceId, s.sessionId, 'rst'),
                                })}
                                className="inline-flex items-center gap-0.5 rounded border border-danger/35 bg-danger/10 px-1.5 py-0.5 text-[10px] font-medium text-danger hover:bg-danger/20"
                              >
                                <ZapOff className="h-3 w-3" />
                                <span>RST</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
