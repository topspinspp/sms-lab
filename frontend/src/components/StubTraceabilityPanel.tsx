import { integerInRange } from '@sms-lab/shared';
import { useConfirmAction } from './ConfirmAction.tsx';
import { useCallback, useEffect, useState } from 'react';
import type {
  MockInboxItem,
  StubArchiveDetail,
  StubArchiveRecord,
  StubEventRecord,
  StubEventType,
  StubMoRecord,
  StubRetentionConfig,
  StubStorageStats,
} from '@sms-lab/shared';
import {
  Activity,
  Archive,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Inbox,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Trash2,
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
import { ProtocolBadge } from './StatusBadge.tsx';
import { useToast } from './Toast.tsx';

type TraceSubTab = 'archives' | 'messages' | 'events' | 'retention';

const TRIGGER_LABEL: Record<StubArchiveRecord['trigger'], { text: string; cls: string }> = {
  manual: { text: '手动归档', cls: 'border-brand/30 bg-brand/10 text-brand' },
  auto_reset: { text: '清零前自动', cls: 'border-warn/30 bg-warn/10 text-warn' },
  auto_shutdown: { text: '停机前自动', cls: 'border-line-strong bg-well text-ink-2' },
};

const EVENT_TYPE_META: Record<StubEventType, { label: string; cls: string }> = {
  session_connect: { label: '客户端上线', cls: 'border-ok/30 bg-ok/10 text-ok' },
  session_disconnect: { label: '客户端断开', cls: 'border-line-strong bg-well text-ink-2' },
  auth_failed: { label: '鉴权拒绝', cls: 'border-danger/30 bg-danger/10 text-danger' },
  session_kick: { label: '主动踢断', cls: 'border-warn/30 bg-warn/10 text-warn' },
  session_blackhole: { label: '黑洞静音', cls: 'border-warn/30 bg-warn/10 text-warn' },
  alert_triggered: { label: '告警触发', cls: 'border-danger/30 bg-danger/10 text-danger' },
  mo_push: { label: '上行 MO 推送', cls: 'border-brand/30 bg-brand/10 text-brand' },
  snapshot_archived: { label: '快照归档', cls: 'border-brand/30 bg-brand/10 text-brand' },
  stats_reset: { label: '统计清零', cls: 'border-line-strong bg-well text-ink-2' },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toIsoOrUndefined(localVal: string): string | undefined {
  if (!localVal.trim()) return undefined;
  const d = new Date(localVal);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function StubTraceabilityPanel() {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const downloadAuthenticated = useDownload();
  const [subTab, setSubTab] = useState<TraceSubTab>('archives');

  // Archives state
  const [archives, setArchives] = useState<StubArchiveRecord[]>([]);
  const [selectedArchiveId, setSelectedArchiveId] = useState<string | null>(null);
  const [archiveDetail, setArchiveDetail] = useState<StubArchiveDetail | null>(null);
  const [archiveName, setArchiveName] = useState('');
  const [archiveNote, setArchiveNote] = useState('');
  const [archiving, setArchiving] = useState(false);

  // Messages state (MT & MO)
  const [msgKind, setMsgKind] = useState<'mt' | 'mo'>('mt');
  const [msgProto, setMsgProto] = useState('all');
  const [moDirection, setMoDirection] = useState('all');
  const [msgPhone, setMsgPhone] = useState('');
  const [msgKeyword, setMsgKeyword] = useState('');
  const [msgFrom, setMsgFrom] = useState('');
  const [msgTo, setMsgTo] = useState('');
  const [msgPage, setMsgPage] = useState(0);
  const [mtRows, setMtRows] = useState<MockInboxItem[]>([]);
  const [moRows, setMoRows] = useState<StubMoRecord[]>([]);
  const [msgTotal, setMsgTotal] = useState(0);
  const [msgLoading, setMsgLoading] = useState(false);
  const [expandedMtId, setExpandedMtId] = useState<string | null>(null);

  // Events state
  const [evType, setEvType] = useState('all');
  const [evProto, setEvProto] = useState('all');
  const [evAccount, setEvAccount] = useState('');
  const [evKeyword, setEvKeyword] = useState('');
  const [evFrom, setEvFrom] = useState('');
  const [evTo, setEvTo] = useState('');
  const [evPage, setEvPage] = useState(0);
  const [eventRows, setEventRows] = useState<StubEventRecord[]>([]);
  const [eventTotal, setEventTotal] = useState(0);
  const [eventLoading, setEventLoading] = useState(false);

  // Retention & Storage state
  const [retention, setRetention] = useState<StubRetentionConfig | null>(null);
  const [storageStats, setStorageStats] = useState<StubStorageStats | null>(null);
  const [savingRetention, setSavingRetention] = useState(false);
  const [pruning, setPruning] = useState(false);

  const PAGE_SIZE = 30;

  const loadArchives = useCallback(async () => {
    try {
      const list = await api.listStubArchives(100);
      setArchives(list);
      setSelectedArchiveId((prev) => prev && list.some((a) => a.id === prev) ? prev : list[0]?.id ?? null);
    } catch {
      pushToast('error', '挡板归档加载失败，请稍后重试');
    }
  }, [pushToast]);

  const loadRetention = useCallback(async () => {
    try {
      const res = await api.getStubRetention();
      setRetention((current) => current ?? res.config);
      setStorageStats(res.stats);
    } catch {
      pushToast('error', '留存策略加载失败，请稍后重试');
    }
  }, [pushToast]);

  const [msgRetry, setMsgRetry] = useState(0);
  const msgInvalid = Boolean(msgFrom && msgTo && msgFrom > msgTo);
  useEffect(() => {
    if (subTab !== 'messages') return;
    setMtRows([]);
    setMoRows([]);
    setMsgTotal(0);
    setMsgLoading(!msgInvalid);
    if (msgInvalid) return;
    let stale = false;
    const timer = window.setTimeout(async () => {
      const p = msgPage;
      try {
        if (msgKind === 'mt') {
          const res = await api.queryStubInboxHistory({
            protocol: msgProto,
            phone: msgPhone.trim() || undefined,
            keyword: msgKeyword.trim() || undefined,
            from: toIsoOrUndefined(msgFrom),
            to: toIsoOrUndefined(msgTo),
            limit: PAGE_SIZE,
            offset: p * PAGE_SIZE,
          });
          if (stale) return;
          setMtRows(res.items);
          setMsgTotal(res.total);
        } else {
          const res = await api.queryStubMoHistory({
            protocol: msgProto,
            direction: moDirection,
            phone: msgPhone.trim() || undefined,
            keyword: msgKeyword.trim() || undefined,
            from: toIsoOrUndefined(msgFrom),
            to: toIsoOrUndefined(msgTo),
            limit: PAGE_SIZE,
            offset: p * PAGE_SIZE,
          });
          if (stale) return;
          setMoRows(res.items);
          setMsgTotal(res.total);
        }
      } catch (err) {
        if (!stale) pushToast('error', err instanceof Error ? err.message : '查询留存短信失败');
      } finally {
        if (!stale) setMsgLoading(false);
      }
    }, 220);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [subTab, msgInvalid, msgRetry, msgKind, msgProto, moDirection, msgPhone, msgKeyword, msgFrom, msgTo, msgPage, pushToast]);

  const [evRetry, setEvRetry] = useState(0);
  const evInvalid = Boolean(evFrom && evTo && evFrom > evTo);
  useEffect(() => {
    if (subTab !== 'events') return;
    setEventRows([]);
    setEventTotal(0);
    setEventLoading(!evInvalid);
    if (evInvalid) return;
    let stale = false;
    const timer = window.setTimeout(async () => {
      const p = evPage;
      try {
        const res = await api.queryStubEvents({
          eventType: evType,
          protocol: evProto,
          account: evAccount.trim() || undefined,
          keyword: evKeyword.trim() || undefined,
          from: toIsoOrUndefined(evFrom),
          to: toIsoOrUndefined(evTo),
          limit: PAGE_SIZE,
          offset: p * PAGE_SIZE,
        });
        if (stale) return;
        setEventRows(res.items);
        setEventTotal(res.total);
      } catch (err) {
        if (!stale) pushToast('error', err instanceof Error ? err.message : '查询事件审计失败');
      } finally {
        if (!stale) setEventLoading(false);
      }
    }, 220);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [subTab, evInvalid, evRetry, evType, evProto, evAccount, evKeyword, evFrom, evTo, evPage, pushToast]);

  useEffect(() => {
    void loadArchives();
    void loadRetention();
  }, [loadArchives, loadRetention]);

  useEffect(() => {
    if (!selectedArchiveId) {
      setArchiveDetail(null);
      return;
    }
    let active = true;
    api
      .getStubArchiveDetail(selectedArchiveId)
      .then((d) => {
        if (active) setArchiveDetail(d);
      })
      .catch(() => {
        if (active) setArchiveDetail(null);
      });
    return () => {
      active = false;
    };
  }, [selectedArchiveId]);

  useEffect(() => {
    if (subTab === 'retention') void loadRetention();
  }, [subTab, loadRetention]);

  const handleCreateArchive = async () => {
    setArchiving(true);
    try {
      const rec = await api.createStubArchive({
        name: archiveName.trim() || undefined,
        note: archiveNote.trim() || undefined,
      });
      setArchiveName('');
      setArchiveNote('');
      pushToast('success', `已归档挡板快照「${rec.name}」`);
      await loadArchives();
      setSelectedArchiveId(rec.id);
      await loadRetention();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '归档失败');
    } finally {
      setArchiving(false);
    }
  };

  const handleDeleteArchive = async (id: string, name: string) => {
    try {
      await api.deleteStubArchive(id);
      pushToast('info', `已删除挡板归档「${name}」`);
      await loadArchives();
      await loadRetention();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleExportMessages = async (format: 'csv' | 'json') => {
    const qs = new URLSearchParams({ format });
    if (msgProto !== 'all') qs.set('protocol', msgProto);
    if (msgKind === 'mo' && moDirection !== 'all') qs.set('direction', moDirection);
    if (msgPhone.trim()) qs.set('phone', msgPhone.trim());
    if (msgKeyword.trim()) qs.set('keyword', msgKeyword.trim());
    const fromIso = toIsoOrUndefined(msgFrom);
    const toIso = toIsoOrUndefined(msgTo);
    if (fromIso) qs.set('from', fromIso);
    if (toIso) qs.set('to', toIso);
    const url =
      msgKind === 'mt'
        ? `/api/stub/records/inbox/export?${qs.toString()}`
        : `/api/stub/records/mo/export?${qs.toString()}`;
    try {
      await downloadAuthenticated(
        url,
        msgKind === 'mt' ? `stub-inbox-records.${format}` : `stub-mo-records.${format}`
      );
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导出失败');
    }
  };

  const handleExportEvents = async (format: 'csv' | 'json') => {
    const qs = new URLSearchParams({ format });
    if (evType !== 'all') qs.set('eventType', evType);
    if (evProto !== 'all') qs.set('protocol', evProto);
    if (evAccount.trim()) qs.set('account', evAccount.trim());
    if (evKeyword.trim()) qs.set('keyword', evKeyword.trim());
    const fromIso = toIsoOrUndefined(evFrom);
    const toIso = toIsoOrUndefined(evTo);
    if (fromIso) qs.set('from', fromIso);
    if (toIso) qs.set('to', toIso);
    try {
      await downloadAuthenticated(`/api/stub/events/export?${qs.toString()}`, `stub-events.${format}`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导出失败');
    }
  };

  const handleSaveRetention = async () => {
    if (!retention || savingRetention) return;
    if (![retention.rollupRetentionDays, retention.inboxRetentionDays, retention.eventRetentionDays, retention.moRetentionDays]
        .every((n) => integerInRange(n, 1, 365)) || !integerInRange(retention.archiveRetentionDays, 7, 3650)) {
      return pushToast('error', '归档留存天数须为 7 到 3650，其他留存天数须为 1 到 365');
    }
    if (!integerInRange(retention.inboxMaxRows, 500, 500000) || !integerInRange(retention.eventMaxRows, 500, 500000) ||
        !integerInRange(retention.moMaxRows, 500, 200000)) {
      return pushToast('error', '收件箱和事件上限须为 500 到 500000 条，MO 上限须为 500 到 200000 条');
    }
    setSavingRetention(true);
    try {
      const res = await api.saveStubRetention(retention);
      setRetention((current) => current === retention ? res.config : current);
      setStorageStats(res.stats);
      pushToast('success', '挡板数据留存策略已保存');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingRetention(false);
    }
  };

  const handlePruneNow = async () => {
    setPruning(true);
    try {
      const res = await api.pruneStubData();
      setStorageStats(res.stats);
      const totalDel =
        res.deleted.inboxDeleted +
        res.deleted.moDeleted +
        res.deleted.eventsDeleted +
        res.deleted.rollupsDeleted +
        res.deleted.archivesDeleted;
      pushToast('info', `过期数据清理完成，共清理 ${totalDel} 条记录`);
      await loadArchives();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '清理失败');
    } finally {
      setPruning(false);
    }
  };

  const msgTotalPages = Math.max(1, Math.ceil(msgTotal / PAGE_SIZE));
  const eventTotalPages = Math.max(1, Math.ceil(eventTotal / PAGE_SIZE));

  return (
    <div className="space-y-4">
      {/* Sub-navigation & Storage Quick Summary */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-line bg-panel px-5 py-3 shadow-panel">
        <div className="flex flex-wrap items-center gap-1 rounded-[6px] border border-line bg-well p-1 text-xs">
          {(
            [
              { id: 'archives', label: `归档快照 (${archives.length})`, icon: Archive },
              {
                id: 'messages',
                label: `MT / MO 短信留存 (${(storageStats?.inboxCount ?? 0) + (storageStats?.moCount ?? 0)})`,
                icon: Inbox,
              },
              {
                id: 'events',
                label: `会话与事件审计 (${storageStats?.eventCount ?? 0})`,
                icon: Activity,
              },
              { id: 'retention', label: '留存策略与趋势导出', icon: Settings2 },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = subTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1.5 font-medium transition-colors ${
                  active ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {storageStats && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-ink-3 tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Database className="h-3.5 w-3.5 text-brand" />
              <span>SQLite {formatBytes(storageStats.dbSizeBytes)}</span>
            </span>
            <span>分钟遥测 {storageStats.rollupCount} 点</span>
            <span>归档 {storageStats.archiveCount} 份</span>
          </div>
        )}
      </div>

      {/* TAB 1: Stub Archives */}
      {subTab === 'archives' && (
        <div className="space-y-4">
          {/* Manual archive creator bar */}
          <div className="flex flex-wrap items-center gap-2 rounded-[12px] border border-line bg-panel p-4 text-xs shadow-panel">
            <input
              value={archiveName}
              onChange={(e) => setArchiveName(e.target.value)}
              placeholder="归档名称（留空默认按当前时间命名，例如：XX客户联调验收留存）"
              className="h-8 min-w-[240px] flex-1 rounded-[6px] border border-line-strong bg-bench px-2.5 text-ink focus:border-brand focus:bg-panel focus:outline-none"
            />
            <input
              value={archiveNote}
              onChange={(e) => setArchiveNote(e.target.value)}
              placeholder="备注说明（可选：客户名称、测试场景、结论）"
              className="h-8 min-w-[200px] flex-1 rounded-[6px] border border-line-strong bg-bench px-2.5 text-ink focus:border-brand focus:bg-panel focus:outline-none"
            />
            <button
              type="button"
              disabled={archiving}
              onClick={handleCreateArchive}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] bg-brand px-3.5 font-semibold text-white transition-colors hover:bg-brand-hover disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5" />
              <span>{archiving ? '归档中...' : '立即归档当前统计'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[332px_minmax(0,1fr)]">
            {/* Left Sticky Archive List */}
            <aside className="flex flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel lg:sticky lg:top-20 lg:max-h-[calc(100vh-104px)]">
              <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-3.5">
                <h2 className="text-sm font-semibold text-ink">
                  挡板历史归档 ({archives.length})
                </h2>
                <button
                  type="button"
                  onClick={() => void loadArchives()}
                  title="刷新归档列表"
                  className="rounded-[5px] p-1 text-ink-2 transition-colors hover:bg-well hover:text-ink"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="flex-1 divide-y divide-line overflow-y-auto">
                {archives.length === 0 ? (
                  <div className="px-4 py-12 text-center text-xs text-ink-3">
                    暂无挡板归档快照。可点击上方「立即归档当前统计」，或在清零统计 / 停机时自动留存。
                  </div>
                ) : (
                  archives.map((a) => {
                    const active = selectedArchiveId === a.id;
                    const badge = TRIGGER_LABEL[a.trigger];
                    return (
                      <div
                        key={a.id}
                        onClick={() => setSelectedArchiveId(a.id)}
                        className={`cursor-pointer px-4 py-3 transition-colors ${
                          active ? 'border-l-2 border-l-brand bg-brand/10' : 'hover:bg-hover'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="line-clamp-2 min-w-0 flex-1 text-[13px] font-medium leading-snug text-ink">
                            {a.name}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <span
                              className={`rounded-[4px] border px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}
                            >
                              {badge.text}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                confirm({
                                  title: '删除挡板归档',
                                  detail: `将永久删除归档「${a.name}」及其快照数据。`,
                                  accept: '确认删除',
                                  run: () => handleDeleteArchive(a.id, a.name),
                                });
                              }}
                              title="删除归档"
                              className="rounded-[4px] p-1 text-ink-3 hover:bg-danger/10 hover:text-danger"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                        <div className="mt-1 text-xs text-ink-3 tabular-nums">
                          {new Date(a.createdAt).toLocaleString('zh-CN')}
                        </div>
                        <div className="mt-2 flex items-center justify-between text-xs text-ink-2 tabular-nums">
                          <span>接收 {a.totalReceived}</span>
                          <span className="font-medium text-ok">受理 {a.acceptRatePct}%</span>
                          <span>峰值 {a.peakInboundTps}/s</span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>

            {/* Right Archive Detail */}
            <section className="min-w-0 space-y-4">
              {!archiveDetail ? (
                <div className="rounded-[10px] border border-line bg-panel px-6 py-16 text-center text-xs text-ink-3 shadow-panel">
                  从左侧选择一份挡板归档快照查看完整运营商/账号/错误码统计与吞吐回放曲线
                </div>
              ) : (
                <div className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
                    <div>
                      <h3 className="text-base font-semibold text-ink">{archiveDetail.name}</h3>
                      <p className="mt-0.5 text-xs text-ink-3 tabular-nums">
                        统计周期：{new Date(archiveDetail.periodStart).toLocaleString('zh-CN')} ~{' '}
                        {new Date(archiveDetail.periodEnd).toLocaleString('zh-CN')}
                        {archiveDetail.note ? ` · 备注：${archiveDetail.note}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          void downloadAuthenticated(
                            `/api/stub/archives/${encodeURIComponent(archiveDetail.id)}/export?format=csv`,
                            `${archiveDetail.id}.csv`
                          )
                        }
                        className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-line-strong bg-bench px-3 font-medium text-ink hover:border-brand hover:text-brand"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>导出 CSV</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void downloadAuthenticated(
                            `/api/stub/archives/${encodeURIComponent(archiveDetail.id)}/export?format=json`,
                            `${archiveDetail.id}.json`
                          )
                        }
                        className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-line-strong bg-bench px-3 font-medium text-ink hover:border-brand hover:text-brand"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>导出 JSON</span>
                      </button>
                    </div>
                  </div>

                  {/* KPI Strip */}
                  <div className="grid grid-cols-2 gap-px border-b border-line bg-line sm:grid-cols-5">
                    {[
                      { label: '累计接收 Submit', val: archiveDetail.totalReceived, cls: 'text-ink' },
                      { label: '受理成功率', val: `${archiveDetail.acceptRatePct}%`, cls: 'text-ok' },
                      { label: '累计回执 Report', val: archiveDetail.totalReportsSent, cls: 'text-brand' },
                      { label: '失败 / 流控', val: `${archiveDetail.totalFailed} / ${archiveDetail.totalThrottled}`, cls: 'text-danger' },
                      { label: '峰值入站 TPS', val: `${archiveDetail.peakInboundTps}/s`, cls: 'text-warn' },
                    ].map((kpi) => (
                      <div key={kpi.label} className="bg-bench/60 px-4 py-3">
                        <div className="text-[11px] text-ink-3">{kpi.label}</div>
                        <div className={`mt-1 font-mono text-base font-semibold tabular-nums ${kpi.cls}`}>
                          {kpi.val}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* TPS Playback Chart */}
                  {archiveDetail.snapshot.history && archiveDetail.snapshot.history.length > 0 && (
                    <div className="space-y-4 border-b border-line p-4">
                      <div>
                        <div className="mb-2 text-xs font-medium text-ink-2">
                          归档前吞吐波形回放（最近 {archiveDetail.snapshot.history.length}s）
                        </div>
                        <div className="h-[190px] w-full">
                          <ResponsiveContainer width="100%" height="100%">
                            <AreaChart data={archiveDetail.snapshot.history}>
                              <CartesianGrid strokeDasharray="3 3" stroke="var(--scope-grid)" />
                              <XAxis
                                dataKey="timeLabel"
                                tick={{ fill: 'var(--scope-axis)', fontSize: 11 }}
                                stroke="var(--scope-axis-line)"
                                minTickGap={36}
                                interval="preserveStartEnd"
                              />
                              <YAxis tick={{ fill: 'var(--scope-axis)', fontSize: 11 }} stroke="var(--scope-axis-line)" />
                              <Tooltip
                                contentStyle={{
                                  backgroundColor: 'var(--scope-tooltip-bg)',
                                  borderColor: 'var(--scope-tooltip-border)',
                                  borderRadius: '6px',
                                  fontSize: '12px',
                                  color: 'var(--scope-tooltip-ink)',
                                }}
                              />
                              <Legend wrapperStyle={{ fontSize: 11 }} />
                              <Area
                                type="monotone"
                                dataKey="totalInboundTps"
                                name="入站 Submit/s"
                                stroke="#0284C7"
                                fill="#0284C7"
                                fillOpacity={0.18}
                                isAnimationActive={false}
                              />
                              <Area
                                type="monotone"
                                dataKey="totalOutboundReportTps"
                                name="出站 Report/s"
                                stroke="#059669"
                                fill="#059669"
                                fillOpacity={0.12}
                                isAnimationActive={false}
                              />
                            </AreaChart>
                          </ResponsiveContainer>
                        </div>
                      </div>

                      <div>
                        <div className="mb-2 flex items-center justify-between text-xs">
                          <span className="font-medium text-ink-2">
                            归档前状态推送 RESP 响应延迟曲线 (ms)
                          </span>
                          <span className="font-mono text-ink-3 tabular-nums">
                            Avg {archiveDetail.snapshot.reportRespAvgMs ?? 0}ms · P95{' '}
                            {archiveDetail.snapshot.reportRespP95Ms ?? 0}ms · P99{' '}
                            {archiveDetail.snapshot.reportRespP99Ms ?? 0}ms
                          </span>
                        </div>
                        <div className="h-[160px] w-full">
                          <ResponsiveContainer width="100%" height="100%">
                            <AreaChart data={archiveDetail.snapshot.history}>
                              <CartesianGrid strokeDasharray="3 3" stroke="var(--scope-grid)" />
                              <XAxis
                                dataKey="timeLabel"
                                tick={{ fill: 'var(--scope-axis)', fontSize: 11 }}
                                stroke="var(--scope-axis-line)"
                                minTickGap={36}
                                interval="preserveStartEnd"
                              />
                              <YAxis tick={{ fill: 'var(--scope-axis)', fontSize: 11 }} stroke="var(--scope-axis-line)" unit="ms" />
                              <Tooltip
                                contentStyle={{
                                  backgroundColor: 'var(--scope-tooltip-bg)',
                                  borderColor: 'var(--scope-tooltip-border)',
                                  borderRadius: '6px',
                                  fontSize: '12px',
                                  color: 'var(--scope-tooltip-ink)',
                                }}
                              />
                              <Legend wrapperStyle={{ fontSize: 11 }} />
                              <Area
                                type="monotone"
                                dataKey="reportRespAvgMs"
                                name="RESP 均值 (ms)"
                                stroke="#0284C7"
                                fill="#0284C7"
                                fillOpacity={0.14}
                                isAnimationActive={false}
                              />
                              <Area
                                type="monotone"
                                dataKey="reportRespP95Ms"
                                name="RESP P95 (ms)"
                                stroke="#D97706"
                                fill="transparent"
                                isAnimationActive={false}
                              />
                              <Area
                                type="monotone"
                                dataKey="reportRespP99Ms"
                                name="RESP P99 (ms)"
                                stroke="#E11D48"
                                fill="transparent"
                                isAnimationActive={false}
                              />
                            </AreaChart>
                          </ResponsiveContainer>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Carrier & Account Tables */}
                  <div className="grid grid-cols-1 divide-y divide-line xl:grid-cols-2 xl:divide-x xl:divide-y-0">
                    <div className="p-4">
                      <h4 className="mb-2 text-xs font-semibold text-ink">分运营商汇总</h4>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs tabular-nums">
                          <thead>
                            <tr className="border-b border-line text-ink-3">
                              <th className="py-1.5 pr-2 font-medium">运营商</th>
                              <th className="px-2 py-1.5 font-medium">接收</th>
                              <th className="px-2 py-1.5 font-medium">失败</th>
                              <th className="px-2 py-1.5 font-medium">回执</th>
                              <th className="py-1.5 pl-2 text-right font-medium">峰值</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-line">
                            {(archiveDetail.snapshot.carriers ?? []).map((c) => (
                              <tr key={c.carrier}>
                                <td className="py-2 pr-2 font-medium text-ink">{c.label}</td>
                                <td className="px-2 py-2 text-ink-2">{c.totalReceived}</td>
                                <td className="px-2 py-2 text-danger">{c.totalFailed}</td>
                                <td className="px-2 py-2 text-ink-2">{c.totalReportsSent}</td>
                                <td className="py-2 pl-2 text-right font-mono text-ink">
                                  {c.peakInboundTps}/s
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    <div className="p-4">
                      <h4 className="mb-2 text-xs font-semibold text-ink">分 SP 账号汇总</h4>
                      {!archiveDetail.snapshot.byAccount ||
                      archiveDetail.snapshot.byAccount.length === 0 ? (
                        <div className="py-6 text-center text-xs text-ink-3">
                          该周期内无 SP 账号流量明细
                        </div>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-left text-xs tabular-nums">
                            <thead>
                              <tr className="border-b border-line text-ink-3">
                                <th className="py-1.5 pr-2 font-medium">SP 账号</th>
                                <th className="px-2 py-1.5 font-medium">接收</th>
                                <th className="px-2 py-1.5 font-medium">失败</th>
                                <th className="px-2 py-1.5 font-medium">流控</th>
                                <th className="py-1.5 pl-2 text-right font-medium">回执</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-line">
                              {archiveDetail.snapshot.byAccount.map((a) => (
                                <tr key={a.account}>
                                  <td className="py-2 pr-2 font-mono font-medium text-ink">
                                    {a.account}
                                  </td>
                                  <td className="px-2 py-2 text-ink-2">{a.received}</td>
                                  <td className="px-2 py-2 text-danger">{a.failed}</td>
                                  <td className="px-2 py-2 text-warn">{a.throttled}</td>
                                  <td className="py-2 pl-2 text-right text-ink-2">
                                    {a.reportsSent}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* TAB 2: Persisted MT & MO Messages */}
      {subTab === 'messages' && (
        <section className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="space-y-3 border-b border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 rounded-[5px] border border-line bg-well p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setMsgKind('mt');
                    setMsgPage(0);
                  }}
                  className={`rounded-[4px] px-3 py-1 font-medium ${
                    msgKind === 'mt' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  MT 下行收件箱留存
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMsgKind('mo');
                    setMsgPage(0);
                  }}
                  className={`rounded-[4px] px-3 py-1 font-medium ${
                    msgKind === 'mo' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  MO 上行推送/接收留存
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-ink-3 tabular-nums">共 {msgTotal} 条持久留存记录</span>
                <button
                  type="button"
                  disabled={msgInvalid || msgLoading || !msgTotal}
                  onClick={() => void handleExportMessages('csv')}
                  className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 font-medium text-ink hover:border-brand hover:text-brand"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出 CSV</span>
                </button>
                <button
                  type="button"
                  disabled={msgInvalid || msgLoading || !msgTotal}
                  onClick={() => void handleExportMessages('json')}
                  className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 font-medium text-ink hover:border-brand hover:text-brand"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出 JSON</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-6">
              <select
                value={msgProto}
                onChange={(e) => {
                  setMsgProto(e.target.value);
                  setMsgPage(0);
                }}
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
              >
                <option value="all">全部协议</option>
                <option value="cmpp2">CMPP 2.0</option>
                <option value="cmpp3">CMPP 3.0</option>
                <option value="sgip12">SGIP 1.2</option>
                <option value="smgp3">SMGP 3.0</option>
                <option value="smpp34">SMPP 3.4</option>
                <option value="http_plain">HTTP Plain</option>
                      <option value="http_techown">HTTP Techown</option>
                <option value="http_gw">HTTP 网关</option>
                <option value="http_v3">HTTP V3 (新短信平台)</option>
              </select>

              {msgKind === 'mo' && (
                <select
                  value={moDirection}
                  onChange={(e) => {
                    setMoDirection(e.target.value);
                    setMsgPage(0);
                  }}
                  className="h-8 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
                >
                  <option value="all">全部方向</option>
                  <option value="stub_push">挡板主动推送</option>
                  <option value="client_recv">客户端收到 MO</option>
                </select>
              )}

              <input
                aria-label="筛选手机号或特服号" value={msgPhone}
                onChange={(e) => { setMsgPage(0); setMsgPhone(e.target.value); }}
                placeholder="按手机号/特服号筛选"
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
              />
              <input
                aria-label="短信关键词" value={msgKeyword}
                onChange={(e) => { setMsgPage(0); setMsgKeyword(e.target.value); }}
                placeholder="内容 / MsgId / SP 关键字"
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2.5 text-ink"
              />
              <input
                type="datetime-local"
                aria-label="短信开始时间" value={msgFrom}
                onChange={(e) => { setMsgPage(0); setMsgFrom(e.target.value); }}
                title="开始时间"
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
              />
              <div className="flex items-center gap-1.5">
                <input
                  type="datetime-local"
                  aria-label="短信结束时间" value={msgTo}
                  onChange={(e) => { setMsgPage(0); setMsgTo(e.target.value); }}
                  title="结束时间"
                  className="h-8 min-w-0 flex-1 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
                />
                <button
                  type="button"
                  onClick={() => {
                    setMsgPage(0);
                    setMsgRetry((n) => n + 1);
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[5px] bg-brand px-3 font-medium text-white hover:bg-brand-hover"
                >
                  <Search className="h-3.5 w-3.5" />
                  <span>检索</span>
                </button>
              </div>
            </div>
          </div>

          <div className="divide-y divide-line">
            {msgInvalid ? (
              <p role="alert" className="p-4 text-danger">开始时间不能晚于结束时间</p>
            ) : msgLoading ? (
              <div className="px-4 py-12 text-center text-xs text-ink-3">正在检索 SQLite 留存记录...</div>
            ) : msgKind === 'mt' ? (
              mtRows.length === 0 ? (
                <div className="px-4 py-12 text-center text-xs text-ink-3">
                  未检索到符合条件的 MT 短信留存记录
                </div>
              ) : (
                mtRows.map((item) => {
                  const expanded = expandedMtId === item.id;
                  return (
                    <div key={item.id} className="px-4 py-3 hover:bg-hover">
                      <button
                        type="button"
                        onClick={() => setExpandedMtId(expanded ? null : item.id)}
                        className="flex w-full items-start justify-between gap-3 text-left"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5 text-ink-3" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-ink-3" />
                            )}
                            <ProtocolBadge protocol={item.protocol} />
                            <span className="font-mono font-medium text-ink tabular-nums">
                              {item.phone}
                            </span>
                            {item.spId && (
                              <span className="font-mono text-[11px] text-ink-3">SP:{item.spId}</span>
                            )}
                            {item.msgId && (
                              <span className="font-mono text-[11px] text-ink-3">
                                MsgId:{item.msgId}
                              </span>
                            )}
                            <span className="text-ink-3">{item.encodingName}</span>
                            {item.isLongSms && (
                              <span className="rounded-[4px] border border-ok/30 bg-ok/10 px-1.5 py-0.5 font-mono text-[11px] text-ok">
                                长短信 {item.receivedParts}/{item.totalParts}
                              </span>
                            )}
                          </div>
                          <div className="pl-5 text-sm text-ink whitespace-pre-wrap break-all">
                            {item.text}
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">
                          {new Date(item.updatedAt).toLocaleString('zh-CN')}
                        </span>
                      </button>
                      {expanded && item.segments.length > 0 && (
                        <div className="mt-2.5 space-y-1.5 pl-5">
                          {item.segments.map((seg, idx) => (
                            <div
                              key={`${seg.seq}-${idx}`}
                              className="rounded-[5px] border border-scope-line bg-scope-canvas p-2 font-mono text-[11px] text-scope-ink"
                            >
                              <div className="flex flex-wrap gap-3 text-scope-ink-3">
                                <span className="font-semibold text-scope-sky">
                                  分片 {seg.seq}/{seg.total} ({seg.rawLength}B)
                                </span>
                                {seg.udhHex && <span className="text-scope-warn">UDH {seg.udhHex}</span>}
                              </div>
                              <div className="mt-1 break-all text-scope-ok">{seg.bodyHex}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )
            ) : moRows.length === 0 ? (
              <div className="px-4 py-12 text-center text-xs text-ink-3">
                未检索到符合条件的 MO 上行留存记录
              </div>
            ) : (
              moRows.map((mo) => (
                <div key={mo.id} className="px-4 py-3 hover:bg-hover">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <ProtocolBadge protocol={mo.protocol} />
                        <span
                          className={`rounded-[4px] border px-1.5 py-0.5 text-[10px] font-medium ${
                            mo.direction === 'stub_push'
                              ? 'border-brand/30 bg-brand/10 text-brand'
                              : 'border-ok/30 bg-ok/10 text-ok'
                          }`}
                        >
                          {mo.direction === 'stub_push' ? '挡板推送' : '客户端接收'}
                        </span>
                        <span className="font-mono font-medium text-ink tabular-nums">
                          {mo.srcPhone} → {mo.destId}
                        </span>
                        {mo.account && (
                          <span className="font-mono text-[11px] text-ink-3">账号:{mo.account}</span>
                        )}
                        {mo.isLongSms && (
                          <span className="rounded-[4px] border border-ok/30 bg-ok/10 px-1.5 py-0.5 text-[10px] text-ok">
                            长上行
                          </span>
                        )}
                      </div>
                      <div className="text-sm text-ink whitespace-pre-wrap break-all">{mo.text}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">
                      {new Date(mo.receivedAt).toLocaleString('zh-CN')}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>

          {msgTotal > PAGE_SIZE && (
            <div className="flex items-center justify-between border-t border-line bg-bench/50 px-4 py-2.5 text-xs text-ink-2 tabular-nums">
              <span>
                第 {msgPage + 1} / {msgTotalPages} 页（共 {msgTotal} 条）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={msgPage <= 0}
                  onClick={() => setMsgPage((p) => Math.max(0, p - 1))}
                  className="rounded border border-line-strong bg-panel px-2.5 py-1 hover:border-brand disabled:opacity-40"
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={msgPage + 1 >= msgTotalPages}
                  onClick={() => setMsgPage((p) => p + 1)}
                  className="rounded border border-line-strong bg-panel px-2.5 py-1 hover:border-brand disabled:opacity-40"
                >
                  下一页
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* TAB 3: Session & Audit Events */}
      {subTab === 'events' && (
        <section className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
          <div className="space-y-3 border-b border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <h3 className="text-sm font-semibold text-ink">
                  外部客户端连接、鉴权、踢断与告警事件流水
                </h3>
                <p className="text-ink-3">
                  持久记录客户上下线时间、在线时长、鉴权失败原因与源 IP、主动踢断及异常告警，便于跨天追溯对账
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-ink-3 tabular-nums">共 {eventTotal} 条事件</span>
                <button
                  type="button"
                  disabled={evInvalid || eventLoading || !eventTotal}
                  onClick={() => void handleExportEvents('csv')}
                  className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 font-medium text-ink hover:border-brand hover:text-brand"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出 CSV</span>
                </button>
                <button
                  type="button"
                  disabled={evInvalid || eventLoading || !eventTotal}
                  onClick={() => void handleExportEvents('json')}
                  className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 font-medium text-ink hover:border-brand hover:text-brand"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出 JSON</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-6">
              <select
                value={evType}
                onChange={(e) => {
                  setEvType(e.target.value);
                  setEvPage(0);
                }}
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
              >
                <option value="all">全部事件类型</option>
                {(Object.keys(EVENT_TYPE_META) as StubEventType[]).map((k) => (
                  <option key={k} value={k}>
                    {EVENT_TYPE_META[k].label}
                  </option>
                ))}
              </select>

              <select
                value={evProto}
                onChange={(e) => {
                  setEvProto(e.target.value);
                  setEvPage(0);
                }}
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
              >
                <option value="all">全部协议</option>
                <option value="cmpp2">CMPP 2.0</option>
                <option value="cmpp3">CMPP 3.0</option>
                <option value="sgip12">SGIP 1.2</option>
                <option value="smgp3">SMGP 3.0</option>
                <option value="smpp34">SMPP 3.4</option>
                <option value="http_plain">HTTP Plain</option>
                      <option value="http_techown">HTTP Techown</option>
                <option value="http_gw">HTTP 网关</option>
                <option value="http_v3">HTTP V3 (新短信平台)</option>
              </select>

              <input
                aria-label="筛选 SP 账号" value={evAccount}
                onChange={(e) => { setEvPage(0); setEvAccount(e.target.value); }}
                placeholder="SP 账号筛选"
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
              />
              <input
                aria-label="事件关键词" value={evKeyword}
                onChange={(e) => { setEvPage(0); setEvKeyword(e.target.value); }}
                placeholder="IP / 会话 ID / 摘要关键字"
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2.5 text-ink"
              />
              <input
                type="datetime-local"
                aria-label="事件开始时间" value={evFrom}
                onChange={(e) => { setEvPage(0); setEvFrom(e.target.value); }}
                className="h-8 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
              />
              <div className="flex items-center gap-1.5">
                <input
                  type="datetime-local"
                  aria-label="事件结束时间" value={evTo}
                  onChange={(e) => { setEvPage(0); setEvTo(e.target.value); }}
                  className="h-8 min-w-0 flex-1 rounded-[5px] border border-line-strong bg-bench px-2 text-ink"
                />
                <button
                  type="button"
                  onClick={() => {
                    setEvPage(0);
                    setEvRetry((n) => n + 1);
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[5px] bg-brand px-3 font-medium text-white hover:bg-brand-hover"
                >
                  <Search className="h-3.5 w-3.5" />
                  <span>检索</span>
                </button>
              </div>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-line bg-bench text-ink-2">
                  <th className="py-2.5 pl-4 pr-2 font-medium">时间</th>
                  <th className="px-2 py-2.5 font-medium">事件类型</th>
                  <th className="px-2 py-2.5 font-medium">协议 / 实例</th>
                  <th className="px-2 py-2.5 font-medium">SP 账号</th>
                  <th className="px-2 py-2.5 font-medium">客户端 IP</th>
                  <th className="py-2.5 pl-2 pr-4 font-medium">事件摘要</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {evInvalid ? (
                  <tr><td role="alert" colSpan={6} className="p-4 text-danger">开始时间不能晚于结束时间</td></tr>
                ) : eventLoading ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-ink-3">
                      正在加载事件审计流水...
                    </td>
                  </tr>
                ) : eventRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-ink-3">
                      暂无符合条件的挡板事件记录
                    </td>
                  </tr>
                ) : (
                  eventRows.map((ev) => {
                    const meta = EVENT_TYPE_META[ev.eventType] ?? {
                      label: ev.eventType,
                      cls: 'border-line bg-well text-ink-2',
                    };
                    return (
                      <tr key={ev.id} className="hover:bg-hover">
                        <td className="whitespace-nowrap py-2.5 pl-4 pr-2 font-mono text-[11px] text-ink-3 tabular-nums">
                          {new Date(ev.createdAt).toLocaleString('zh-CN')}
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5">
                          <span
                            className={`inline-flex rounded-[4px] border px-1.5 py-0.5 text-[11px] font-medium ${meta.cls}`}
                          >
                            {meta.label}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5 font-mono text-ink-2">
                          {ev.protocol ? ev.protocol.toUpperCase() : 'GLOBAL'}
                          {ev.instanceId && ev.instanceId !== '*' ? ` · ${ev.instanceId}` : ''}
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5 font-mono text-ink">
                          {ev.account || '--'}
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5 font-mono text-ink-2 tabular-nums">
                          {ev.remoteIp || '--'}
                        </td>
                        <td className="py-2.5 pl-2 pr-4 text-ink">{ev.summary}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {eventTotal > PAGE_SIZE && (
            <div className="flex items-center justify-between border-t border-line bg-bench/50 px-4 py-2.5 text-xs text-ink-2 tabular-nums">
              <span>
                第 {evPage + 1} / {eventTotalPages} 页（共 {eventTotal} 条）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={evPage <= 0}
                  onClick={() => setEvPage((p) => Math.max(0, p - 1))}
                  className="rounded border border-line-strong bg-panel px-2.5 py-1 hover:border-brand disabled:opacity-40"
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={evPage + 1 >= eventTotalPages}
                  onClick={() => setEvPage((p) => p + 1)}
                  className="rounded border border-line-strong bg-panel px-2.5 py-1 hover:border-brand disabled:opacity-40"
                >
                  下一页
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* TAB 4: Retention Policy, Storage Stats & Rollup Export */}
      {subTab === 'retention' && (
        <div className="space-y-4">
          {/* Storage Stats */}
          {storageStats && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {[
                { label: 'MT 短信留存', value: storageStats.inboxCount, unit: '条' },
                { label: 'MO 上行留存', value: storageStats.moCount, unit: '条' },
                { label: '会话审计事件', value: storageStats.eventCount, unit: '条' },
                { label: '分钟遥测点', value: storageStats.rollupCount, unit: '点' },
                { label: '归档快照', value: storageStats.archiveCount, unit: '份' },
                { label: 'SQLite 占用', value: formatBytes(storageStats.dbSizeBytes), unit: '' },
              ].map((s) => (
                <div
                  key={s.label}
                  className="rounded-[10px] border border-line bg-panel p-3.5 shadow-panel"
                >
                  <div className="text-[11px] text-ink-3">{s.label}</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-ink tabular-nums">
                    {s.value}
                    {s.unit && <span className="ml-1 text-xs font-normal text-ink-3">{s.unit}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Rollup Trend Export */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-line bg-panel p-4 shadow-panel text-xs">
            <div>
              <h3 className="text-sm font-semibold text-ink">分钟级长周期遥测趋势导出</h3>
              <p className="mt-0.5 text-ink-3">
                包含每分钟增量接收/失败/流控/丢弃/回执、峰值与均值 TPS 及在线连接数，跨重启连续可追溯
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(['6h', '24h', '7d', '30d'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() =>
                    void downloadAuthenticated(
                      `/api/stub/telemetry/history/export?range=${r}&format=csv`,
                      `stub-telemetry-${r}.csv`
                    )
                  }
                  className="inline-flex h-8 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 font-medium text-ink hover:border-brand hover:text-brand"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出 {r} CSV</span>
                </button>
              ))}
            </div>
          </div>

          {/* Retention Policy Form */}
          {retention && (
            <div className="rounded-[10px] border border-line bg-panel p-5 shadow-panel space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-ink">数据自动留存与滚动清理策略</h3>
                  <p className="mt-0.5 text-ink-3">
                    系统每小时自动按留存天数与上限行数执行滚动裁剪，既保证历史可追溯又避免磁盘无限增长
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={pruning}
                    onClick={() => confirm({
                      title: '清理过期数据',
                      detail: `按已保存的留存策略永久清理过期或超出上限的短信、事件、趋势和归档。未保存的设置不会生效。`,
                      accept: '确认清理',
                      run: handlePruneNow,
                    })}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-line-strong bg-bench px-3 font-medium text-ink-2 hover:border-danger hover:text-danger disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{pruning ? '清理中...' : '立即清理过期数据'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={savingRetention}
                    onClick={handleSaveRetention}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[5px] bg-brand px-3.5 font-semibold text-white hover:bg-brand-hover disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{savingRetention ? '保存中...' : '保存留存策略'}</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1 block text-ink-2">分钟级遥测留存（天）</label>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={retention.rollupRetentionDays}
                    onChange={(e) =>
                      setRetention((p) =>
                        p ? { ...p, rollupRetentionDays: Number(e.target.value) } : p
                      )
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">归档快照留存（天）</label>
                  <input
                    type="number"
                    min={7}
                    max={3650}
                    value={retention.archiveRetentionDays}
                    onChange={(e) =>
                      setRetention((p) =>
                        p ? { ...p, archiveRetentionDays: Number(e.target.value) } : p
                      )
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">MT 短信留存（天）</label>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={retention.inboxRetentionDays}
                    onChange={(e) =>
                      setRetention((p) =>
                        p ? { ...p, inboxRetentionDays: Number(e.target.value) } : p
                      )
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">MT 短信上限（条）</label>
                  <input
                    type="number"
                    min={500}
                    max={500000}
                    step={1000}
                    value={retention.inboxMaxRows}
                    onChange={(e) =>
                      setRetention((p) => (p ? { ...p, inboxMaxRows: Number(e.target.value) } : p))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">MO 上行留存（天）</label>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={retention.moRetentionDays}
                    onChange={(e) =>
                      setRetention((p) => (p ? { ...p, moRetentionDays: Number(e.target.value) } : p))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">MO 上行上限（条）</label>
                  <input
                    type="number"
                    min={500}
                    max={200000}
                    step={1000}
                    value={retention.moMaxRows}
                    onChange={(e) =>
                      setRetention((p) => (p ? { ...p, moMaxRows: Number(e.target.value) } : p))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">会话审计事件留存（天）</label>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={retention.eventRetentionDays}
                    onChange={(e) =>
                      setRetention((p) =>
                        p ? { ...p, eventRetentionDays: Number(e.target.value) } : p
                      )
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-ink-2">会话审计上限（条）</label>
                  <input
                    type="number"
                    min={500}
                    max={500000}
                    step={1000}
                    value={retention.eventMaxRows}
                    onChange={(e) =>
                      setRetention((p) => (p ? { ...p, eventMaxRows: Number(e.target.value) } : p))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-bench px-2.5 font-mono text-ink"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6 border-t border-line pt-3">
                <label className="inline-flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={retention.autoArchiveOnReset}
                    onChange={(e) =>
                      setRetention((p) =>
                        p ? { ...p, autoArchiveOnReset: e.target.checked } : p
                      )
                    }
                    className="h-3.5 w-3.5 accent-brand"
                  />
                  <span>点击「重置统计」前自动归档一份挡板快照（防误清零丢数据）</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={retention.autoArchiveOnShutdown}
                    onChange={(e) =>
                      setRetention((p) =>
                        p ? { ...p, autoArchiveOnShutdown: e.target.checked } : p
                      )
                    }
                    className="h-3.5 w-3.5 accent-brand"
                  />
                  <span>服务优雅停机前自动归档当前挡板统计快照</span>
                </label>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
