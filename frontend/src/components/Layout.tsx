import { api } from '../api/client.ts';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { MockGatewayConfig } from '@sms-lab/shared';
import {
  Activity,
  Bell,
  PanelsTopLeft,
  FileCheck2,
  Pin,
  Check,
  ChevronDown,
  Contrast,
  FileBarChart2,
  Inbox,
  FlaskConical,
  Menu,
  Monitor,
  Moon,
  Network,
  Palette,
  PlayCircle,
  RadioTower,
  SearchCode,
  ShieldAlert,
  Sparkles,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { LabMark } from './LabMark';
import { PROTOCOL_META } from './StatusBadge.tsx';

export type NavTab =
  | 'studio'
  | 'dashboard'
  | 'loadtest'
  | 'lab'
  | 'mock'
  | 'channels'
  | 'packets'
  | 'reports'
  | 'receipts';

export type ThemePreference =
  | 'light'
  | 'dark'
  | 'black'
  | 'paper'
  | 'high-contrast'
  | 'cyber'
  | 'amber'
  | 'midnight'
  | 'system';

export type AccentPreference = 'default' | 'blue' | 'emerald' | 'amber' | 'violet' | 'rose';
export type EnvBannerPreference = 'none' | 'dev' | 'staging' | 'prod';

const THEME_OPTIONS: Array<{
  id: ThemePreference;
  label: string;
  shortLabel: string;
  desc: string;
  bg: string;
  panel: string;
  accent: string;
  border: string;
}> = [
  {
    id: 'light',
    label: '浅色工作台',
    shortLabel: '浅色',
    desc: '明亮办公白底',
    bg: '#f3f5f8',
    panel: '#ffffff',
    accent: '#2563eb',
    border: '#cbd5e1',
  },
  {
    id: 'paper',
    label: '暖纸柔光',
    shortLabel: '暖纸',
    desc: '日间护眼米白',
    bg: '#f3efe4',
    panel: '#fbf9f3',
    accent: '#1d4ed8',
    border: '#c2b69e',
  },
  {
    id: 'high-contrast',
    label: '高对比投影',
    shortLabel: '高对比',
    desc: '会议室投影增强',
    bg: '#eef1f5',
    panel: '#ffffff',
    accent: '#0047b3',
    border: '#0f172a',
  },
  {
    id: 'dark',
    label: '深邃暗蓝',
    shortLabel: '深色',
    desc: '低眩光灰蓝夜览',
    bg: '#0e131a',
    panel: '#151c26',
    accent: '#3b82f6',
    border: '#36465e',
  },
  {
    id: 'black',
    label: '曜石纯黑',
    shortLabel: '纯黑',
    desc: 'OLED 纯黑高对比',
    bg: '#000000',
    panel: '#0a0a0c',
    accent: '#38bdf8',
    border: '#32323a',
  },
  {
    id: 'cyber',
    label: 'NOC 终端青绿',
    shortLabel: 'NOC绿',
    desc: '机房运维监控大屏',
    bg: '#030907',
    panel: '#07120e',
    accent: '#10b981',
    border: '#1f4d3d',
  },
  {
    id: 'amber',
    label: '琥珀示波器',
    shortLabel: '琥珀',
    desc: '低蓝光夜间值守',
    bg: '#0b0907',
    panel: '#14110d',
    accent: '#f59e0b',
    border: '#473927',
  },
  {
    id: 'midnight',
    label: '深空极光紫',
    shortLabel: '极光紫',
    desc: '现代 IDE 紫蓝夜色',
    bg: '#0c0a17',
    panel: '#141126',
    accent: '#7c3aed',
    border: '#3e3570',
  },
  {
    id: 'system',
    label: '跟随系统',
    shortLabel: '系统',
    desc: '自动同步 OS 外观',
    bg: 'linear-gradient(135deg, #f3f5f8 50%, #0e131a 50%)',
    panel: '#64748b',
    accent: '#10b981',
    border: '#64748b',
  },
];

const ACCENT_OPTIONS: Array<{ id: AccentPreference; label: string; color: string }> = [
  { id: 'default', label: '随主题', color: 'conic-gradient(#2563eb, #10b981, #f59e0b, #7c3aed, #2563eb)' },
  { id: 'blue', label: '经典蓝', color: '#2563eb' },
  { id: 'emerald', label: '通信绿', color: '#059669' },
  { id: 'amber', label: '琥珀橙', color: '#d97706' },
  { id: 'violet', label: '极客紫', color: '#7c3aed' },
  { id: 'rose', label: '警示红', color: '#e11d48' },
];

const ENV_META: Record<
  EnvBannerPreference,
  { label: string; defaultTag: string; barColor: string; badgeCls: string }
> = {
  none: { label: '关闭', defaultTag: '', barColor: 'transparent', badgeCls: '' },
  dev: {
    label: '测试',
    defaultTag: '测试环境',
    barColor: '#2563eb',
    badgeCls: 'border-brand/40 bg-brand/12 text-brand',
  },
  staging: {
    label: '联调',
    defaultTag: '联调环境',
    barColor: '#f59e0b',
    badgeCls: 'border-warn/45 bg-warn/12 text-warn',
  },
  prod: {
    label: '生产',
    defaultTag: '生产联调',
    barColor: '#e11d48',
    badgeCls: 'border-danger/50 bg-danger/15 text-danger',
  },
};

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Activity }> = [
  { id: 'dashboard', label: '监控大盘', icon: Activity },
  { id: 'loadtest', label: '压测编排', icon: PlayCircle },
  { id: 'lab', label: '场景实验室', icon: FlaskConical },
  { id: 'mock', label: '运营商挡板', icon: RadioTower },
  { id: 'channels', label: '通道管理', icon: Network },
  { id: 'packets', label: '抓包审计', icon: SearchCode },
  { id: 'reports', label: '历史报告', icon: FileBarChart2 },
  { id: 'receipts', label: '回执中心', icon: Inbox },
];

