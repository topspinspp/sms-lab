import { useEffect, useMemo, useState } from 'react';
import type { CapturedPacket, ChannelConfig, TestRunRecord } from '@sms-lab/shared';
import {
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  Download,
  Filter,
  Pause,
  Play,
  Trash2,
} from 'lucide-react';
import { api, downloadAuthenticated } from '../api/client.ts';
import { PacketInspectorPanel } from '../components/PacketInspectorPanel.tsx';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

export function PacketInspectorPage({
  packets,
  channels,
  loadTestChannelIds = [],
  activeRun,
  latestHistoryRun,
  paused,
  onTogglePause,
  onClear,
}: {
  packets: CapturedPacket[];
  channels: ChannelConfig[];
  loadTestChannelIds?: string[];
  activeRun?: TestRunRecord | null;
  latestHistoryRun?: TestRunRecord | null;
  paused: boolean;
  onTogglePause: () => void;
  onClear: () => void;
}) {
  const { pushToast } = useToast();
  const [protoFilter, setProtoFilter] = useState('all');
  const [dirFilter, setDirFilter] = useState('all');
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [cmdSearch, setCmdSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedScope, setExpandedScope] = useState(false);
  const [channelFilterOpen, setChannelFilterOpen] = useState(false);
  const [armClear, setArmClear] = useState(false);

  useEffect(() => {
    if (!armClear) return;
    const t = window.setTimeout(() => setArmClear(false), 3500);
    return () => window.clearTimeout(t);
  }, [armClear]);

  const toggleChannelId = (id: string) => {
    setSelectedChannelIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  // Determine the best "load-test channels" preset source: active run -> loadtest page selection -> latest historical run
  const syncTarget =
    activeRun && activeRun.config.channelIds.length > 0
      ? { label: '当前压测通道', ids: activeRun.config.channelIds }
      : loadTestChannelIds.length > 0
        ? { label: '压测编排已选通道', ids: loadTestChannelIds }
        : latestHistoryRun && latestHistoryRun.config.channelIds.length > 0
          ? { label: '最近压测通道', ids: latestHistoryRun.config.channelIds }
          : null;

  const isSyncMatched =
    syncTarget !== null &&
    syncTarget.ids.length > 0 &&
    syncTarget.ids.length === selectedChannelIds.length &&
    syncTarget.ids.every((id) => selectedChannelIds.includes(id));

  const channelPacketCounts = new Map<string, number>();
  let mockSideCount = 0;
  for (const p of packets) {
    if (p.channelId) {
      channelPacketCounts.set(p.channelId, (channelPacketCounts.get(p.channelId) ?? 0) + 1);
    }
    if (p.source === 'mock') {
      mockSideCount++;
    }
  }

  const filtered = useMemo(() => {
    const q = cmdSearch.trim().toLowerCase();
    return packets.filter((p) => {
      if (protoFilter !== 'all' && p.protocol !== protoFilter) return false;
      if (dirFilter !== 'all' && p.direction !== dirFilter) return false;
      if (selectedChannelIds.length > 0) {
        const matchMock = selectedChannelIds.includes('__mock__') && p.source === 'mock';
        const matchChannel = p.channelId ? selectedChannelIds.includes(p.channelId) : false;
        if (!matchMock && !matchChannel) return false;
      }
      if (q) {
        const matched =
          p.commandName.toLowerCase().includes(q) ||
          p.summary.toLowerCase().includes(q) ||
          (p.channelName ?? '').toLowerCase().includes(q) ||
          String(p.sequenceId).includes(q) ||
          p.rawHex.toLowerCase().includes(q) ||
          JSON.stringify(p.fields).toLowerCase().includes(q);
        if (!matched) {
          return false;
        }
      }
      return true;
    });
  }, [packets, protoFilter, dirFilter, selectedChannelIds, cmdSearch]);

  const visiblePackets = useMemo(() => filtered.slice(0, 200), [filtered]);

  useEffect(() => {
    if (
      visiblePackets.length > 0 &&
      (!selectedId || !visiblePackets.some((p) => p.id === selectedId))
    ) {
      setSelectedId(visiblePackets[0].id);
    }
  }, [visiblePackets, selectedId]);

  // ArrowUp / ArrowDown keyboard navigation across frames
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (visiblePackets.length === 0) return;

      e.preventDefault();
      const idx = visiblePackets.findIndex((p) => p.id === selectedId);
      if (idx === -1) {
        setSelectedId(visiblePackets[0].id);
        return;
      }
      const nextIdx =
        e.key === 'ArrowDown'
          ? Math.min(visiblePackets.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      setSelectedId(visiblePackets[nextIdx].id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visiblePackets, selectedId]);

  const activePacket =
    visiblePackets.find((p) => p.id === selectedId) ?? visiblePackets[0] ?? null;

  return (
    <div className="space-y-4">
      {/* Structured 2-Row Filter & Stream Toolbar */}
      <div className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
        {/* Row 1: Protocol Switcher + Breathable Full-Text Search */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="flex h-8 shrink-0 flex-wrap items-center rounded-[6px] border border-line bg-well p-0.5 text-xs">
            {[
              { id: 'all', label: '全部' },
              { id: 'cmpp2', label: 'CMPP2' },
              { id: 'cmpp3', label: 'CMPP3' },
              { id: 'sgip12', label: 'SGIP1.2' },
              { id: 'smgp3', label: 'SMGP3' },
              { id: 'smpp34', label: 'SMPP3.4' },
              { id: 'http_gw', label: 'HTTP' },
              { id: 'http_v3', label: 'HTTP V3' },
            ].map((item) => (
              <button
                key={item.id}
                onClick={() => setProtoFilter(item.id)}
                className={`h-full rounded-[4px] px-2.5 font-medium transition-colors ${
                  protoFilter === item.id
                    ? 'bg-panel text-ink shadow-xs'
                    : 'text-ink-2 hover:text-ink'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <input
            value={cmdSearch}
            onChange={(e) => setCmdSearch(e.target.value)}
            placeholder="全链路追踪：手机号 / MsgID / Sequence / 命令 / Hex (↑/↓切帧)"
            className="h-8 min-w-[260px] flex-1 rounded-[6px] border border-line-strong bg-bench px-3 text-[13px] text-ink focus:border-brand focus:bg-panel focus:outline-none lg:max-w-lg"
          />
        </div>

        {/* Row 2: Direction & Channel Filters on Left + Frame Count, Export & Stream Controls on Right */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-bench/50 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={dirFilter}
              onChange={(e) => setDirFilter(e.target.value)}
              className="h-8 shrink-0 rounded-[6px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
            >
              <option value="all">全部方向</option>
              <option value="outbound">发送 (OUT)</option>
              <option value="inbound">接收 (IN)</option>
            </select>

            <button
              type="button"
              onClick={() => setChannelFilterOpen((v) => !v)}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[6px] border px-3 text-xs font-medium transition-colors ${
                selectedChannelIds.length > 0 || channelFilterOpen
                  ? 'border-brand/40 bg-brand/10 text-brand'
                  : 'border-line-strong bg-panel text-ink-2 hover:bg-hover hover:text-ink'
              }`}
            >
              <Filter className="h-3.5 w-3.5" />
              <span>
                {selectedChannelIds.length === 0
                  ? '通道筛选'
                  : `已选 ${selectedChannelIds.length} 通道`}
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ${
                  channelFilterOpen ? 'rotate-180' : ''
                }`}
              />
            </button>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-ink-2 tabular-nums">
              {filtered.length} 帧
            </span>
            <div className="inline-flex h-8 divide-x divide-line overflow-hidden rounded-[6px] border border-line-strong bg-panel">
              {(['json', 'txt'] as const).map((fmt) => {
                const exportUrl = api.getPacketsExportUrl(fmt, {
                  protocol: protoFilter !== 'all' ? protoFilter : undefined,
                  direction: dirFilter !== 'all' ? dirFilter : undefined,
                  channelIds: selectedChannelIds.length > 0 ? selectedChannelIds : undefined,
                  q: cmdSearch || undefined,
                });
                return (
                  <a
                    key={fmt}
                    href={exportUrl}
                    download
                    onClick={(e) => {
                      e.preventDefault();
                      downloadAuthenticated(exportUrl, `sms-lab-packets.${fmt}`).catch((err) =>
                        pushToast('error', err instanceof Error ? err.message : String(err))
                      );
                    }}
                    className="inline-flex items-center gap-1 px-2.5 text-xs font-medium uppercase text-ink transition-colors hover:bg-hover hover:text-brand"
                  >
                    <Download className="h-3 w-3" />
                    <span>{fmt}</span>
                  </a>
                );
              })}
            </div>
            <button
              onClick={onTogglePause}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-xs font-medium transition-colors ${
                paused
                  ? 'border-warn/40 bg-warn/10 text-warn'
                  : 'border-line-strong bg-panel text-ink hover:bg-hover'
              }`}
            >
              {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              <span>{paused ? '恢复抓取' : '暂停刷新'}</span>
            </button>
            <button
              onClick={async () => {
                if (!armClear) {
                  setArmClear(true);
                  return;
                }
                setArmClear(false);
                try {
                  await api.clearPackets();
                  setSelectedId(null);
                  onClear();
                  pushToast('info', '已清空抓包缓冲区');
                } catch (err) {
                  pushToast('error', err instanceof Error ? err.message : String(err));
                }
              }}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-xs font-medium transition-colors ${
                armClear
                  ? 'border-danger/50 bg-danger/10 text-danger'
                  : 'border-line-strong bg-panel text-ink-2 hover:bg-hover hover:text-ink'
              }`}
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{armClear ? '确认清空?' : '清空缓存'}</span>
            </button>
          </div>
        </div>

        {/* Collapsible Multi-select Channel Filter Row */}
        {channelFilterOpen && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-4 py-2.5 text-xs">
            <button
              type="button"
              onClick={() => setSelectedChannelIds([])}
              className={`h-7 rounded-[5px] border px-2.5 font-medium transition-colors ${
                selectedChannelIds.length === 0
                  ? 'border-brand bg-brand/10 text-brand'
                  : 'border-line bg-bench text-ink-2 hover:border-line-strong hover:text-ink'
              }`}
            >
              全部通道 ({packets.length})
            </button>

            {syncTarget && (
              <button
                type="button"
                onClick={() => {
                  setSelectedChannelIds([...syncTarget.ids]);
                  pushToast('info', `已同步筛选：${syncTarget.label} (${syncTarget.ids.length} 条)`);
                }}
                className={`h-7 rounded-[5px] border px-2.5 font-medium transition-colors ${
                  isSyncMatched
                    ? 'border-brand bg-brand text-white'
                    : 'border-brand/40 bg-brand/8 text-brand hover:bg-brand/15'
                }`}
              >
                仅看{syncTarget.label} ({syncTarget.ids.length})
              </button>
            )}

            {channels.map((ch) => {
              const active = selectedChannelIds.includes(ch.id);
              const cnt = channelPacketCounts.get(ch.id) ?? 0;
              const meta = PROTOCOL_META[ch.protocol];
              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => toggleChannelId(ch.id)}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-[5px] border px-2.5 transition-colors ${
                    active
                      ? 'border-brand bg-brand/10 font-medium text-brand'
                      : 'border-line bg-bench text-ink-2 hover:border-line-strong hover:text-ink'
                  }`}
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: meta.color }}
                  />
                  <span className="max-w-[160px] truncate">{ch.name}</span>
                  <span className="text-xs text-ink-3 tabular-nums">({cnt})</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => toggleChannelId('__mock__')}
              className={`inline-flex h-7 items-center gap-1.5 rounded-[5px] border px-2.5 transition-colors ${
                selectedChannelIds.includes('__mock__')
                  ? 'border-brand bg-brand/10 font-medium text-brand'
                  : 'border-line bg-bench text-ink-2 hover:border-line-strong hover:text-ink'
              }`}
            >
              <span>运营商挡板帧</span>
              <span className="text-xs text-ink-3 tabular-nums">
                ({mockSideCount})
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Balanced Height-Matched Wireshark-style Split Pane */}
      <div
        className={`grid grid-cols-1 items-stretch gap-4 ${
          expandedScope
            ? 'lg:grid-cols-1'
            : 'lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.95fr)]'
        }`}
      >
        {/* Left Packet Stream */}
        {!expandedScope && (
          <section className="flex h-[calc(100vh-256px)] min-h-[520px] max-h-[760px] flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
            <div className="flex-1 overflow-y-auto">
              <table className="w-full text-left text-[13px]">
                <thead className="sticky top-0 z-10 border-b border-line bg-bench text-xs text-ink-2">
                  <tr>
                    <th className="whitespace-nowrap py-2 pl-3 pr-2 font-medium">时间</th>
                    <th className="whitespace-nowrap px-2 py-2 font-medium">协议</th>
                    <th className="whitespace-nowrap px-2 py-2 font-medium">通道 / 来源</th>
                    <th className="whitespace-nowrap px-2 py-2 font-medium">流向</th>
                    <th className="whitespace-nowrap px-2 py-2 font-medium">命令</th>
                    <th className="whitespace-nowrap px-2 py-2 font-medium">长度</th>
                    <th className="py-2 pl-2 pr-3 font-medium">解析摘要</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visiblePackets.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-14 text-center text-xs text-ink-3">
                        暂无匹配报文，请调整上方通道 / 协议筛选或执行一次「发送并核验」
                      </td>
                    </tr>
                  ) : (
                    visiblePackets.map((pkt) => {
                      const selected = activePacket?.id === pkt.id;
                      const channelLabel =
                        pkt.channelName || (pkt.source === 'mock' ? '运营商挡板' : '-');
                      return (
                        <tr
                          key={pkt.id}
                          onClick={() => setSelectedId(pkt.id)}
                          className={`cursor-pointer transition-colors ${
                            selected ? 'bg-brand/12' : 'hover:bg-hover'
                          }`}
                        >
                          <td className="whitespace-nowrap py-2 pl-3 pr-2 font-mono text-[11px] text-ink-3 tabular-nums">
                            {new Date(pkt.timestamp).toLocaleTimeString('zh-CN')}
                          </td>
                          <td className="whitespace-nowrap px-2 py-2">
                            <ProtocolBadge protocol={pkt.protocol} />
                          </td>
                          <td
                            className="max-w-[130px] truncate px-2 py-2 text-xs text-ink-2"
                            title={channelLabel}
                          >
                            {channelLabel}
                          </td>
                          <td className="whitespace-nowrap px-2 py-2">
                            <span
                              className={`inline-flex items-center gap-0.5 font-mono text-[11px] ${
                                pkt.direction === 'outbound' ? 'text-brand' : 'text-ok'
                              }`}
                            >
                              {pkt.direction === 'outbound' ? (
                                <ArrowUpRight className="h-3 w-3" />
                              ) : (
                                <ArrowDownLeft className="h-3 w-3" />
                              )}
                              {pkt.direction === 'outbound' ? 'OUT' : 'IN'}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-2 py-2 font-mono text-xs font-medium text-ink">
                            {pkt.commandName}
                          </td>
                          <td className="whitespace-nowrap px-2 py-2 font-mono text-xs text-ink-2 tabular-nums">
                            {pkt.length}B
                          </td>
                          <td
                            className="max-w-[320px] truncate py-2 pl-2 pr-3 font-mono text-xs text-ink-2"
                            title={pkt.summary}
                          >
                            {pkt.summary}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Right Height-Matched Dark Scope Inspector */}
        <section className="h-[calc(100vh-256px)] min-h-[520px] max-h-[760px] overflow-hidden">
          <PacketInspectorPanel
            packet={activePacket}
            expanded={expandedScope}
            onToggleExpand={() => setExpandedScope((v) => !v)}
          />
        </section>
      </div>
    </div>
  );
}
