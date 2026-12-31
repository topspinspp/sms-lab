import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CapturedPacket,
  ChannelConfig,
  ChannelPoolStatus,
  LoadTestConfig,
  MetricsSnapshot,
  MoMessageItem,
  MockGatewayConfig,
  MockInboxItem,
  SmsTemplate,
  StubTelemetrySnapshot,
  TestRunRecord,
} from '@sms-lab/shared';
import { api, getStoredAuthToken, setStoredAuthToken } from './api/client.ts';
import {
  Layout,
  type AccentPreference,
  type EnvBannerPreference,
  type NavTab,
  type ThemePreference,
} from './components/Layout.tsx';
import { LabMark, SignalArt } from './components/LabMark';
import { ArrowRight, KeyRound, Activity, Cpu, RadioTower, Send, TriangleAlert } from 'lucide-react';
import { ConfirmProvider } from './components/ConfirmAction.tsx';
import { WorkspaceDrafts } from './components/WorkspaceDrafts.tsx';
import { ToastProvider, useToast } from './components/Toast.tsx';
import { useUnsavedWarning } from './components/EditDialog.tsx';
import { ChannelsPage, hasChannelChanges, type ChannelDraft } from './pages/ChannelsPage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import {
  LoadTestConfigPage,
  type LoadTestDraftState,
} from './pages/LoadTestConfigPage.tsx';
import { MockGatewayPage } from './pages/MockGatewayPage.tsx';
import { PacketInspectorPage } from './pages/PacketInspectorPage.tsx';
import { ReportsPage } from './pages/ReportsPage.tsx';
import { PerformancePage } from './pages/PerformancePage.tsx';
import { ScenarioLabPage } from './pages/ScenarioLabPage.tsx';

import {Studio} from './pages/Studio'
const VALID_TABS: NavTab[] = [
  'studio',
  'dashboard',
  'loadtest',
  'lab',
  'mock',
  'channels',
  'packets',
  'reports',
  'receipts',
];

function currentTab(route: string): NavTab {
  if (route.startsWith('#mock/')) return 'mock';
  const hash = route.slice(1).split(/[/?]/)[0] as NavTab;
  return VALID_TABS.includes(hash) ? hash : 'dashboard';
}

const VALID_THEMES: ThemePreference[] = [
  'light',
  'dark',
  'black',
  'paper',
  'high-contrast',
  'cyber',
  'amber',
  'midnight',
  'system',
];

const VALID_ACCENTS: AccentPreference[] = [
  'default',
  'blue',
  'emerald',
  'amber',
  'violet',
  'rose',
];

const VALID_ENVS: EnvBannerPreference[] = ['none', 'dev', 'staging', 'prod'];

function getInitialThemePref(): ThemePreference {
  try {
    const saved = localStorage.getItem('sms-lab-theme') as ThemePreference | null;
    if (saved && VALID_THEMES.includes(saved)) return saved;
  } catch {
    // ignore
  }
  return 'light';
}

function getInitialAccentPref(): AccentPreference {
  try {
    const saved = localStorage.getItem('sms-lab-accent') as AccentPreference | null;
    if (saved && VALID_ACCENTS.includes(saved)) return saved;
  } catch {
    // ignore
  }
  return 'default';
}

function getInitialEnvBanner(): { mode: EnvBannerPreference; label: string } {
  try {
    const mode = localStorage.getItem('sms-lab-env') as EnvBannerPreference | null;
    const label = localStorage.getItem('sms-lab-env-label') ?? '';
    return {
      mode: mode && VALID_ENVS.includes(mode) ? mode : 'none',
      label,
    };
  } catch {
    return { mode: 'none', label: '' };
  }
}