export function Layout({
  activeTab,
  onTabChange,
  themePref,
  onCycleTheme,
  onSelectTheme,
  accentPref = 'default',
  onSelectAccent,
  envBanner = { mode: 'none', label: '' },
  onChangeEnvBanner,
  wsConnected,
  mocks,
  isLoadRunning,
  children,
}: {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  themePref: ThemePreference;
  onCycleTheme: () => void;
  onSelectTheme?: (pref: ThemePreference) => void;
  accentPref?: AccentPreference;
  onSelectAccent?: (accent: AccentPreference) => void;
  envBanner?: { mode: EnvBannerPreference; label: string };
  onChangeEnvBanner?: (next: { mode: EnvBannerPreference; label: string }) => void;
  wsConnected: boolean;
  mocks: MockGatewayConfig[];
  isLoadRunning: boolean;
  children: ReactNode;
}) {
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const activeNavMeta =
    activeTab === 'studio'
      ? { label: '测试交付' }
      : (NAV_ITEMS.find((n) => n.id === activeTab) ?? NAV_ITEMS[0]);

  useEffect(() => {
    if (!themeMenuOpen && !mobileNavOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (mobileNavOpen && e.target instanceof Element && !e.target.closest('header'))
        setMobileNavOpen(false);
      if (themeMenuOpen && themeMenuRef.current && !themeMenuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setThemeMenuOpen(false);
        setMobileNavOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [themeMenuOpen, mobileNavOpen]);

  const activeThemeMeta = THEME_OPTIONS.find((t) => t.id === themePref) ?? THEME_OPTIONS[0];
  const activeEnvMeta = ENV_META[envBanner.mode] ?? ENV_META.none;
  const activeEnvText = envBanner.label.trim() || activeEnvMeta.defaultTag;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]'))
        return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const idx = Number.parseInt(e.key, 10) - 1;
      if (idx >= 0 && idx < NAV_ITEMS.length) {
        e.preventDefault();
        setMobileNavOpen(false);
        onTabChange(NAV_ITEMS[idx].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onTabChange]);

  const [drawer, toggle] = useState(false);
  useEffect(() => {
    if (!drawer) return;
    const dismiss = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        !event.target.closest('#quick-menu,[aria-controls="quick-menu"]')
      )
        toggle(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [drawer]);

  const delivery = (
    <a
      className="delivery-nav"
      href="#studio"
      aria-current={activeTab === 'studio' ? 'page' : undefined}
      onClick={() => setMobileNavOpen(false)}
    >
      <FileCheck2 size={17} />
      测试交付
    </a>
  );
  const [notices, record] = useState<{ id: number; kind: string; category: string; time: number }[]>([]);
  const [audit, historyRows] = useState<{ id: number; action: string; createdAt: string }[]>();
  const [pinned, pin] = useState<string[]>(() => {
    try {
      const items = JSON.parse(localStorage.getItem('ui.pinned') || '[]');
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  });
  const shortcuts = pinned.filter((t) => NAV_ITEMS.some((n) => n.id === t) || t === 'studio').slice(0, 4);
  const [recent, visited] = useState<NavTab[]>([]);
  useEffect(() => {
    visited((old) => [activeTab, ...old.filter((t) => t !== activeTab)].slice(0, 4));
    toggle(false);
  }, [activeTab]);
  useEffect(() => {
    const receive = (e: Event) => record((rows) => [(e as CustomEvent).detail, ...rows].slice(0, 50));
    window.addEventListener('smslab:notice', receive);
    return () => window.removeEventListener('smslab:notice', receive);
  }, []);
  const panel = useRef<HTMLDialogElement>(null);
  const [auditError, failed] = useState(false);
  const showLog = async () => {
    panel.current?.showModal();
    failed(false);
    historyRows(undefined);
    try {
      historyRows(
        (await api.listAuditLogs(30)).map(({ id, action, createdAt }) => ({ id, action, createdAt })),
      );
    } catch {
      failed(true);
    }
  };
  const link = (tab: string) => (
    <a key={tab} className="work-action" href={'#' + tab} onClick={() => toggle(false)}>
      {tab === 'studio' ? '测试交付' : NAV_ITEMS.find((n) => n.id === tab)?.label}
    </a>
  );
  return (
    <div
      className="flex min-h-screen flex-col bg-bench text-ink transition-colors duration-150"
      onKeyDown={(e) => {
        if (e.key === 'Escape') toggle(false);
      }}
    >
      <header className="lab-header sticky top-0 z-30">
        {envBanner.mode !== 'none' && (
          <div
            aria-label={`环境警示条: ${activeEnvText}`}
            className="h-[3px] w-full"
            style={{ backgroundColor: activeEnvMeta.barColor }}
          />
        )}
        <div className="lab-header-row">
          <div className="lab-navigation">
            <button
              className="lab-wordmark"
              aria-label="SMS-Lab 首页"
              onClick={() => onTabChange('dashboard')}
            >
              <LabMark />
              <span>SMS-Lab</span>
            </button>
            {/* Mobile Compact Page Switcher Trigger (< 1024px) */}
            <button
              type="button"
              onClick={() => {
                setThemeMenuOpen(false);
                setMobileNavOpen((v) => !v);
              }}
              aria-label="打开导航菜单"
              aria-expanded={mobileNavOpen}
              className="nav-compact lg:hidden"
            >
              {mobileNavOpen ? (
                <X className="h-3.5 w-3.5 text-brand" />
              ) : (
                <Menu className="h-3.5 w-3.5 text-brand" />
              )}
              <span>{activeNavMeta.label}</span>
            </button>

            <nav aria-label="主导航" className="workspace-nav hidden lg:flex">
              {NAV_ITEMS.map(({ id, label, icon: Icon }, idx) => (
                <button
                  key={id}
                  aria-current={activeTab === id ? 'page' : undefined}
                  onClick={() => onTabChange(id)}
                  title={label + ' (Alt+' + (idx + 1) + ')'}
                >
                  <Icon size={17} />
                  <span>{label}</span>
                  {id === 'dashboard' && isLoadRunning && <span className="live-dot" title="压测运行中" />}
                </button>
              ))}
              {delivery}
            </nav>
          </div>
          <div className="lab-controls">
            {envBanner.mode !== 'none' && (
              <span className={'env-sign env-' + envBanner.mode} title={activeEnvText}>
                {envBanner.mode === 'prod' && <ShieldAlert size={14} />}
                <span>{activeEnvText}</span>
              </span>
            )}
            <div className="lab-status">
              <button
                onClick={() => onTabChange('mock')}
                title={mocks
                  .map(
                    (m) =>
                      PROTOCOL_META[m.protocol].label +
                      ' · ' +
                      (m.running ? '运行中' : '已停止') +
                      ' · ' +
                      (m.activeTcpConnections ?? m.activeSessions ?? 0) +
                      ' 连接',
                  )
                  .join('\n')}
              >
                <RadioTower size={16} />
                挡板 {mocks.filter((m) => m.running).length}/{mocks.length}
              </button>
              {isLoadRunning && (
                <button className="running-link" onClick={() => onTabChange('dashboard')}>
                  压测运行中
                </button>
              )}
              <span title={wsConnected ? '实时连接正常' : '实时连接断开'}>
                <i className={wsConnected ? 'live-dot' : 'live-dot disconnected'} />
                <span>{wsConnected ? '在线' : '断开'}</span>
              </span>
            </div>
            <button
              className="lab-tool"
              title="快捷导航"
              aria-label="快捷导航"
              aria-controls="quick-menu"
              aria-expanded={drawer}
              onClick={() => {
                setMobileNavOpen(false);
                toggle(!drawer);
              }}
            >
              <PanelsTopLeft size={18} />
            </button>
            <button
              className="lab-tool"
              title="通知中心"
              aria-label={'通知中心 (' + notices.length + ')'}
              onClick={showLog}
            >
              <Bell size={18} />
              {notices.length > 0 && <sup>{notices.length}</sup>}
            </button>
            {/* Multi-Theme Switcher + Theme Studio Popover */}
            <div ref={themeMenuRef} className="relative">
              <div className="theme-toggle">
                <button
                  type="button"
                  onClick={onCycleTheme}
                  title={`当前：${activeThemeMeta.label}（点击循环切换主主题）`}
                  aria-label="切换界面主题"
                  className="inline-flex h-full items-center gap-1.5 px-2.5 text-ink-2 transition-colors hover:bg-panel hover:text-ink"
                >
                  {themePref === 'light' || themePref === 'paper' || themePref === 'high-contrast' ? (
                    <Sun className="h-3.5 w-3.5 text-warn" />
                  ) : themePref === 'dark' ? (
                    <Moon className="h-3.5 w-3.5 text-brand" />
                  ) : themePref === 'black' ? (
                    <Contrast className="h-3.5 w-3.5 text-ink" />
                  ) : themePref === 'cyber' || themePref === 'amber' ? (
                    <Terminal className="h-3.5 w-3.5 text-brand" />
                  ) : themePref === 'midnight' ? (
                    <Sparkles className="h-3.5 w-3.5 text-brand" />
                  ) : (
                    <Monitor className="h-3.5 w-3.5 text-ok" />
                  )}
                  <span className="hidden font-medium md:inline">{activeThemeMeta.shortLabel}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileNavOpen(false);
                    setThemeMenuOpen((v) => !v);
                  }}
                  aria-label="选择主题风格"
                  aria-expanded={themeMenuOpen}
                  title="打开主题风格、强调色与环境标识设置"
                  className="flex h-full w-6 items-center justify-center text-ink-3 transition-colors hover:bg-panel hover:text-ink"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
              </div>

              {themeMenuOpen && (
                <div
                  role="menu"
                  aria-label="主题风格列表"
                  className="theme-popover text-ink absolute right-0 z-50 mt-1.5 w-[352px] max-w-[calc(100vw-24px)] space-y-3 max-h-[calc(100dvh-100px)] overflow-y-auto overscroll-contain rounded-[10px] border border-line-strong bg-panel p-3 shadow-2xl"
                >
                  <div>
                    <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-ink-2">
                      <span className="inline-flex items-center gap-1.5">
                        <Palette className="h-3.5 w-3.5 text-brand" />
                        <span>界面主题风格 ({THEME_OPTIONS.length})</span>
                      </span>
                      <span className="font-normal text-ink-3">{activeThemeMeta.label}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      {THEME_OPTIONS.map((opt) => {
                        const selected = themePref === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => {
                              onSelectTheme?.(opt.id);
                              setThemeMenuOpen(false);
                            }}
                            className={`flex items-center gap-2 rounded-[6px] border px-2 py-1.5 text-left text-xs transition-colors ${
                              selected
                                ? 'border-brand bg-brand/10 text-ink'
                                : 'border-line bg-bench/70 text-ink-2 hover:border-line-strong hover:bg-hover hover:text-ink'
                            }`}
                          >
                            <span
                              className="relative flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] border"
                              style={{
                                background: opt.bg,
                                borderColor: opt.border,
                              }}
                            >
                              <span
                                className="h-2.5 w-2.5 rounded-full"
                                style={{ backgroundColor: opt.accent }}
                              />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium text-ink">{opt.label}</span>
                              <span className="block truncate text-[10px] text-ink-3">{opt.desc}</span>
                            </span>
                            {selected && <Check className="h-3 w-3 shrink-0 text-brand" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Decoupled Accent Color Picker */}
                  <div className="border-t border-line pt-2.5">
                    <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-ink-2">
                      <span>主强调色（可独立覆盖）</span>
                      <span className="font-normal text-ink-3">
                        {ACCENT_OPTIONS.find((a) => a.id === accentPref)?.label ?? '随主题'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-1.5">
                      {ACCENT_OPTIONS.map((acc) => {
                        const selected = accentPref === acc.id;
                        return (
                          <button
                            key={acc.id}
                            type="button"
                            onClick={() => onSelectAccent?.(acc.id)}
                            title={acc.label}
                            className={`flex flex-1 flex-col items-center gap-1 rounded-[5px] border py-1.5 text-[10px] transition-colors ${
                              selected
                                ? 'border-brand bg-brand/10 font-medium text-ink'
                                : 'border-line bg-bench/60 text-ink-3 hover:border-line-strong hover:text-ink'
                            }`}
                          >
                            <span
                              className="h-3.5 w-3.5 rounded-full border border-black/15"
                              style={{ background: acc.color }}
                            />
                            <span>{acc.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Environment Top Caution Strip */}
                  <div className="border-t border-line pt-2.5">
                    <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-ink-2">
                      <span>环境警示顶栏</span>
                      <span className="font-normal text-ink-3">防多窗口误操作</span>
                    </div>
                    <div className="grid grid-cols-4 gap-1.5 text-[11px]">
                      {(['none', 'dev', 'staging', 'prod'] as const).map((m) => {
                        const active = envBanner.mode === m;
                        return (
                          <button
                            key={m}
                            type="button"
                            onClick={() => onChangeEnvBanner?.({ mode: m, label: envBanner.label })}
                            className={`inline-flex h-7 items-center justify-center gap-1 rounded-[5px] border font-medium transition-colors ${
                              active
                                ? 'border-brand bg-brand/10 text-ink'
                                : 'border-line bg-bench/60 text-ink-2 hover:border-line-strong hover:text-ink'
                            }`}
                          >
                            {m !== 'none' && (
                              <span
                                className="h-2 w-2 rounded-full"
                                style={{ backgroundColor: ENV_META[m].barColor }}
                              />
                            )}
                            <span>{ENV_META[m].label}</span>
                          </button>
                        );
                      })}
                    </div>
                    {envBanner.mode !== 'none' && (
                      <input
                        aria-label="自定义环境标签"
                        value={envBanner.label}
                        onChange={(e) => onChangeEnvBanner?.({ mode: envBanner.mode, label: e.target.value })}
                        placeholder={`自定义标签（默认：${activeEnvMeta.defaultTag}）`}
                        className="mt-2 h-7 w-full rounded-[5px] border border-line-strong bg-bench px-2 text-[11px] text-ink"
                      />
                    )}
                  </div>

                  {/* Keyboard Shortcuts Hint */}
                  <div className="flex items-center justify-between border-t border-line pt-2 text-[11px] text-ink-3">
                    <span>快捷操作</span>
                    <span className="font-mono">Alt+1~8 切页 · Esc 关弹窗</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Mobile Expandable Navigation Panel */}
        {mobileNavOpen && (
          <div
            role="navigation"
            aria-label="折叠导航"
            className="mobile-lab-nav text-ink max-h-[calc(100dvh-72px)] overflow-y-auto overscroll-contain border-t border-line bg-panel px-4 py-3 shadow-lg lg:hidden"
          >
            <div className="grid grid-cols-2 gap-1.5">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    aria-current={active ? 'page' : undefined}
                    type="button"
                    onClick={() => {
                      onTabChange(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`flex items-center gap-2 rounded-[6px] border px-3 py-2 text-xs font-medium transition-colors ${
                      active
                        ? 'border-brand/40 bg-brand/10 text-brand'
                        : 'border-line bg-bench text-ink-2 hover:text-ink'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
              {delivery}
            </div>
          </div>
        )}
      </header>

      {shortcuts.length > 0 && (
        <div className="utility-bar">
          <Pin size={14} />
          <span>固定页面</span>
          {shortcuts.map(link)}
        </div>
      )}
      <div className="workspace-shell">
        {drawer && (
          <aside id="quick-menu" className="work-card space-y-3 text-xs">
            <strong>固定页面</strong>
            {[...NAV_ITEMS, { id: 'studio', label: '测试交付' }].map((n) => (
              <div key={n.id} className="flex gap-2 justify-between items-center">
                {link(n.id)}
                <button
                  className="work-action"
                  aria-label={'固定' + n.label}
                  aria-pressed={pinned.includes(n.id)}
                  onClick={() => {
                    const v = pinned.includes(n.id) ? pinned.filter((t) => t !== n.id) : [n.id, ...pinned];
                    pin(v);
                    try {
                      localStorage.setItem('ui.pinned', JSON.stringify(v));
                    } catch {
                      /* session only */
                    }
                  }}
                >
                  {pinned.includes(n.id) ? '★' : '☆'}
                </button>
              </div>
            ))}
            <strong>最近访问</strong>
            <div className="flex gap-1 flex-wrap">{recent.map(link)}</div>
            <a className="block text-brand" href="#dashboard/push" onClick={() => toggle(false)}>
              推送监控
            </a>
            <a className="block text-brand" href="#dashboard/performance" onClick={() => toggle(false)}>
              系统性能
            </a>
          </aside>
        )}
        <main
          id="workspace"
          data-page={activeTab}
          className="min-w-0 mx-auto w-full max-w-[1680px] flex-1 px-3 py-4 sm:px-5 lg:px-6 lg:py-5"
        >
          {children}
        </main>
      </div>
      <dialog className="notice-log work-card" ref={panel} aria-label="通知中心">
        <div className="flex justify-between items-center">
          <strong>通知中心</strong>
          <button className="work-action" onClick={() => panel.current?.close()}>
            关闭
          </button>
        </div>
        <h3 className="mt-4 mb-2">本次会话 · 最近 50 条</h3>
        {!notices.length && <p>暂无操作通知</p>}
        {notices.map((n) => (
          <p key={n.id} className={n.kind === 'error' ? 'text-danger' : ''}>
            {new Date(n.time).toLocaleTimeString()} · {n.category} ·{' '}
            {n.kind === 'error' ? '异常' : n.kind === 'success' ? '成功' : '提示'}
          </p>
        ))}
        <h3 className="mt-4 mb-2">近期操作审计</h3>
        {auditError ? (
          <button className="work-action" onClick={showLog}>
            读取失败，重试
          </button>
        ) : audit ? (
          audit.length ? (
            audit.map((a) => (
              <p key={a.id}>
                {new Date(a.createdAt).toLocaleString()} · {a.action}
              </p>
            ))
          ) : (
            '暂无记录'
          )
        ) : (
          '读取中…'
        )}
      </dialog>
    </div>
  );
}
