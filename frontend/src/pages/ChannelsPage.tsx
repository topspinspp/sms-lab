import { useState } from 'react';
import type { ChannelConfig, ChannelPoolStatus, ProtocolType } from '@sms-lab/shared';
import {
  CheckCircle2,
  Edit3,
  Link2,
  Plus,
  Power,
  Trash2,
  Unlink,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

const EMPTY_FORM: Partial<ChannelConfig> = {
  name: '',
  protocol: 'cmpp2',
  host: '127.0.0.1',
  port: 7890,
  account: '100001',
  password: 'mock-secret',
  spId: '10690001',
  serviceId: 'SMSLAB',
  nodeId: 3000000001,
  sgipCallbackHost: '127.0.0.1',
  sgipCallbackPort: 8802,
  windowSize: 64,
  connections: 2,
  enabled: true,
  keepConnected: false,
  heartbeatIntervalMs: 15000,
  reconnectEnabled: true,
  autoPrefix86: false,
  extCode: '',
};

export function ChannelsPage({
  channels,
  poolStatuses = {},
  onRefresh,
}: {
  channels: ChannelConfig[];
  poolStatuses?: Record<string, ChannelPoolStatus>;
  onRefresh: () => void;
}) {
  const { pushToast } = useToast();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<Partial<ChannelConfig>>(EMPTY_FORM);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);

  const openCreate = () => {
    setEditingId(null);
    setForm({ ...EMPTY_FORM });
    setDrawerOpen(true);
  };

  const openEdit = (ch: ChannelConfig) => {
    setEditingId(ch.id);
    setForm({ ...ch });
    setDrawerOpen(true);
  };

  const handleSave = async () => {
    if (!form.name || !form.host || !form.port) {
      pushToast('error', '请填写通道名称、主机地址与端口');
      return;
    }
    try {
      if (editingId) {
        await api.updateChannel(editingId, form);
        pushToast('success', `已更新通道「${form.name}」`);
      } else {
        await api.createChannel(form);
        pushToast('success', `已新增通道「${form.name}」`);
      }
      setDrawerOpen(false);
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (id: string, name: string) => {
    try {
      await api.deleteChannel(id);
      pushToast('info', `已删除通道「${name}」`);
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleEnabled = async (ch: ChannelConfig, nextEnabled: boolean) => {
    setTogglingId(ch.id);
    try {
      const res = await api.setChannelEnabled(ch.id, nextEnabled);
      if (!nextEnabled) {
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[ch.id];
          return next;
        });
        const extra = res.stoppedRun
          ? '，已释放全部连接并停止当前压测'
          : res.disconnectedCount > 0
            ? `，已立即释放断开 ${res.disconnectedCount} 条活动连接`
            : '，连接已全部释放';
        pushToast('info', `已停用通道「${ch.name}」${extra}`);
      } else {
        pushToast('success', `已启用通道「${ch.name}」`);
      }
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingId(null);
    }
  };

  const handleTogglePersistent = async (ch: ChannelConfig, connect: boolean) => {
    setConnectingId(ch.id);
    try {
      if (connect) {
        const res = await api.connectChannel(ch.id);
        const st = res.poolStatus;
        if (st && st.state === 'connected') {
          pushToast(
            'success',
            `通道「${ch.name}」已建立常驻连接 (${st.connectedConnections}/${st.targetConnections})，心跳保活与 MO 接收已就绪`
          );
        } else if (st && st.connectedConnections > 0) {
          pushToast(
            'info',
            `通道「${ch.name}」部分常驻建连 (${st.connectedConnections}/${st.targetConnections})：${st.lastError ?? '将自动重试补齐'}`
          );
        } else {
          pushToast(
            'error',
            `通道「${ch.name}」常驻建连失败：${st?.lastError ?? '请检查网关地址与端口'}`
          );
        }
      } else {
        const res = await api.disconnectChannel(ch.id);
        pushToast(
          'info',
          `通道「${ch.name}」已关闭常驻连接，释放 ${res.disconnectedCount} 条 TCP 长连接`
        );
      }
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingId(null);
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    try {
      const res = await api.testChannel(id);
      setTestResults((prev) => ({
        ...prev,
        [id]: { ok: res.ok, message: res.message },
      }));
      pushToast(res.ok ? 'success' : 'error', res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResults((prev) => ({
        ...prev,
        [id]: { ok: false, message: msg },
      }));
      pushToast('error', msg);
    } finally {
      setTestingId(null);
    }
  };

  const handleTestAll = async () => {
    const enabledChannels = channels.filter((c) => c.enabled !== false);
    if (enabledChannels.length === 0) {
      pushToast('info', '当前没有已启用的通道可供巡检');
      return;
    }
    setTestingAll(true);
    try {
      const entries = await Promise.all(
        enabledChannels.map(async (ch) => {
          try {
            const res = await api.testChannel(ch.id);
            return [ch.id, { ok: res.ok, message: res.message }] as const;
          } catch (err) {
            return [
              ch.id,
              { ok: false, message: err instanceof Error ? err.message : String(err) },
            ] as const;
          }
        })
      );
      setTestResults((prev) => ({
        ...prev,
        ...Object.fromEntries(entries),
      }));
      const okCount = entries.filter(([, r]) => r.ok).length;
      pushToast(
        okCount === entries.length ? 'success' : 'info',
        `全量巡检完成：${okCount}/${entries.length} 条启用通道握手成功`
      );
    } finally {
      setTestingAll(false);
    }
  };

  const enabledCount = channels.filter((c) => c.enabled !== false).length;
  const totalPersistentOnline = Object.values(poolStatuses).reduce(
    (sum, s) => sum + (s.connectedConnections || 0),
    0
  );

  const cmppCount = channels.filter(
    (c) => c.protocol === 'cmpp2' || c.protocol === 'cmpp3'
  ).length;
  const sgipCount = channels.filter((c) => c.protocol === 'sgip12').length;
  const smgpCount = channels.filter((c) => c.protocol === 'smgp3').length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-base font-semibold text-ink">运营商通道管理</h1>
          <p className="text-xs text-ink-3">
            管理 4 条内置 Mock 通道或新增外部真实网关通道，支持一键并发巡检握手与空闲常驻长连接保活 / 上行 MO 接收
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleTestAll}
            disabled={testingAll || channels.length === 0}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-line-strong bg-panel px-3.5 text-xs font-medium text-ink hover:border-brand hover:text-brand disabled:opacity-50"
          >
            <Wifi className="h-3.5 w-3.5 text-brand" />
            <span>{testingAll ? '巡检中...' : '全部握手巡检'}</span>
          </button>
          <button
            onClick={openCreate}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-brand px-4 text-xs font-semibold text-white hover:bg-brand-hover"
          >
            <Plus className="h-4 w-4" />
            <span>新增外部通道</span>
          </button>
        </div>
      </div>

      {/* Compact Carrier Summary Strip */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[8px] border border-line bg-line shadow-panel sm:grid-cols-5">
        <div className="flex items-center justify-between bg-panel px-4 py-2.5 text-xs">
          <span className="text-ink-3">启用 / 总通道</span>
          <span className="font-mono text-sm font-semibold text-ink tabular-nums">
            <span className="text-ok">{enabledCount}</span> / {channels.length}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-2.5 text-xs">
          <span className="text-ink-3">常驻在线连接</span>
          <span className="font-mono text-sm font-semibold text-ok tabular-nums">
            {totalPersistentOnline}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-2.5 text-xs">
          <span className="text-ink-3">中国移动 CMPP</span>
          <span className="font-mono text-sm font-semibold text-[#0284C7] tabular-nums">
            {cmppCount}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-2.5 text-xs">
          <span className="text-ink-3">中国联通 SGIP</span>
          <span className="font-mono text-sm font-semibold text-[#E11D48] tabular-nums">
            {sgipCount}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-2.5 text-xs">
          <span className="text-ink-3">中国电信 SMGP</span>
          <span className="font-mono text-sm font-semibold text-[#059669] tabular-nums">
            {smgpCount}
          </span>
        </div>
      </div>

      {/* Structured Channel Ledger Table */}
      <section className="overflow-hidden rounded-[10px] border border-line bg-panel shadow-panel">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[13px]">
            <thead>
              <tr className="border-b border-line bg-bench text-xs text-ink-2">
                <th className="whitespace-nowrap py-2.5 pl-4 pr-3 font-medium">协议</th>
                <th className="px-3 py-2.5 font-medium">通道名称</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">网关地址</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">账号 / 接入码</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">连接 / 窗口</th>
                <th className="px-3 py-2.5 font-medium">常驻连接 / 握手检测</th>
                <th className="whitespace-nowrap py-2.5 pl-3 pr-4 text-right font-medium">启停与操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {channels.map((ch) => {
                const testRes = testResults[ch.id];
                const isEnabled = ch.enabled !== false;
                const pool = poolStatuses[ch.id];
                const isPersistent = Boolean(ch.keepConnected || pool?.keepConnected);
                const poolState = pool?.state ?? 'disconnected';
                const connectedConns = pool?.connectedConnections ?? 0;
                const targetConns = pool?.targetConnections ?? ch.connections ?? 2;
                return (
                  <tr
                    key={ch.id}
                    className={`transition-colors hover:bg-hover ${
                      isEnabled ? '' : 'bg-bench/50 opacity-70'
                    }`}
                  >
                    <td className="whitespace-nowrap py-3 pl-4 pr-3">
                      <ProtocolBadge protocol={ch.protocol} showCarrier />
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-ink">{ch.name}</span>
                        {!isEnabled && (
                          <span className="shrink-0 rounded-[4px] bg-well px-1.5 py-0.5 text-xs font-medium text-ink-3">
                            已停用
                          </span>
                        )}
                        {!ch.isBuiltinMock && (
                          <span className="shrink-0 rounded-[4px] bg-brand/10 px-1.5 py-0.5 text-xs font-medium text-brand">
                            外部网关
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs text-ink-3 tabular-nums">
                        {ch.protocol === 'sgip12'
                          ? `业务 ${ch.serviceId} · Node ${ch.nodeId} · 回调 ${ch.sgipCallbackHost}:${ch.sgipCallbackPort}`
                          : `业务代码 ${ch.serviceId} · 心跳 ${Math.round(ch.heartbeatIntervalMs / 1000)}s`}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 font-mono text-ink tabular-nums">
                      {ch.host}:{ch.port}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-ink-2 tabular-nums">
                      <div className="font-medium text-ink">账号 {ch.account}</div>
                      <div className="flex items-center gap-1.5 text-xs text-ink-3">
                        <span>SP {ch.spId}{ch.extCode ? ` (+${ch.extCode})` : ''}</span>
                        {ch.autoPrefix86 && (
                          <span className="rounded bg-well px-1 text-[11px] font-medium text-ink-2">
                            +86
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-ink tabular-nums">
                      <div className="font-medium">
                        {ch.connections ?? 2} 连接 · 窗口 {ch.windowSize}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-xs">
                        {poolState === 'connected' ? (
                          <span className="inline-flex items-center gap-1 rounded-[4px] bg-ok/12 px-1.5 py-0.5 font-medium text-ok">
                            <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                            常驻在线 {connectedConns}/{targetConns}
                          </span>
                        ) : poolState === 'connecting' ? (
                          <span className="inline-flex items-center gap-1 rounded-[4px] bg-warn/15 px-1.5 py-0.5 font-medium text-warn">
                            建连中 {connectedConns}/{targetConns}
                          </span>
                        ) : poolState === 'degraded' ? (
                          <span
                            title={pool?.lastError}
                            className="inline-flex items-center gap-1 rounded-[4px] bg-warn/15 px-1.5 py-0.5 font-medium text-warn"
                          >
                            部分在线 {connectedConns}/{targetConns}
                          </span>
                        ) : poolState === 'suspended_for_load' ? (
                          <span className="inline-flex items-center gap-1 rounded-[4px] bg-brand/12 px-1.5 py-0.5 font-medium text-brand">
                            压测接管中
                          </span>
                        ) : poolState === 'error' ? (
                          <span
                            title={pool?.lastError}
                            className="inline-flex items-center gap-1 rounded-[4px] bg-danger/12 px-1.5 py-0.5 font-medium text-danger"
                          >
                            常驻异常 (0/{targetConns})
                          </span>
                        ) : (
                          <span className="text-ink-3">按需建连</span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isPersistent ? (
                          <button
                            type="button"
                            onClick={() => handleTogglePersistent(ch, false)}
                            disabled={connectingId === ch.id}
                            title="关闭空闲常驻连接并立即释放 TCP 长连接"
                            className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-ok/40 bg-ok/10 px-2.5 py-1 text-xs font-medium text-ok transition-colors hover:border-danger/50 hover:bg-danger/10 hover:text-danger disabled:opacity-45"
                          >
                            <Unlink className="h-3.5 w-3.5" />
                            <span>{connectingId === ch.id ? '断开中...' : '断开常驻'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleTogglePersistent(ch, true)}
                            disabled={!isEnabled || connectingId === ch.id}
                            title={
                              !isEnabled
                                ? '通道已停用，请先启用'
                                : `立即建立 ${ch.connections ?? 2} 条常驻 TCP 长连接并保持心跳保活与 MO 上行接收`
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-line-strong bg-panel px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:border-ok hover:text-ok disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <Link2 className="h-3.5 w-3.5 text-ok" />
                            <span>{connectingId === ch.id ? '建连中...' : '常驻建连'}</span>
                          </button>
                        )}
                        <button
                          onClick={() => handleTest(ch.id)}
                          disabled={!isEnabled || testingId === ch.id}
                          title={!isEnabled ? '通道已停用，请先启用' : '测试 TCP 与协议鉴权握手（测完即断）'}
                          className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-line-strong bg-panel px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:border-brand hover:text-brand disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <Wifi className="h-3.5 w-3.5 text-brand" />
                          <span>{testingId === ch.id ? '握手中...' : '测试握手'}</span>
                        </button>
                        {testRes && (
                          <span
                            className={`inline-flex items-center gap-1 text-xs ${
                              testRes.ok ? 'text-ok' : 'text-danger'
                            }`}
                          >
                            {testRes.ok ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                            ) : (
                              <XCircle className="h-3.5 w-3.5 shrink-0" />
                            )}
                            <span className="max-w-[200px] truncate" title={testRes.message}>
                              {testRes.message}
                            </span>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-3 pl-3 pr-4">
                      <div className="ml-auto flex items-center justify-end gap-1.5">
                        {isEnabled ? (
                          <button
                            type="button"
                            onClick={() => handleToggleEnabled(ch, false)}
                            disabled={togglingId === ch.id}
                            title="停用通道并立即释放断开所有活动连接"
                            className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-line-strong bg-bench px-2.5 text-xs font-medium text-ink-2 transition-colors hover:border-danger/50 hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                          >
                            <Power className="h-3.5 w-3.5" />
                            <span>{togglingId === ch.id ? '停用中...' : '停用'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleToggleEnabled(ch, true)}
                            disabled={togglingId === ch.id}
                            title="启用通道"
                            className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-ok/40 bg-ok/10 px-2.5 text-xs font-medium text-ok transition-colors hover:bg-ok/20 disabled:opacity-50"
                          >
                            <Power className="h-3.5 w-3.5" />
                            <span>{togglingId === ch.id ? '启用中...' : '启用'}</span>
                          </button>
                        )}
                        <button
                          onClick={() => openEdit(ch)}
                          title="编辑通道"
                          className="rounded-[5px] p-1.5 text-ink-2 hover:bg-well hover:text-ink"
                        >
                          <Edit3 className="h-4 w-4" />
                        </button>
                        {!ch.isBuiltinMock ? (
                          <button
                            onClick={() => handleDelete(ch.id, ch.name)}
                            title="删除通道"
                            className="rounded-[5px] p-1.5 text-ink-2 hover:bg-danger/10 hover:text-danger"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        ) : (
                          <span className="h-7 w-7" aria-hidden="true" />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Slide-over Channel Drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]">
          <div className="flex h-full w-full max-w-lg flex-col border-l border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <h2 className="text-base font-semibold text-ink">
                {editingId ? '编辑协议通道' : '新增运营商协议通道'}
              </h2>
              <button
                onClick={() => setDrawerOpen(false)}
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div>
                <label className="mb-1 block font-medium text-ink-2">通道名称</label>
                <input
                  value={form.name ?? ''}
                  onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="例如：生产移动 CMPP 3.0 通道"
                  className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 text-sm text-ink"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-medium text-ink-2">运营商协议</label>
                  <select
                    value={form.protocol ?? 'cmpp2'}
                    onChange={(e) => {
                      const nextProto = e.target.value as ProtocolType;
                      const defaultPorts: Record<ProtocolType, number> = {
                        cmpp2: 7890,
                        cmpp3: 7891,
                        sgip12: 8801,
                        smgp3: 8890,
                        smpp34: 2775,
                        http_gw: 8088,
                      };
                      setForm((p) => ({
                        ...p,
                        protocol: nextProto,
                        port: editingId ? p.port : defaultPorts[nextProto],
                      }));
                    }}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 text-sm text-ink"
                  >
                    <option value="cmpp2">中国移动 CMPP 2.0</option>
                    <option value="cmpp3">中国移动 CMPP 3.0</option>
                    <option value="sgip12">中国联通 SGIP 1.2</option>
                    <option value="smgp3">中国电信 SMGP 3.0</option>
                    <option value="smpp34">国际通道 SMPP 3.4</option>
                    <option value="http_gw">HTTP/HTTPS 短信网关</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">默认连接数 (1-200)</label>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={form.connections ?? 2}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        connections: Math.max(1, Math.min(200, Number(e.target.value) || 1)),
                      }))
                    }
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">默认滑动窗口</label>
                  <input
                    type="number"
                    min={1}
                    max={2048}
                    value={form.windowSize ?? 64}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, windowSize: Number(e.target.value) }))
                    }
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">网关主机 Host</label>
                  <input
                    value={form.host ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, host: e.target.value }))}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">端口 Port</label>
                  <input
                    type="number"
                    value={form.port ?? 7890}
                    onChange={(e) => setForm((p) => ({ ...p, port: Number(e.target.value) }))}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">
                    账号 (SourceAddr / ClientID)
                  </label>
                  <input
                    value={form.account ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, account: e.target.value }))}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">
                    鉴权密钥 (SharedSecret)
                  </label>
                  <input
                    value={form.password ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">
                    接入码 (SrcId / SPNumber)
                  </label>
                  <input
                    value={form.spId ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, spId: e.target.value }))}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">
                    业务代码 (ServiceId)
                  </label>
                  <input
                    value={form.serviceId ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, serviceId: e.target.value }))}
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">
                    扩展码后缀 (ExtCode)
                  </label>
                  <input
                    value={form.extCode ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, extCode: e.target.value }))}
                    placeholder="例如：888（拼接在 SP 接入码后）"
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-ink-2">
                    心跳间隔 (ms)
                  </label>
                  <input
                    type="number"
                    min={3000}
                    max={120000}
                    step={1000}
                    value={form.heartbeatIntervalMs ?? 15000}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        heartbeatIntervalMs: Math.max(
                          3000,
                          Math.min(120000, Number(e.target.value) || 15000)
                        ),
                      }))
                    }
                    className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                  />
                </div>

                <div className="flex items-end pb-1.5">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={Boolean(form.autoPrefix86)}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, autoPrefix86: e.target.checked }))
                      }
                      className="rounded border-line-strong text-brand"
                    />
                    <span>被叫号码自动补全 86 前缀</span>
                  </label>
                </div>

                <div className="col-span-2 rounded-[6px] border border-line bg-bench p-3 space-y-2">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={Boolean(form.keepConnected)}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, keepConnected: e.target.checked }))
                      }
                      className="rounded border-line-strong text-brand"
                    />
                    <span>空闲常驻在线（自动建连、心跳保活并接收上行 MO）</span>
                  </label>
                  <p className="pl-5 text-[11px] leading-relaxed text-ink-3">
                    开启后未启动压测时也会自动保持 {form.connections ?? 2} 条 TCP 长连接与协议心跳，可直接接收网关主动下发的上行 MO；启动压测时由压测引擎自动接管，压测结束后自动恢复常驻。
                  </p>
                  <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs font-medium text-ink-2">
                    <input
                      type="checkbox"
                      checked={form.reconnectEnabled !== false}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, reconnectEnabled: e.target.checked }))
                      }
                      className="rounded border-line-strong text-brand"
                    />
                    <span>远端闪断自动指数退避重连</span>
                  </label>
                </div>

                {form.protocol === 'smpp34' && (
                  <div className="col-span-2">
                    <label className="mb-1 block font-medium text-ink-2">
                      SMPP System Type (可选)
                    </label>
                    <input
                      value={form.smppSystemType ?? ''}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, smppSystemType: e.target.value }))
                      }
                      placeholder="例如：EXT_SMS 或留空"
                      className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                    />
                  </div>
                )}

                {form.protocol === 'http_gw' && (
                  <>
                    <div>
                      <label className="mb-1 block font-medium text-ink-2">
                        HTTP 发送接口路径
                      </label>
                      <input
                        value={form.httpSendPath ?? '/api/sms/send'}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpSendPath: e.target.value }))
                        }
                        placeholder="/api/sms/send"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block font-medium text-ink-2">
                        HTTP 回执回调 URL (留空自动)
                      </label>
                      <input
                        value={form.httpCallbackUrl ?? ''}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpCallbackUrl: e.target.value }))
                        }
                        placeholder="留空自动启用本地回调端口"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                  </>
                )}

                {form.protocol === 'sgip12' && (
                  <>
                    <div>
                      <label className="mb-1 block font-medium text-ink-2">
                        SGIP NodeId
                      </label>
                      <input
                        type="number"
                        value={form.nodeId ?? 3000000001}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, nodeId: Number(e.target.value) }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block font-medium text-ink-2">
                        SGIP 回调监听端口
                      </label>
                      <input
                        type="number"
                        value={form.sgipCallbackPort ?? 8802}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            sgipCallbackPort: Number(e.target.value),
                          }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="mb-1 block font-medium text-ink-2">
                        SGIP 回调监听 Host
                      </label>
                      <input
                        value={form.sgipCallbackHost ?? '127.0.0.1'}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, sgipCallbackHost: e.target.value }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-line bg-bench px-5 py-3.5">
              <button
                onClick={() => setDrawerOpen(false)}
                className="rounded-[6px] border border-line-strong bg-panel px-4 py-2 text-xs font-medium text-ink-2 hover:bg-well"
              >
                取消
              </button>
              <button
                onClick={handleSave}
                className="rounded-[6px] bg-brand px-4 py-2 text-xs font-semibold text-white hover:bg-brand-hover"
              >
                保存通道
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
