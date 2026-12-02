import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CapturedPacket,
  ChannelConfig,
  LoadTestConfig,
  MetricsSnapshot,
  MoMessageItem,
  MockGatewayConfig,
  MockInboxItem,
  SmsTemplate,
  StubTelemetrySnapshot,
  TestRunRecord,
} from '@sms-lab/shared';
import { api } from './api/client.ts';
import {
  Layout,
  type NavTab,
  type ThemePreference,
} from './components/Layout.tsx';
import { ToastProvider } from './components/Toast.tsx';
import { ChannelsPage } from './pages/ChannelsPage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import {
  LoadTestConfigPage,
  type LoadTestDraftState,
} from './pages/LoadTestConfigPage.tsx';
import { MockGatewayPage } from './pages/MockGatewayPage.tsx';
import { PacketInspectorPage } from './pages/PacketInspectorPage.tsx';
import { ReportsPage } from './pages/ReportsPage.tsx';
import { ScenarioLabPage } from './pages/ScenarioLabPage.tsx';

const VALID_TABS: NavTab[] = [
  'dashboard',
  'loadtest',
  'lab',
  'mock',
  'channels',
  'packets',
  'reports',
];

function getInitialTab(): NavTab {
  const hash = window.location.hash.replace('#', '') as NavTab;
  return VALID_TABS.includes(hash) ? hash : 'dashboard';
}

function getInitialThemePref(): ThemePreference {
  try {
    const saved = localStorage.getItem('sms-lab-theme');
    if (saved === 'dark' || saved === 'light' || saved === 'system') return saved;
  } catch {
    // ignore
  }
  return 'light';
}

function resolveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return pref;
}