function resolveTheme(pref: ThemePreference): Exclude<ThemePreference, 'system'> {
  if (pref === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return pref;
}

export default function App() {
  return (
    <ToastProvider>
      <WorkspaceDrafts><Workspace /></WorkspaceDrafts>
    </ToastProvider>
  );
}

function Workspace() {
  const { pushToast } = useToast();
  const refreshFailed = useCallback((label: string) => {
    pushToast('error', label + '刷新失败，当前数据可能已过期，请刷新页面重试');
  }, [pushToast]);
  const [route, setRoute] = useState(() => window.location.hash);
  const activeTab = currentTab(route);
  const [themePref, setThemePref] = useState<ThemePreference>(getInitialThemePref);
  const [accentPref, setAccentPref] = useState<AccentPreference>(getInitialAccentPref);
  const [envBanner, setEnvBanner] = useState<{ mode: EnvBannerPreference; label: string }>(
    getInitialEnvBanner
  );
  const [wsConnected, setWsConnected] = useState(false);
  const [authState, setAuthState] = useState<'checking' | 'locked' | 'unlocked' | 'member'>('checking');
  const [authInput, setAuthInput] = useState('');
  const [authError, setAuthError] = useState('');
  const authLocked = authState === 'locked';

  const [channels, setChannels] = useState<ChannelConfig[]>([]);
  const [channelPoolStatuses, setChannelPoolStatuses] = useState<
    Record<string, ChannelPoolStatus>
  >({});
  const [templates, setTemplates] = useState<SmsTemplate[]>([]);
  const [mocks, setMocks] = useState<MockGatewayConfig[]>([]);
  const [stubTelemetry, setStubTelemetry] = useState<StubTelemetrySnapshot | null>(null);
  const [stubTelemetryError, setStubTelemetryError] = useState(false);
  const [inbox, setInbox] = useState<MockInboxItem[]>([]);
  const [moInbox, setMoInbox] = useState<MoMessageItem[]>([]);
  const [jump, setJump] = useState<{ channelId: string; messageId: string }>();
  useEffect(() => {
    if (!['packets', 'receipts'].includes(activeTab)) setJump(undefined);
  }, [activeTab]);
  const [packets, setPackets] = useState<CapturedPacket[]>([]);
  const [packetsPaused, setPacketsPaused] = useState(false);

  const [activeRun, setActiveRun] = useState<TestRunRecord | null>(null);
  const [activeRuns, setActiveRuns] = useState<TestRunRecord[]>([]);
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRun?.id ?? null;
  const [latestSnapshot, setLatestSnapshot] = useState<MetricsSnapshot | null>(null);
  const [historySeries, setHistorySeries] = useState<MetricsSnapshot[]>([]);
  const [latestHistoryRun, setLatestHistoryRun] = useState<TestRunRecord | null>(null);
  const [prefillConfig, setPrefillConfig] = useState<LoadTestConfig | null>(null);
  const [loadTestChannelIds, setLoadTestChannelIds] = useState<string[]>([]);
  // Preserve drafts across in-app navigation without storing credentials in browser storage.
  const [channelDraft, setChannelDraft] = useState<ChannelDraft | null>(null);
  useUnsavedWarning(activeTab !== 'channels' && (hasChannelChanges(channelDraft) || !!channelDraft?.saving));

  const loadTestDraftRef = useRef<LoadTestDraftState | null>(null);
  const [undoDraft, setUndoDraft] = useState<LoadTestDraftState | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const rememberDraft = () => setUndoDraft(loadTestDraftRef.current);
  const handleLoadTestDraftChange = useCallback((nextDraft: LoadTestDraftState) => {
    loadTestDraftRef.current = nextDraft;
  }, []);

  const pausedRef = useRef(packetsPaused);
  pausedRef.current = packetsPaused;

  const setActiveTab = useCallback((tab: NavTab) => {
    setRoute(`#${tab}`);
    if (window.location.hash !== `#${tab}`) {
      window.history.pushState(null, '', `#${tab}`);
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setRoute(window.location.hash);
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    const apply = () => {
      document.documentElement.setAttribute('data-theme', resolveTheme(themePref));
    };
    apply();
    try {
      localStorage.setItem('sms-lab-theme', themePref);
    } catch {
      // ignore
    }
    if (themePref === 'system') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      mql.addEventListener('change', apply);
      return () => mql.removeEventListener('change', apply);
    }
  }, [themePref]);

  useEffect(() => {
    if (accentPref === 'default') {
      document.documentElement.removeAttribute('data-accent');
    } else {
      document.documentElement.setAttribute('data-accent', accentPref);
    }
    try {
      localStorage.setItem('sms-lab-accent', accentPref);
    } catch {
      // ignore
    }
  }, [accentPref]);

  useEffect(() => {
    try {
      localStorage.setItem('sms-lab-env', envBanner.mode);
      localStorage.setItem('sms-lab-env-label', envBanner.label);
    } catch {
      // ignore
    }
  }, [envBanner]);

  const cycleTheme = useCallback(() => {
    setThemePref((prev) =>
      prev === 'light'
        ? 'dark'
        : prev === 'dark'
          ? 'black'
          : prev === 'black'
            ? 'system'
            : 'light'
    );
  }, []);

  const refreshStubTelemetry = useCallback(async () => {
    try {
      const telemetry = await api.getStubTelemetry();
      setStubTelemetry(telemetry);
      setMocks(telemetry.instances);
      setStubTelemetryError(false);
    } catch {
      setStubTelemetryError(true);
    }
  }, []);

  const refreshStatic = useCallback(async () => {
    const [chs, poolList, tpls, mks, ibx, moIbx, pkts, act, runs, telemetry] = await Promise.all([
      api.listChannels().catch(() => null),
      api.getChannelPoolStatus().catch(() => null),
      api.listTemplates().catch(() => null),
      api.listMocks().catch(() => null),
      api.listMockInbox().catch(() => null),
      api.listMoInbox().catch(() => null),
      api.listPackets({ limit: 150 }).catch(() => null),
      api.getActiveLoadTest().catch(() => null),
      api.listRuns().catch(() => null),
      api.getStubTelemetry().catch(() => null),
    ]);
    if ([chs, poolList, tpls, mks, ibx, moIbx, pkts, act, runs].includes(null)) refreshFailed('部分数据');
    if (chs) setChannels(chs);
    if (poolList) setChannelPoolStatuses(Object.fromEntries(poolList.map((st) => [st.channelId, st])));
    if (tpls) setTemplates(tpls);
    if (mks) setMocks(mks);
    if (telemetry) {
      setStubTelemetry(telemetry);
      setStubTelemetryError(false);
    } else {
      setStubTelemetryError(true);
    }
    if (ibx) setInbox(ibx);
    if (moIbx) setMoInbox(moIbx);
    if (pkts && !pausedRef.current) setPackets(pkts);
    if (runs) setLatestHistoryRun(runs[0] ?? null);
    if (!act) return;
    setActiveRun(act.run);
    setActiveRuns((act.runs ?? []).map((item) => item.run));

    if (act.snapshots && act.snapshots.length > 0) {
      const incomingRunId = act.snapshots[0].runId;
      setHistorySeries((prev) => {
        const merged = new Map<number, MetricsSnapshot>();
        for (const s of act.snapshots!) {
          merged.set(s.elapsedMs, s);
        }
        if (prev.length > 0 && prev[0].runId === incomingRunId) {
          for (const s of prev) {
            merged.set(s.elapsedMs, s);
          }
        }
        return Array.from(merged.values())
          .sort((a, b) => a.elapsedMs - b.elapsedMs)
          .slice(-3600);
      });
    }
    if (act.latestSnapshot) {
      setLatestSnapshot(act.latestSnapshot);
    } else if (runs?.[0]?.summary) {
      // Echo most recent completed run summary on initial load so Dashboard isn't blank
      setLatestSnapshot((prev) => prev ?? runs[0].summary ?? null);
    }
  }, [refreshFailed]);

  useEffect(() => {
    if (authState === 'unlocked' && (activeTab === 'mock' || activeTab === 'dashboard')) {
      void refreshStubTelemetry();
    }
  }, [activeTab, authState, refreshStubTelemetry]);

  const handleLoadLastReport = useCallback(async (): Promise<boolean> => {
    if (!latestHistoryRun) return false;
    const detail = await api.getRunDetail(latestHistoryRun.id).catch((err) => {
      if (err?.status === 404) {
        setLatestHistoryRun(current => current?.id === latestHistoryRun.id ? null : current);
        setHistorySeries([]);
        setLatestSnapshot(null);
        void refreshStatic();
      }
      throw err;
    });
    if (!detail.snapshots.length) return false;
    setHistorySeries(detail.snapshots);
    setLatestSnapshot(detail.run.summary ?? detail.snapshots[detail.snapshots.length - 1]);
    return true;
  }, [latestHistoryRun, refreshStatic]);

  useEffect(() => {
    let cancelled = false;
    const checkAuth = async () => {
      try {
        const st = await api.authStatus();
        if (!cancelled) {
          setAuthState(st.restricted?'member':st.authRequired && !st.authenticated ? 'locked' : 'unlocked');
        }
      } catch {
        if (!cancelled) {
          setAuthState('locked');
          setAuthError('无法核实访问权限，请检查服务连接后重试');
        }
      }
    };
    void checkAuth();
    const onAuthRequired = () => setAuthState('locked');
    window.addEventListener('sms-lab-auth-required', onAuthRequired);
    return () => {
      cancelled = true;
      window.removeEventListener('sms-lab-auth-required', onAuthRequired);
    };
  }, []);

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setStoredAuthToken(authInput);
    try {
      const st = await api.authStatus();
      if (st.authenticated) {
        setAuthInput('');
        setAuthState(st.restricted?'member':'unlocked');
      } else {
        setStoredAuthToken('');
        setAuthError('口令无效，请核对管理口令或项目成员口令');
      }
    } catch {
      setStoredAuthToken('');
      setAuthError('验证请求失败，请检查服务连通性');
    }
  };

  useEffect(() => {
    if (authState !== 'unlocked') return;
    void refreshStatic();
  }, [refreshStatic, authState]);

  // Fallback HTTP polling only when WebSocket is disconnected
  useEffect(() => {
    if (authState !== 'unlocked' || wsConnected) return;
    const poll = setInterval(() => {
      api.listMocks().then(setMocks).catch(() => {});
    }, 3000);
    return () => clearInterval(poll);
  }, [authState, wsConnected]);

  useEffect(() => {
    if (authState !== 'unlocked') return;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let disposed = false;
    let hasConnectedOnce = false;

    const connectWs = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const token = getStoredAuthToken();
      const url = `${proto}//${window.location.host}/ws`;
      const socket = token ? new WebSocket(url, 'sms-lab.auth.v1') : new WebSocket(url);
      ws = socket;
      socket.onopen = () => {
        if (token && !disposed) socket.send(token);
      };
      ws.onclose = (evt) => {
        setWsConnected(false);
        if (evt.code === 4401) {
          setStoredAuthToken('');
          setAuthState('locked');
          return;
        }
        if (!disposed) {
          reconnectTimer = window.setTimeout(connectWs, 2000);
        }
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'hello') {
            setWsConnected(true);
            if (hasConnectedOnce) void refreshStatic();
            hasConnectedOnce = true;
            return;
          }
          if (msg.type === 'metrics_tick') {
            const snap = msg.payload as MetricsSnapshot;
            if (activeRunIdRef.current && snap.runId !== activeRunIdRef.current) {
              return;
            }
            setLatestSnapshot(snap);
            setHistorySeries((prev) => {
              if (prev.length > 0 && prev[0].runId !== snap.runId) {
                return [snap];
              }
              const last = prev[prev.length - 1];
              if (last && last.elapsedMs === snap.elapsedMs) {
                return [...prev.slice(0, -1), snap];
              }
              if (last && last.elapsedMs > snap.elapsedMs) {
                return prev;
              }
              return [...prev.slice(-3599), snap];
            });
          } else if (msg.type === 'run_state') {
            const run = msg.payload as TestRunRecord;
            if (run.status === 'running' || run.status === 'draining') {
              setActiveRuns((prev) => {
                const exists = prev.some((r) => r.id === run.id);
                return exists ? prev.map((r) => (r.id === run.id ? run : r)) : [...prev, run];
              });
              setActiveRun((prevRun) => {
                if (!prevRun || prevRun.id === run.id) {
                  if (prevRun?.id !== run.id && run.status === 'running') {
                    setHistorySeries([]);
                  }
                  return run;
                }
                return prevRun;
              });
            } else {
              setActiveRuns((prev) => {
                const remaining = prev.filter((r) => r.id !== run.id);
                if (activeRunIdRef.current === run.id) {
                  setActiveRun(remaining[0] ?? null);
                }
                return remaining;
              });
              setLatestHistoryRun(run);
              if (activeRunIdRef.current === run.id && run.summary) {
                setLatestSnapshot(run.summary);
              }
            }
          } else if (msg.type === 'mock_inbox') {
            const item = msg.payload as MockInboxItem;
            setInbox((prev) => {
              const filtered = prev.filter((x) => x.id !== item.id);
              return [item, ...filtered].slice(0, 200);
            });
          } else if (msg.type === 'mo_message') {
            const mo = msg.payload as MoMessageItem;
            setMoInbox((prev) => {
              const filtered = prev.filter((x) => x.id !== mo.id);
              return [mo, ...filtered].slice(0, 200);
            });
          } else if (msg.type === 'packet_batch' && !pausedRef.current) {
            const batch = msg.payload as CapturedPacket[];
            const reversed = [...batch].reverse();
            setPackets((prev) => [...reversed, ...prev].slice(0, 300));
          } else if (msg.type === 'stub_telemetry') {
            const incoming = msg.payload as StubTelemetrySnapshot;
            setStubTelemetryError(false);
            setMocks(incoming.instances);
            setStubTelemetry((prev) => {
              const prevHist = prev?.history ?? [];
              const wasReset =
                prev !== null &&
                (incoming.totalReceived < prev.totalReceived ||
                  (incoming.totalReceived === 0 &&
                    incoming.peakInboundTps === 0 &&
                    prev.peakInboundTps > 0));
              if (wasReset) {
                return { ...incoming, history: incoming.history };
              }
              // O(1) tail timestamp comparison (timestamps are strictly monotonic)
              const lastTs = prevHist.length > 0 ? prevHist[prevHist.length - 1].timestamp : '';
              const appended = lastTs
                ? incoming.history.filter((pt) => pt.timestamp > lastTs)
                : incoming.history;
              if (appended.length === 0) {
                return { ...incoming, history: prevHist };
              }
              const nextHist =
                prevHist.length + appended.length > 3600
                  ? [...prevHist.slice(prevHist.length + appended.length - 3600), ...appended]
                  : [...prevHist, ...appended];
              return {
                ...incoming,
                history: nextHist,
              };
            });
          } else if (msg.type === 'channel_pool_status') {
            const list = msg.payload as ChannelPoolStatus[];
            setChannelPoolStatuses(
              Object.fromEntries(list.map((st) => [st.channelId, st]))
            );
          }
        } catch {
          // ignore
        }
      };
    };

    connectWs();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [refreshStatic, authState]);

  if(authState==='member')return <main className="min-h-screen p-4 bg-bench text-ink"><Studio route={route} restricted/></main>
  const workspace = (
      <Layout
        activeTab={activeTab}
        onTabChange={setActiveTab}
        themePref={themePref}
        onCycleTheme={cycleTheme}
        onSelectTheme={setThemePref}
        accentPref={accentPref}
        onSelectAccent={setAccentPref}
        envBanner={envBanner}
        onChangeEnvBanner={setEnvBanner}
        wsConnected={wsConnected}
        mocks={mocks}
        isLoadRunning={activeRun !== null}
      >
        {activeTab==='studio'&&authState==='unlocked'&&<Studio route={route} onRefresh={()=>void refreshStatic()}/>}
        {activeTab === 'dashboard' && <nav aria-label="监控视图" className="workspace-switch monitor-tabs">
          {([
            ['', '运行概览', Activity], ['channels', '通道监控', RadioTower],
            ['failures', '失败分析', TriangleAlert], ['performance', '系统性能', Cpu], ['push', '推送监控', Send],
          ] as const).map(([id, name, Icon]) => (
            <button key={id} aria-pressed={(route.split('/')[1] || '') === id}
              onClick={() => { window.location.hash = 'dashboard' + (id ? '/' + id : ''); }}>
              <Icon size={16} />{name}
            </button>
          ))}
        </nav>}
      {activeTab==='dashboard' && ['#dashboard/performance','#dashboard/push'].includes(route) && <PerformancePage key={route} pushOnly={route.endsWith('/push')} started={activeRun?.startedAt}/>}
      {activeTab === 'dashboard' && !['#dashboard/performance','#dashboard/push'].includes(route) && (
        <DashboardPage view={route.split('/')[1]||'overview'}
            activeRun={activeRun}
            activeRuns={activeRuns}
            onSelectRun={(runId) => {
              const found = activeRuns.find((r) => r.id === runId);
              if (found) {
                setActiveRun(found);
                void api.getActiveLoadTest(runId).then((res) => {
                  if (activeRunIdRef.current !== runId) return;
                  if (res.snapshots) setHistorySeries(res.snapshots);
                  if (res.latestSnapshot) setLatestSnapshot(res.latestSnapshot);
                }).catch(() => refreshFailed('压测指标'));
              }
            }}
            latestSnapshot={latestSnapshot}
            historySeries={historySeries}
            channels={channels}
            channelPoolStatuses={channelPoolStatuses}
            mocks={mocks}
            stubTelemetry={stubTelemetry}
            latestHistoryRun={latestHistoryRun}
            onLoadLastReport={handleLoadLastReport}
            onNavigateLoadTest={() => setActiveTab('loadtest')}
            onNavigateMock={() => setActiveTab('mock')}
          />
        )}
        {activeTab === 'loadtest' && (
          <LoadTestConfigPage
            mocks={mocks}
            channels={channels}
            templates={templates}
            isRunning={activeRuns.length > 0 || activeRun !== null}
            occupiedChannelIds={Array.from(
              new Set(activeRuns.flatMap((r) => r.config.channelIds))
            )}
            key={editorVersion}
            draft={loadTestDraftRef.current}
            onBeforeReplace={rememberDraft}
            onRestore={undoDraft ? () => {
              loadTestDraftRef.current = undoDraft;
              setUndoDraft(null);
              setEditorVersion(v => v + 1);
            } : undefined}
            onDraftChange={handleLoadTestDraftChange}
            prefillConfig={prefillConfig}
            onConsumePrefill={() => setPrefillConfig(null)}
            onSelectedChannelsChange={setLoadTestChannelIds}
            onStarted={() => {
              void refreshStatic();
              setActiveTab('dashboard');
            }}
          />
        )}
        {activeTab === 'lab' && (
          <ScenarioLabPage lookup={(tab,channelId,messageId)=>{setActiveTab(tab);setJump({channelId,messageId})}}
            mocks={mocks}
            channels={channels}
            templates={templates}
            onTemplatesChange={() => api.listTemplates().then(setTemplates).catch(() => refreshFailed('模板列表'))}
          />
        )}
        {activeTab === 'mock' && (
          <MockGatewayPage
            section={route.split('/')[1]}
            mocks={mocks}
            stubTelemetry={stubTelemetry}
            telemetryUnavailable={stubTelemetryError && !stubTelemetry}
            inbox={inbox}
            moInbox={moInbox}
            onRefresh={() => {
              api.listMocks().then(setMocks).catch(() => refreshFailed('挡板列表'));
              void refreshStubTelemetry();
              api.listMockInbox().then(setInbox).catch(() => refreshFailed('下行收件箱'));
              api.listMoInbox().then(setMoInbox).catch(() => refreshFailed('上行记录'));
            }}
          />
        )}
        {activeTab === 'channels' && (
          <ChannelsPage packets={packets}
            mocks={mocks}
            draft={channelDraft}
            setDraft={setChannelDraft}
            channels={channels}
            poolStatuses={channelPoolStatuses}
            onRefresh={() => {
              api.listChannels().then(setChannels).catch(() => refreshFailed('通道列表'));
              api
                .getChannelPoolStatus()
                .then((list) =>
                  setChannelPoolStatuses(
                    Object.fromEntries(list.map((st) => [st.channelId, st]))
                  )
                )
                .catch(() => refreshFailed('通道连接状态'));
            }}
          />
        )}
        {activeTab === 'packets' && (
          <PacketInspectorPage initial={jump}
            packets={packets}
            channels={channels}
            loadTestChannelIds={loadTestChannelIds}
            activeRun={activeRun}
            latestHistoryRun={latestHistoryRun}
            paused={packetsPaused}
            onTogglePause={() => setPacketsPaused((p) => !p)}
            onClear={() => setPackets([])}
          />
        )}
        {(activeTab === 'reports' || activeTab === 'receipts') && (
          <ReportsPage channels={channels} initial={activeTab==='receipts'?jump:undefined} linkedRun={new URLSearchParams(route.split('?')[1]).get('run')||''}
            receipts={activeTab === 'receipts'}
            onNavigate={setActiveTab}
            hasDraft={!!loadTestDraftRef.current}
            onDeleted={(id, next) => {
              if (latestHistoryRun?.id !== id) return;
              setLatestHistoryRun(next);
              if (!activeRun && !activeRuns.length) {
                setHistorySeries([]);
                setLatestSnapshot(next?.summary ?? null);
              }
            }}
            onRerunConfig={(cfg) => {
              rememberDraft();
              setPrefillConfig(cfg);
              setActiveTab('loadtest');
            }}
          />
        )}
      </Layout>
  );

  return (
    <>
      <ConfirmProvider scope={authLocked ? 'locked' : activeTab}>
        <div hidden={authLocked} className={authLocked ? undefined : 'contents'}>
          {workspace}
        </div>
      </ConfirmProvider>

      {authLocked && (
        <div className="lab-entry">
          <div className="entry-card">
            <div className="entry-visual">
              <div className="lab-wordmark"><LabMark/><span>SMS-Lab</span></div>
              <div className="entry-intro">
                <h1>短信协议压测平台</h1>
                <p>流量编排 · 通道监控 · 测试交付</p>
              </div>
              <SignalArt/>
              <span className="entry-caption">SMS-LAB　 /　 ANT EDITION</span>
            </div>
          <form
            onSubmit={handleUnlockSubmit}
            className="entry-form"
          >
            <div>
              <KeyRound size={23} className="entry-key"/><h2>访问口令验证</h2>
              <p className="mt-1 text-xs text-ink-3">
                请输入管理口令或项目成员口令解锁工作台
              </p>
            </div>
            <div>
              <input
                type="password"
                aria-label="访问口令"
                autoComplete="current-password"
                autoFocus
                value={authInput}
                onChange={(e) => setAuthInput(e.target.value)}
                placeholder="输入访问口令..."
                className="h-9 w-full rounded-[6px] border border-line-strong bg-bench px-3 text-sm text-ink focus:border-brand focus:bg-panel focus:outline-none"
              />
              {authError && <p className="mt-1.5 text-xs text-danger">{authError}</p>}
            </div>
            <button
              type="submit"
              className="h-9 w-full rounded-[6px] bg-brand text-sm font-semibold text-white transition-colors hover:bg-brand-hover"
            >
              验证并进入 <ArrowRight size={17}/>
            </button>
          </form>
          </div>
        </div>
      )}
    </>
  );
}
