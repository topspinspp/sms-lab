import { useEffect, type ReactNode } from 'react';
import type { MockGatewayConfig } from '@sms-lab/shared';
import {
  Activity,
  FileBarChart2,
  FlaskConical,
  Monitor,
  Moon,
  Network,
  PlayCircle,
  RadioTower,
  SearchCode,
  Sun,
} from 'lucide-react';
import { PROTOCOL_META } from './StatusBadge.tsx';

export type NavTab =
  | 'dashboard'
  | 'loadtest'
  | 'lab'
  | 'mock'
  | 'channels'
  | 'packets'
  | 'reports';

export type ThemePreference = 'light' | 'dark' | 'system';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Activity }> = [
  { id: 'dashboard', label: '监控大盘', icon: Activity },
  { id: 'loadtest', label: '压测编排', icon: PlayCircle },
  { id: 'lab', label: '场景实验室', icon: FlaskConical },
  { id: 'mock', label: '运营商挡板', icon: RadioTower },
  { id: 'channels', label: '通道管理', icon: Network },
  { id: 'packets', label: '抓包审计', icon: SearchCode },
  { id: 'reports', label: '历史报告', icon: FileBarChart2 },
];

export function Layout({
  activeTab,
  onTabChange,
  themePref,
  onCycleTheme,
  wsConnected,
  mocks,
  isLoadRunning,
  children,
}: {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  themePref: ThemePreference;
  onCycleTheme: () => void;
  wsConnected: boolean;
  mocks: MockGatewayConfig[];
  isLoadRunning: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const idx = Number.parseInt(e.key, 10) - 1;
      if (idx >= 0 && idx < NAV_ITEMS.length) {
        e.preventDefault();
        onTabChange(NAV_ITEMS[idx].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onTabChange]);

  return (
    <div className="flex min-h-screen flex-col bg-bench text-ink transition-colors duration-150">
      {/* Top Precision Instrument Bar (56px) */}
      <header className="sticky top-0 z-30 border-b border-line bg-panel">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-4 px-5">
          {/* Brand + Single-row Tab Navigation */}
          <div className="flex min-w-0 items-center gap-5">
            <button
              onClick={() => onTabChange('dashboard')}
              className="flex shrink-0 items-center gap-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-[6px] bg-brand font-mono text-[11px] font-semibold text-white ring-1 ring-brand/30">
                SL
              </span>
              <span className="hidden text-sm font-semibold tracking-tight text-ink md:inline">
                SMS-Lab
              </span>
            </button>

            <span className="hidden h-5 w-px bg-line md:block" />

            <nav
              aria-label="主导航"
              className="no-scrollbar flex items-center gap-1 overflow-x-auto"
            >
              {NAV_ITEMS.map((item, idx) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => onTabChange(item.id)}
                    title={`${item.label} (Alt+${idx + 1})`}
                    className={`relative flex h-14 shrink-0 items-center gap-1.5 px-3 text-[13px] font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:bg-well ${
                      active ? 'text-ink' : 'text-ink-2 hover:text-ink'
                    }`}
                  >
                    <Icon
                      className={`h-3.5 w-3.5 ${
                        active ? 'text-brand' : 'text-ink-3'
                      }`}
                    />
                    <span>{item.label}</span>
                    {item.id === 'dashboard' && isLoadRunning && (
                      <span
                        className="h-1.5 w-1.5 animate-pulse rounded-full bg-ok"
                        title="压测运行中"
                      />
                    )}
                    {active && (
                      <span className="absolute right-2.5 bottom-0 left-2.5 h-[2px] bg-brand" />
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          {/* Right Status Telemetry Strip + Theme Switcher */}
          <div className="flex shrink-0 items-center gap-2">
            {isLoadRunning && (
              <button
                onClick={() => onTabChange('dashboard')}
                className="hidden items-center gap-1.5 rounded-[5px] border border-ok/35 bg-ok/10 px-2.5 py-1 text-xs font-medium text-ok md:inline-flex"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ok" />
                <span>压测进行中</span>
              </button>
            )}

            {/* Compact Carrier Stub Status Capsule */}
            <button
              onClick={() => onTabChange('mock')}
              title={mocks
                .map(
                  (m) =>
                    `${PROTOCOL_META[m.protocol].label} (${m.host}:${m.port}): ${m.running ? '运行中' : '已停止'}`
                )
                .join('\n')}
              className="hidden items-center gap-2 rounded-[5px] border border-line bg-bench px-2.5 py-1 text-xs text-ink-2 transition-colors hover:border-line-strong hover:bg-panel hover:text-ink sm:inline-flex"
            >
              <div className="flex items-center gap-1">
                {mocks.map((m) => {
                  const meta = PROTOCOL_META[m.protocol];
                  return (
                    <span
                      key={m.id ?? m.protocol}
                      className="h-2 w-2 rounded-full"
                      style={{
                        backgroundColor: m.running ? meta.color : 'var(--border-strong)',
                      }}
                    />
                  );
                })}
              </div>
              <span className="font-medium tabular-nums">
                运营商挡板 {mocks.filter((m) => m.running).length}/{mocks.length || 4}
              </span>
            </button>

            {/* WebSocket Connection Pill */}
            <div
              className={`flex items-center gap-1.5 rounded-[5px] border px-2.5 py-1 text-xs font-medium whitespace-nowrap ${
                wsConnected
                  ? 'border-line bg-bench text-ink'
                  : 'border-danger/35 bg-danger/10 text-danger'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  wsConnected ? 'bg-ok' : 'bg-danger'
                }`}
              />
              <span className="hidden sm:inline">
                {wsConnected ? '实时流在线' : '实时流断开'}
              </span>
            </div>

            {/* 3-State Theme Switcher (Light -> Dark -> System) */}
            <button
              onClick={onCycleTheme}
              title={
                themePref === 'light'
                  ? '当前：浅色模式（点击切换深色）'
                  : themePref === 'dark'
                    ? '当前：深色模式（点击跟随系统）'
                    : '当前：跟随系统（点击切换浅色）'
              }
              aria-label="切换界面主题"
              className="flex h-8 items-center gap-1.5 rounded-[5px] border border-line bg-bench px-2.5 text-xs font-medium text-ink-2 transition-colors hover:border-line-strong hover:bg-panel hover:text-ink"
            >
              {themePref === 'light' ? (
                <Sun className="h-3.5 w-3.5 text-warn" />
              ) : themePref === 'dark' ? (
                <Moon className="h-3.5 w-3.5 text-brand" />
              ) : (
                <Monitor className="h-3.5 w-3.5 text-ok" />
              )}
              <span className="hidden xl:inline">
                {themePref === 'light' ? '浅色' : themePref === 'dark' ? '深色' : '系统'}
              </span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1440px] flex-1 px-5 py-6">
        {children}
      </main>
    </div>
  );
}