export default function App() {
  const [activeTab, setActiveTabState] = useState<NavTab>(getInitialTab);
  const [themePref, setThemePref] = useState<ThemePreference>(getInitialThemePref);
  const [wsConnected, setWsConnected] = useState(false);

  const [channels, setChannels] = useState<ChannelConfig[]>([]);
  const [templates, setTemplates] = useState<SmsTemplate[]>([]);
  const [mocks, setMocks] = useState<MockGatewayConfig[]>([]);
  const [stubTelemetry, setStubTelemetry] = useState<StubTelemetrySnapshot | null>(null);
  const [stubTelemetryError, setStubTelemetryError] = useState(false);
  const [inbox, setInbox] = useState<MockInboxItem[]>([]);
  const [moInbox, setMoInbox] = useState<MoMessageItem[]>([]);
  const [packets, setPackets] = useState<CapturedPacket[]>([]);
  const [packetsPaused, setPacketsPaused] = useState(false);

  const [activeRun, setActiveRun] = useState<TestRunRecord | null>(null);
  const [latestSnapshot, setLatestSnapshot] = useState<MetricsSnapshot | null>(null);
  const [historySeries, setHistorySeries] = useState<MetricsSnapshot[]>([]);
  const [latestHistoryRun, setLatestHistoryRun] = useState<TestRunRecord | null>(null);
  const [prefillConfig, setPrefillConfig] = useState<LoadTestConfig | null>(null);
  const [loadTestChannelIds, setLoadTestChannelIds] = useState<string[]>([]);
  const loadTestDraftRef = useRef<LoadTestDraftState | null>(null);
  const handleLoadTestDraftChange = useCallback((nextDraft: LoadTestDraftState) => {
    loadTestDraftRef.current = nextDraft;
  }, []);

  const pausedRef = useRef(packetsPaused);
  pausedRef.current = packetsPaused;

  const setActiveTab = useCallback((tab: NavTab) => {
    setActiveTabState(tab);
    if (window.location.hash !== `#${tab}`) {
      window.history.pushState(null, '', `#${tab}`);
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setActiveTabState(getInitialTab());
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

  const cycleTheme = useCallback(() => {
    setThemePref((prev) =>
      prev === 'light' ? 'dark' : prev === 'dark' ? 'system' : 'light'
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
    const [chs, tpls, mks, ibx, moIbx, pkts, act, runs, telemetry] = await Promise.all([
      api.listChannels().catch(() => []),
      api.listTemplates().catch(() => []),
      api.listMocks().catch(() => []),
      api.listMockInbox().catch(() => []),
      api.listMoInbox().catch(() => []),
      api.listPackets({ limit: 150 }).catch(() => []),
      api.getActiveLoadTest().catch(() => ({ running: false, run: null, latestSnapshot: null })),
      api.listRuns().catch(() => []),
      api.getStubTelemetry().catch(() => null),
    ]);
    setChannels(chs);
    setTemplates(tpls);
    setMocks(mks);
    if (telemetry) {
      setStubTelemetry(telemetry);
      setStubTelemetryError(false);
    } else {
      setStubTelemetryError(true);
    }
    setInbox(ibx);
    setMoInbox(moIbx);
    if (!pausedRef.current) {
      setPackets(pkts);
    }
    setActiveRun(act.run);
    setLatestHistoryRun(runs[0] ?? null);

    if (act.latestSnapshot) {
      setLatestSnapshot(act.latestSnapshot);
    } else if (runs[0]?.summary) {
      // Echo most recent completed run summary on initial load so Dashboard isn't blank
      setLatestSnapshot((prev) => prev ?? runs[0].summary ?? null);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'mock') {
      void refreshStubTelemetry();
    }
  }, [activeTab, refreshStubTelemetry]);

  const handleLoadLastReport = useCallback(async (): Promise<boolean> => {
    if (!latestHistoryRun) return false;
    try {
      const detail = await api.getRunDetail(latestHistoryRun.id);
      if (detail.snapshots.length > 0) {
        setHistorySeries(detail.snapshots);
        setLatestSnapshot(detail.run.summary ?? detail.snapshots[detail.snapshots.length - 1]);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [latestHistoryRun]);

  useEffect(() => {
    refreshStatic();
    const poll = setInterval(() => {
      api.listMocks().then(setMocks).catch(() => {});
    }, 3000);
    return () => clearInterval(poll);
  }, [refreshStatic]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let disposed = false;
    let hasConnectedOnce = false;

    const connectWs = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onopen = () => {
        setWsConnected(true);
        if (hasConnectedOnce) {
          void refreshStatic();
        }
        hasConnectedOnce = true;
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!disposed) {
          reconnectTimer = window.setTimeout(connectWs, 2000);
        }
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'metrics_tick') {
            const snap = msg.payload as MetricsSnapshot;
            setLatestSnapshot(snap);
            setHistorySeries((prev) => {
              if (prev.length > 0 && prev[0].runId !== snap.runId) {
                return [snap];
              }
              return [...prev.slice(-119), snap];
            });
          } else if (msg.type === 'run_state') {
            const run = msg.payload as TestRunRecord;
            if (run.status === 'running' || run.status === 'draining') {
              setActiveRun(run);
            } else {
              setActiveRun(null);
              setLatestHistoryRun(run);
              if (run.summary) setLatestSnapshot(run.summary);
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
              const seen = new Set(prevHist.map((pt) => pt.timestamp));
              const appended = incoming.history.filter((pt) => !seen.has(pt.timestamp));
              return {
                ...incoming,
                history: [...prevHist, ...appended].slice(-120),
              };
            });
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
  }, [refreshStatic]);

  return (
    <ToastProvider>
      <Layout
        activeTab={activeTab}
        onTabChange={setActiveTab}
        themePref={themePref}
        onCycleTheme={cycleTheme}
        wsConnected={wsConnected}
        mocks={mocks}
        isLoadRunning={activeRun !== null}
      >
        {activeTab === 'dashboard' && (
          <DashboardPage
            activeRun={activeRun}
            latestSnapshot={latestSnapshot}
            historySeries={historySeries}
            channels={channels}
            latestHistoryRun={latestHistoryRun}
            onLoadLastReport={handleLoadLastReport}
            onNavigateLoadTest={() => setActiveTab('loadtest')}
          />
        )}
        {activeTab === 'loadtest' && (
          <LoadTestConfigPage
            channels={channels}
            templates={templates}
            isRunning={activeRun !== null}
            draft={loadTestDraftRef.current}
            onDraftChange={handleLoadTestDraftChange}
            prefillConfig={prefillConfig}
            onConsumePrefill={() => setPrefillConfig(null)}
            onSelectedChannelsChange={setLoadTestChannelIds}
            onStarted={() => {
              setHistorySeries([]);
              setActiveTab('dashboard');
            }}
          />
        )}
        {activeTab === 'lab' && (
          <ScenarioLabPage
            channels={channels}
            templates={templates}
            onTemplatesChange={() => api.listTemplates().then(setTemplates).catch(() => {})}
          />
        )}
        {activeTab === 'mock' && (
          <MockGatewayPage
            mocks={mocks}
            stubTelemetry={stubTelemetry}
            telemetryUnavailable={stubTelemetryError && !stubTelemetry}
            inbox={inbox}
            moInbox={moInbox}
            onRefresh={() => {
              api.listMocks().then(setMocks).catch(() => {});
              void refreshStubTelemetry();
              api.listMockInbox().then(setInbox).catch(() => {});
              api.listMoInbox().then(setMoInbox).catch(() => {});
            }}
          />
        )}
        {activeTab === 'channels' && (
          <ChannelsPage
            channels={channels}
            onRefresh={() => api.listChannels().then(setChannels).catch(() => {})}
          />
        )}
        {activeTab === 'packets' && (
          <PacketInspectorPage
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
        {activeTab === 'reports' && (
          <ReportsPage
            onRerunConfig={(cfg) => {
              setPrefillConfig(cfg);
              setActiveTab('loadtest');
            }}
          />
        )}
      </Layout>
    </ToastProvider>
  );
}
