import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import { hasCredentials, PacketInspectorPanel } from '../components/PacketInspectorPanel.tsx';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

function messageKeys(p:CapturedPacket){
 const ids=new Set<string>();
 const collect=(key:string,val:unknown)=>{
   if(!/(?:^|\.)(?:msg_?id|sms_?id|message_?id|ids)$/i.test(key))return;
   for(const part of String(val).split(/[,;\s"\[\]]+/))if(part&&!/^0+$/.test(part)&&/^[\w:.-]+$/.test(part))ids.add(part)
 };
 for(const f of p.fields){
   collect(f.name,f.value);
   for(const c of f.children||[])collect(c.name,c.value);
   if(typeof f.value==='string'&&f.value.startsWith('{')){
     try{Object.entries(JSON.parse(f.value)).forEach(([k,v])=>collect(k,v))}catch{/* partial payload */}
   }
 }
 return ids;
}
function candidates(p:CapturedPacket|null,rows:CapturedPacket[]){
 if(!p?.channelId)return [];
 const scope=rows.filter(q=>q.id!==p.id&&p.channelId===q.channelId&&p.protocol===q.protocol&&p.source===q.source);
 const pair=scope.filter(q=>p.sequenceId>0&&p.sequenceId===q.sequenceId&&p.direction!==q.direction&&
   Math.abs(Date.parse(p.timestamp)-Date.parse(q.timestamp))<60000&&
   p.commandName.replace(/_(REQ|RESP|ACK)$/i,'')===q.commandName.replace(/_(REQ|RESP|ACK)$/i,''));
 const ids=messageKeys(p);
 if(pair.length===1)for(const k of messageKeys(pair[0]))ids.add(k);
 return scope.filter(q=>pair.length===1&&q===pair[0]||ids.size&&[...messageKeys(q)].some(id=>ids.has(id))).slice(0,12);
}
export function PacketInspectorPage({initial,
  packets,
  channels,
  loadTestChannelIds = [],
  activeRun,
  latestHistoryRun,
  paused,
  onTogglePause,
  onClear,
}: {
  initial?:{channelId:string;messageId:string};packets: CapturedPacket[];
  channels: ChannelConfig[];
  loadTestChannelIds?: string[];
  activeRun?: TestRunRecord | null;
  latestHistoryRun?: TestRunRecord | null;
  paused: boolean;
  onTogglePause: () => void;
  onClear: () => void;
}) {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const [protoFilter, setProtoFilter] = useState('all');
  const [dirFilter, setDirFilter] = useState('all');
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>(initial?[initial.channelId]:[]);
  const [cmdSearch, setCmdSearch] = useState(initial?.messageId||'');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedScope, setExpandedScope] = useState(false);
  const [channelFilterOpen, setChannelFilterOpen] = useState(false);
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

  const stream = useRef<HTMLDivElement>(null);
  const exportSnapshot = () => {
    const snapshot = visiblePackets.slice();
    confirm({
      title: '导出当前快照',
      detail: '仅导出点击时列表中的 ' + snapshot.length + ' 帧，按当前顺序保存为 JSON。文件可能含凭据、号码和短信正文，请妥善保管。',
      accept: '确认导出',
      run: async () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'sms-lab-snapshot.json';
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        pushToast('success', '已导出当前快照，共 ' + snapshot.length + ' 帧');
      },
    });
  };

  const hasFilters = protoFilter !== 'all' || dirFilter !== 'all' || selectedChannelIds.length > 0 || !!cmdSearch;
  const resetFilters = () => {
    setProtoFilter('all'); setDirFilter('all'); setSelectedChannelIds([]); setCmdSearch('');
  };
  const activePacket =
    visiblePackets.find((p) => p.id === selectedId) ?? visiblePackets[0] ?? null;

  return (
    <div className="space-y-4">
      {/* Structured 2-Row Filter & Stream Toolbar */}
      <div className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
        {/* Row 1: Protocol Switcher + Breathable Full-Text Search */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-center rounded-[6px] border border-line bg-well p-0.5 text-xs">
            {[
              { id: 'all', label: '全部' },
              { id: 'cmpp2', label: 'CMPP2' },
              { id: 'cmpp3', label: 'CMPP3' },
              { id: 'sgip12', label: 'SGIP1.2' },
              { id: 'smgp3', label: 'SMGP3' },
              { id: 'smpp34', label: 'SMPP3.4' },
              { id: 'http_plain', label: 'Plain' },
              { id: 'http_techown', label: 'Techown' },
              { id: 'http_gw', label: 'HTTP' },
              { id: 'http_v3', label: 'HTTP V3' },
            ].map((item) => (
              <button
                key={item.id}
                aria-pressed={protoFilter === item.id}
                onClick={() => setProtoFilter(item.id)}
                className={`h-7 rounded-[4px] px-2.5 font-medium transition-colors ${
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
            type="search" aria-label="搜索报文"
            value={cmdSearch}
            onChange={(e) => setCmdSearch(e.target.value)}
            placeholder="全链路追踪：手机号 / MsgID / Sequence / 命令 / Hex (↑/↓切帧)"
            className="h-8 min-w-[min(100%,240px)] flex-1 rounded-[6px] border border-line-strong bg-bench px-3 text-[13px] text-ink focus:border-brand focus:bg-panel focus:outline-none lg:max-w-lg"
          />
        </div>

        {/* Row 2: Direction & Channel Filters on Left + Frame Count, Export & Stream Controls on Right */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-bench/50 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="报文流向"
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

          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-ink-2 tabular-nums">
              {paused ? '已暂停' : '实时'} · 显示 <strong>{visiblePackets.length} 帧</strong>
              {' · 匹配 '}{filtered.length} / 缓存 {packets.length}
              {filtered.length > visiblePackets.length && '（仅显示最新 200 帧）'}
            </span>
            {hasFilters && <button type="button" className="h-8 px-1 text-xs font-medium text-brand" onClick={resetFilters}>重置筛选</button>}
            <button disabled={!visiblePackets.length} onClick={exportSnapshot}
              className="h-8 rounded-md border border-line-strong bg-panel px-2 text-xs text-brand disabled:opacity-50">
              导出当前快照
            </button>
            <span className="text-xs text-ink-2">服务端匹配（最多 500 帧）</span>
            <div className="inline-flex h-8 divide-x divide-line overflow-hidden rounded-[6px] border border-line-strong bg-panel">
              {(['json', 'txt'] as const).map((fmt) => {
                const exportUrl = api.getPacketsExportUrl(fmt, {
                  protocol: protoFilter !== 'all' ? protoFilter : undefined,
                  direction: dirFilter !== 'all' ? dirFilter : undefined,
                  channelIds: selectedChannelIds.length > 0 ? selectedChannelIds : undefined,
                  q: cmdSearch || undefined,
                });
                return (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => confirm({
                      title: '导出原始抓包',
                      detail: '按当前筛选导出服务端最近最多 500 帧，暂停仅冻结页面，仍可能包含新增报文。导出文件可能包含鉴权凭据、手机号和短信正文。请确认接收方可信，并妥善保存。',
                      accept: '确认导出',
                      run: async () => {
                        await downloadAuthenticated(exportUrl, 'sms-lab-packets.' + fmt);
                        pushToast('success', '已开始下载抓包文件');
                      },
                    })}
                    className="inline-flex items-center gap-1 px-2.5 text-xs font-medium uppercase text-ink transition-colors hover:bg-hover hover:text-brand"
                  >
                    <Download className="h-3 w-3" />
                    <span>{fmt}</span>
                  </button>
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
              onClick={() => confirm({
                title: '清空抓包缓存',
                detail: '将清空所有通道的抓包记录，包括被筛选条件隐藏的报文。此操作无法撤销。',
                accept: '确认清空',
                run: async () => {
                  await api.clearPackets();
                  setSelectedId(null);
                  onClear();
                  pushToast('info', '已清空抓包缓冲区');
                },
              })}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-line-strong bg-panel px-3 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>清空缓存</span>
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
          <section className="packet-stream flex min-w-0 flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
            <div ref={stream} role="region" aria-label="抓包列表" title="聚焦列表后，使用上下方向键切换报文" tabIndex={0}
              className="flex-1 overflow-auto scroll-pt-12 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
              onKeyDown={e => {
                if (e.target !== e.currentTarget || e.nativeEvent.isComposing || !visiblePackets.length) return;
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                e.preventDefault();
                const index = visiblePackets.findIndex(p => p.id === activePacket?.id);
                const next = Math.max(0, Math.min(visiblePackets.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
                setSelectedId(visiblePackets[next].id);
                e.currentTarget.querySelectorAll('tbody tr')[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
              }}>
              <table className="packet-table w-full text-left text-[13px]">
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
                        {hasFilters ? '暂无匹配报文，请调整筛选条件或重置筛选' : '暂无匹配报文，在场景实验室执行一次「发送并核验」后查看报文'}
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
                          data-packet-id={pkt.id}
                          aria-selected={selected}
                          onClick={() => {
                            stream.current?.focus({ preventScroll: true });
                            setSelectedId(pkt.id);
                          }}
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
                            title={hasCredentials(pkt) ? undefined : pkt.summary}
                          >
                            {hasCredentials(pkt) ? '可能包含鉴权凭据，点击查看详情' : pkt.summary}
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
        <section className="packet-detail min-w-0 overflow-hidden">
          <PacketInspectorPanel
            key={activePacket?.id} related={candidates(activePacket,visiblePackets)} select={setSelectedId} packet={activePacket}
            expanded={expandedScope}
            onToggleExpand={() => setExpandedScope((v) => !v)}
          />
        </section>
      </div>
    </div>
  );
}
