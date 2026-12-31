import { SectionLinks } from '../components/SectionLinks.tsx';
import { isSmsHttp, SMS_HTTP, isLocalMock, type MockGatewayConfig } from '@sms-lab/shared';
import { integerInRange, isHost, isHttpUrl, isHttpPushUrl } from '@sms-lab/shared';
import { SecretInput } from '../components/SecretField.tsx';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { CapturedPacket, ChannelConfig, ChannelPoolStatus, ProtocolType } from '@sms-lab/shared';
import {
  CheckCircle2,
  Edit3,
  Link2,
  Plus,
  Power,
  Trash2,
  Unlink,
  Wifi,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { CloseEditDialog, EditDialog } from '../components/EditDialog.tsx';
import { HttpV3WorkbenchModal } from '../components/HttpV3WorkbenchModal.tsx';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../components/Toast.tsx';

function smsPushHint(bindHost: string | undefined, port: number, path: string) {
  if (!integerInRange(port, 1, 65535)) return '请填写有效的监听端口。';
  const host = bindHost?.trim() || '127.0.0.1';
  if (!isHost(host)) return '请填写有效的本地监听地址。';
  const url = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port + path;
  const suffix = '状态与上行共用此地址，成功返回 HTTP 200 和纯文本 0。每个通道使用独立端口，仅向可信网关开放。';
  if (!isHttpPushUrl(url)) {
    return host + ' 仅用于本地监听，不能作为网关推送目标。请在网关填写 http://<网关可达的压测端IP>:' +
      port + path + ' 。' + suffix;
  }
  const local = /^(localhost$|127\.)/i.test(host) || new URL(url).hostname === '[::1]';
  return (local ? '仅限同机推送。跨主机请改为监听压测端网卡 IP 或所有网卡，并在网关填写压测端可达 IP。同机地址为 ' :
    '请在网关配置 ') + url + ' 。' + suffix;
}

const SAMPLE_CREDENTIALS = { account: '100001', password: 'mock-secret' };
const policyNames = { latest: '最新状态', first: '首次状态', success: '成功优先', manual: '手动确认' };

const EMPTY_FORM: Partial<ChannelConfig> = {
  name: '',
  protocol: 'cmpp2',
  host: '127.0.0.1',
  port: 7890,
  account: '',
  password: '',
  spId: '',
  serviceId: '',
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

export interface ChannelDraft {
  initial: Partial<ChannelConfig>;
  form: Partial<ChannelConfig>;
  portEdited: boolean;
  saving: boolean;
}

export function hasChannelChanges(draft: ChannelDraft | null) {
  return !!draft && (Object.keys(draft.form) as Array<keyof ChannelConfig>)
    .some((key) => draft.form[key] !== draft.initial[key]);
}

export function ChannelsPage({packets,
  draft,
  setDraft,
  channels,
  mocks,
  poolStatuses = {},
  onRefresh,
}: {
  draft: ChannelDraft | null;
  setDraft: Dispatch<SetStateAction<ChannelDraft | null>>;
  packets:CapturedPacket[];channels: ChannelConfig[];
  mocks: MockGatewayConfig[];
  poolStatuses?: Record<string, ChannelPoolStatus>;
  onRefresh: () => void;
}) {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const form = draft?.form ?? EMPTY_FORM;
  const editingId = draft?.initial.id;
  const dirty = hasChannelChanges(draft);
  const example = !editingId && form.password === SAMPLE_CREDENTIALS.password &&
    form.account === SAMPLE_CREDENTIALS.account;
  const withoutSample = example ? { account: '', password: '' } : {};
  const setForm = (update: (prev: Partial<ChannelConfig>) => Partial<ChannelConfig>) => {
    setDraft((prev) => prev && !prev.saving ? { ...prev, form: update(prev.form) } : prev);
  };
  const [validation, setValidation] = useState<{ field: string; message: string }>();
  const invalid = (field: keyof ChannelConfig, message: string) => {
    setValidation({ field, message });
    const control = document.getElementById('channel-' + field);
    control?.focus({ preventScroll: true });
    control?.scrollIntoView({ block: 'center' });
  };
  const testVersions = useRef(new Map<string, number>());
  const invalidateTest = (id: string) => {
    testVersions.current.set(id, (testVersions.current.get(id) ?? 0) + 1);
    setTestResults(prev => ({ ...prev, [id]: null }));
  };
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string; time: number; revision?: string } | null>
  >({});
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [deployingHttpV3, setDeployingHttpV3] = useState(false);
  const [workbenchChannel, setWorkbenchChannel] = useState<ChannelConfig | null>(null);

  const handleDeployHttpV3Pair = async () => {
    setDeployingHttpV3(true);
    try {
      const res = await api.createHttpV3SelfTestPair();
      pushToast(
        'success',
        `HTTP V3 自测套件已就绪：挡板 ${res.stub.host}:${res.stub.port} + 客户端通道「${res.channel.name}」`
      );
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeployingHttpV3(false);
    }
  };

  const openForm = (initial: Partial<ChannelConfig>) => {
    setValidation(undefined);
    setDraft({ initial, form: initial, portEdited: Boolean(initial.id), saving: false });
  };

  const handleSave = async () => {
    if (!draft || draft.saving) return;
    if (!form.name?.trim() || !form.host?.trim()) {
      return invalid(!form.name?.trim() ? 'name' : 'host', '请填写通道名称与主机地址');
    }
    if (!form.port || !Number.isInteger(form.port) || form.port < 1 || form.port > 65535) {
      return invalid('port', '端口请输入 1 到 65535 之间的整数');
    }
    const host = form.host.trim();
    const isV3 = form.protocol === 'http_v3';
    const useHttpHost = isV3 && isHttpUrl(host) && /^https?:\/\/[^/?#]+\/?$/.test(host);
    if (!isHost(host) && !useHttpHost) {
      return invalid('host', '网关主机请填写有效的 IP 或域名，端口和接口路径需单独填写');
    }
    if (form.protocol === 'sgip12' && (!integerInRange(form.nodeId ?? -1, 0, 4294967295) ||
      !integerInRange(form.sgipCallbackPort ?? -1, 0, 65535) || !isHost(form.sgipCallbackHost?.trim() ?? ''))) {
      return invalid(!integerInRange(form.nodeId ?? -1, 0, 4294967295) ? 'nodeId' : !isHost(form.sgipCallbackHost?.trim() ?? '') ? 'sgipCallbackHost' : 'sgipCallbackPort', '请检查 SGIP 节点编号、回调主机和端口（0 到 65535）');
    }
    if (form.protocol === 'http_gw' && form.httpCallbackUrl?.trim() && !isHttpUrl(form.httpCallbackUrl.trim(), 500)) {
      return invalid('httpCallbackUrl', 'HTTP 回调地址需为有效的 http:// 或 https:// 地址');
    }
    if (isSmsHttp(form.protocol)) {
      const length = (s?: string) => new TextEncoder().encode(s ?? '').length;
      if (length(form.account?.trim()) < 2 || length(form.account) > 32) return invalid('account', '请填写 2 到 32 字节的账号');
      if (length(form.password?.trim()) < 2 || length(form.password) > 64) return invalid('password', '请填写 2 到 64 字节的密码');
      if (form.httpSendPath && !/^\/(?!\/)[\w./-]+$/.test(form.httpSendPath)) return invalid('httpSendPath', '请填写以 / 开头的提交路径');
      if (form.protocol === 'http_plain' && length(form.serviceId) > 32) return invalid('serviceId', '产品编号最多 32 字节');
    }
    if ((isV3 || isSmsHttp(form.protocol)) && (!integerInRange(form.httpCallbackPort ?? 0, 0, 65535) ||
        (form.httpCallbackHost && !isHost(form.httpCallbackHost.trim())))) {
      return invalid(form.httpCallbackHost && !isHost(form.httpCallbackHost.trim()) ? 'httpCallbackHost' : 'httpCallbackPort', '请检查 HTTP 回调主机和监听端口（0 到 65535）');
    }
    if (isV3 && form.httpV3SendMode === 'template' && !(form.httpV3TemplateCode ?? 'SMS_test').trim()) {
      return invalid('httpV3TemplateCode', '模板发送模式下请填写模板编码');
    }
    const maxConnections = form.protocol === 'http_v3' ? 2000 : 200;
    if (!form.connections || !Number.isInteger(form.connections) || form.connections < 1 || form.connections > maxConnections) {
      return invalid('connections', `当前协议的连接数需为 1 到 ${maxConnections} 之间的整数`);
    }
    if (!form.windowSize || !Number.isInteger(form.windowSize) || form.windowSize < 1 || form.windowSize > 2048) {
      return invalid('windowSize', '滑动窗口请输入 1 到 2048 之间的整数');
    }
    if (!form.protocol?.startsWith('http_') &&
      (!form.heartbeatIntervalMs || !Number.isInteger(form.heartbeatIntervalMs) ||
        form.heartbeatIntervalMs < 3000 || form.heartbeatIntervalMs > 120000)) {
      return invalid('heartbeatIntervalMs', '心跳间隔请输入 3000 到 120000 之间的整数，单位为毫秒');
    }
    const payload = {
      ...form, name: form.name.trim(), host, httpCallbackUrl: form.httpCallbackUrl?.trim(),
      sgipCallbackHost: form.sgipCallbackHost?.trim(), httpCallbackHost: form.httpCallbackHost?.trim(),
    };
    setDraft({ ...draft, saving: true });
    try {
      if (editingId) {
        await api.updateChannel(editingId, payload);
        pushToast('success', `已更新通道「${form.name}」`);
      } else {
        await api.createChannel(payload);
        pushToast('success', `已新增通道「${form.name}」`);
      }
      if (editingId) invalidateTest(editingId);
      clearFilters();
      setDraft(null);
      onRefresh();
    } catch (err) {
      setDraft(draft);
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
      invalidateTest(ch.id);
      if (!nextEnabled) {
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

  const inspectChannel = async (channel: ChannelConfig) => {
    const { id, updatedAt } = channel;
    const version = (testVersions.current.get(id) ?? 0) + 1;
    testVersions.current.set(id, version);
    const response = await api.testChannel(id).catch((err: unknown) => ({
      ok: false, message: err instanceof Error ? err.message : String(err),
    }));
    if (testVersions.current.get(id) !== version) return null;
    const result = { ...response, time: Date.now(), revision: updatedAt };
    setTestResults(prev => ({ ...prev, [id]: result }));
    return result;
  };

  const handleTest = async (channel: ChannelConfig) => {
    setTestingId(channel.id);
    try {
      const result = await inspectChannel(channel);
      if (result) pushToast(result.ok ? 'success' : 'error', result.message);
    } finally {
      setTestingId(null);
    }
  };

  const inspectMany = async (enabledChannels:ChannelConfig[]) => {
    if (enabledChannels.length === 0) {
      pushToast('info', '当前没有已启用的通道可供巡检');
      return;
    }
    setTestingAll(true);
    try {
      const entries = await Promise.all(enabledChannels.map(inspectChannel));
      if (entries.some(r => !r)) {
        pushToast('info', '检测期间通道配置已变更，已忽略旧结果，请重新检测');
        return;
      }
      const okCount = entries.filter(r => r?.ok).length;
      pushToast(
        okCount === entries.length ? 'success' : 'info',
        `巡检完成：${okCount}/${entries.length} 条启用通道握手成功`
      );
    } finally {
      setTestingAll(false);
    }
  };

  const [search, setSearch] = useState('');
  const [protocol, setProtocol] = useState('');
  const [scope, setScope] = useState('');
  const [policy, setPolicy] = useState('');
  const clearFilters = () => {
    setSearch('');
    setScope('');
    setProtocol('');
    setPolicy('');
    setGroup('');
  };
  const [checked, select] = useState<string[]>([]);
  const [detail, showDetail] = useState('');
  const [group, setGroup] = useState('');
  const [groups, saveGroups] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem('channel-groups') || '{}') ?? {};
    } catch {
      return {};
    }
  });
  const [sort, order] = useState('');
  const [hidden, hide] = useState<number[]>([]);
  const [dense, compact] = useState(false);
  const [width, resize] = useState(0);
  const visibleChannels = channels
    .filter(
      (ch) =>
        (!group || groups[ch.id] === group) &&
        (!protocol || ch.protocol === protocol) &&
        (!scope || (scope === 'enabled' ? ch.enabled !== false : ch.enabled === false)) &&
        (!policy || (ch.receiptPolicy ?? 'latest') === policy) &&
        [ch.id, ch.name, ch.host + ':' + ch.port, ch.account]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase())
    )
    .sort((a, b) =>
      sort === 'name'
        ? a.name.localeCompare(b.name, 'zh')
        : sort === 'protocol'
          ? a.protocol.localeCompare(b.protocol)
          : sort === 'port'
            ? a.port - b.port
            : 0
    );
  const enabledCount = channels.filter((c) => c.enabled !== false).length;
  const selected = visibleChannels.filter((c) => checked.includes(c.id));
  const inspectScope = (scope: ChannelConfig[]) => {
    const enabled = scope.filter((c) => c.enabled !== false);
    if (enabled.every((c) => isLocalMock(c, mocks))) return inspectMany(enabled);
    confirm({
      title: '确认握手巡检',
      detail: '包含外部连接，共 ' + enabled.length + ' 条启用通道。' + enabled.map((c) => c.name).join('、'),
      accept: '开始巡检',
      run: () => inspectMany(enabled),
    });
  };
  const runBulk = (op: string) => {
    const items = selected.filter((c) => (op === '启用' ? c.enabled === false : c.enabled !== false));
    if (!items.length) return pushToast('info', '没有符合条件的通道');
    confirm({
      title: '批量' + op,
      detail:
        items.map((c) => c.name).join('、') +
        ' 共 ' +
        items.length +
        ' 条。停用可能中断压测，建连会访问对应网关。',
      accept: '确认' + op,
      run: async () => {
        let ok = 0;
        for (const ch of items)
          try {
            const st = op === '建连' ? (await api.connectChannel(ch.id)).poolStatus : null;
            if (op === '建连' && st?.state !== 'connected') continue;
            if (op === '断连') await api.disconnectChannel(ch.id);
            if (op === '启用' || op === '停用') await api.setChannelEnabled(ch.id, op === '启用');
            invalidateTest(ch.id);
            ok++;
          } catch {
            /* report aggregate without dropping remaining targets */
          }
        select([]);
        onRefresh();
        pushToast(
          ok === items.length ? 'success' : 'error',
          op + '成功 ' + ok + '/' + items.length + '，请核对连接状态'
        );
      },
    });
  };
  const totalPersistentOnline = Object.values(poolStatuses).reduce(
    (sum, s) => sum + (s.connectedConnections || 0),
    0
  );

  const cmppCount = channels.filter(
    (c) => c.protocol === 'cmpp2' || c.protocol === 'cmpp3'
  ).length;
  const sgipCount = channels.filter((c) => c.protocol === 'sgip12').length;
  const smgpCount = channels.filter((c) => c.protocol === 'smgp3').length;
  const httpAndIntlCount = channels.filter(
    (c) => c.protocol.startsWith('http_') || c.protocol === 'smpp34'
  ).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-base font-semibold text-ink">运营商通道管理</h1>
          <p className="text-xs text-ink-3">
            管理内置 Mock 通道或外部真实网关通道，支持并发握手巡检、常驻长连接保活与 HTTP V3 客户联调
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleDeployHttpV3Pair}
            disabled={deployingHttpV3}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[#0891B2]/40 bg-[#0891B2]/10 px-3.5 text-xs font-medium text-[#0891B2] transition-colors hover:bg-[#0891B2]/20 disabled:opacity-50"
            title="一键创建并启动本机 HTTP V3 服务端挡板 (:8089) 与配套压测客户端通道，零配置开始自测压测"
          >
            <Zap className="h-3.5 w-3.5" />
            <span>{deployingHttpV3 ? '部署中...' : '一键部署 HTTP V3 自测套件'}</span>
          </button>
          <button
            onClick={()=>inspectScope(channels)}
            disabled={testingAll || !enabledCount}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-line-strong bg-panel px-3.5 text-xs font-medium text-ink transition-colors hover:border-brand hover:text-brand disabled:opacity-50"
          >
            <Wifi className="h-3.5 w-3.5 text-brand" />
            <span>{testingAll ? '巡检中...' : '全部握手巡检'}</span>
          </button>
          <button
            onClick={() => openForm(EMPTY_FORM)}
            className="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-brand px-4 text-xs font-semibold text-white transition-colors hover:bg-brand-hover"
          >
            <Plus className="h-4 w-4" />
            <span>新增外部通道</span>
          </button>
        </div>
      </div>

      {/* Complete 6-Slot Carrier Summary Strip */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[10px] border border-line bg-line shadow-panel sm:grid-cols-3 lg:grid-cols-6">
        <div className="flex items-center justify-between bg-panel px-4 py-3 text-xs">
          <span className="text-ink-3">启用 / 总通道</span>
          <span className="text-sm font-semibold text-ink tabular-nums">
            <span className="text-ok">{enabledCount}</span> / {channels.length}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-3 text-xs">
          <span className="text-ink-3">常驻在线连接</span>
          <span className="text-sm font-semibold text-ok tabular-nums">
            {totalPersistentOnline}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-3 text-xs">
          <span className="text-ink-3">中国移动 CMPP</span>
          <span className="text-sm font-semibold text-[#0284C7] tabular-nums">
            {cmppCount}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-3 text-xs">
          <span className="text-ink-3">中国联通 SGIP</span>
          <span className="text-sm font-semibold text-[#E11D48] tabular-nums">
            {sgipCount}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-3 text-xs">
          <span className="text-ink-3">中国电信 SMGP</span>
          <span className="text-sm font-semibold text-[#059669] tabular-nums">
            {smgpCount}
          </span>
        </div>
        <div className="flex items-center justify-between bg-panel px-4 py-3 text-xs">
          <span className="text-ink-3">HTTP / 国际</span>
          <span className="text-sm font-semibold text-[#0891B2] tabular-nums">
            {httpAndIntlCount}
          </span>
        </div>
      </div>

      {/* Structured Channel Ledger Table */}
      <section className="overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
        <div className="ledger-filters">
          <input className="work-input" type="search" aria-label="搜索通道" value={search}
            onChange={e => setSearch(e.target.value)} placeholder="搜索通道名称、ID、网关或账号" />
          <select className="work-input" aria-label="按协议筛选通道" value={protocol} onChange={e => setProtocol(e.target.value)}>
            <option value="">全部协议</option>
            {[...new Set(channels.map(ch => ch.protocol))].map(id =>
              <option key={id} value={id}>{PROTOCOL_META[id].label}</option>)}
          </select>
          <select className="work-input" aria-label="按启停筛选通道" value={scope} onChange={e => setScope(e.target.value)}>
            <option value="">全部状态</option><option value="enabled">已启用</option><option value="disabled">已停用</option>
          </select>
          <select className="work-input" aria-label="按回执策略筛选通道" value={policy} onChange={e => setPolicy(e.target.value)}>
            <option value="">全部回执策略</option>
            {Object.entries(policyNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <div className="flex items-center justify-between gap-3 text-xs">
            <button className="text-brand disabled:text-ink-3" disabled={!search && !scope && !protocol && !policy && !group} onClick={clearFilters}>重置</button>
            <span role="status">{visibleChannels.length} / {channels.length} 条</span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 p-3 text-xs items-center">
          <select aria-label="通道分组" className="work-input" value={group} onChange={e=>setGroup(e.target.value)}><option value="">全部分组</option>{[...new Set(Object.values(groups))].filter(Boolean).map(g=><option key={g}>{g}</option>)}</select>
          <button className="work-action" disabled={testingAll||!visibleChannels.some(c=>c.enabled!==false)} onClick={()=>inspectScope(visibleChannels)}>巡检筛选结果</button>
          <button className="work-action" disabled={testingAll||!selected.some(c=>c.enabled!==false)} onClick={()=>inspectScope(selected)}>巡检勾选通道</button>
          {selected.length>0&&<><span>当前列表已选 {selected.length}</span>{['启用','停用','建连','断连'].map(o=><button key={o} className="work-action" onClick={()=>runBulk(o)}>批量{o}</button>)}<button className="work-action" onClick={()=>select([])}>取消选择</button></>}
<details><summary>表格设置</summary>
<div className="flex flex-wrap gap-2 py-2">
<select aria-label="通道排序" className="work-input" value={sort} onChange={e=>order(e.target.value)}><option value="">默认顺序</option><option value="name">名称</option><option value="protocol">协议</option><option value="port">端口</option></select>
{['地址','账号','窗口','连接'].map((n,i)=><label key={i}><input type="checkbox" checked={!hidden.includes(i+3)} onChange={e=>hide(e.target.checked?hidden.filter(j=>j!==i+3):[...hidden,i+3])}/>{n}</label>)}
<label><input type="checkbox" checked={dense} onChange={e=>compact(e.target.checked)}/> 紧凑</label>
<label>名称列宽 <input type="range" min={0} max={400} value={width} onChange={e=>resize(Number(e.target.value))}/></label></div></details>
        </div>
        <div className="channel-scroll overflow-x-auto">
          <table data-hide={hidden.join(" ")} data-dense={dense} className="channel-table w-full text-left text-[13px]">
            <thead>
              <tr className="border-b border-line bg-bench text-xs text-ink-2">
                <th className="whitespace-nowrap py-2.5 pl-4 pr-3 font-medium">协议</th>
                <th style={{minWidth:width}} className="px-3 py-2.5 font-medium">通道名称</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">网关地址</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">账号 / 接入码</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">连接 / 窗口</th>
                <th className="px-3 py-2.5 font-medium">常驻连接 / 握手检测</th>
                <th className="whitespace-nowrap py-2.5 pl-3 pr-4 text-right font-medium">启停与操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {visibleChannels.map((ch) => {
                const result = testResults[ch.id];
                const testRes = result?.revision === ch.updatedAt ? result : null;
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
                <input type="checkbox" aria-label={'勾选通道 '+ch.name} checked={checked.includes(ch.id)} onChange={e=>select(e.target.checked?[...checked,ch.id]:checked.filter(k=>k!==ch.id))}/>                       <ProtocolBadge protocol={ch.protocol} showCarrier />
                      <div className="mt-1 text-xs text-ink-2">回执 · {policyNames[ch.receiptPolicy ?? 'latest']}</div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-all font-medium text-ink">{ch.name}</span>
                        {!isEnabled && (
                          <span className="shrink-0 rounded-[4px] bg-well px-1.5 py-0.5 text-xs font-medium text-ink-3">
                            已停用
                          </span>
                        )}
                        {(!ch.isBuiltinMock || (isEnabled && !isLocalMock(ch, mocks))) && (
                          <span className="shrink-0 rounded-[4px] bg-brand/10 px-1.5 py-0.5 text-xs font-medium text-brand">
                            {ch.isBuiltinMock ? '未匹配本机挡板' : '外部网关'}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs text-ink-3 tabular-nums">
                        {ch.protocol === 'sgip12'
                          ? `业务 ${ch.serviceId} · Node ${ch.nodeId} · 回调 ${ch.sgipCallbackHost}:${ch.sgipCallbackPort}`
                          : `业务代码 ${ch.serviceId} · 心跳 ${Math.round(ch.heartbeatIntervalMs / 1000)}s`}
                      </div>
                    <div className="flex flex-wrap gap-2 text-xs text-brand">
                      <button onClick={()=>showDetail(detail===ch.id?'':ch.id)}>运行详情</button>
                      <button onClick={()=>openForm({...ch,name:ch.name+' 副本',id:undefined,isBuiltinMock:false,password:'',httpAllowInsecureTls:false,httpV3BizProperties:'',httpSendPath:ch.httpSendPath?.split(/[?#]/)[0],httpBasePath:ch.httpBasePath?.split(/[?#]/)[0],keepConnected:false,httpCallbackPort:0,httpCallbackUrl:'',httpMoCallbackUrl:'',createdAt:undefined,updatedAt:undefined})}>复制通道</button>
                      {groups[ch.id]&&<span>{groups[ch.id]}</span>}
                    </div>
                    {detail===ch.id&&<div className="bg-bench p-2 break-all text-xs whitespace-normal">
                     {connectedConns}/{targetConns} · {poolState} · {pool?.updatedAt?new Date(pool.updatedAt).toLocaleString():'暂无状态'}
                     <p>{pool?.lastError||'无连接异常'} · 回调端口 {ch.httpCallbackPort||'未固定'}</p>
<p>本次抓包缓存内最近记录</p>
{([['连接',/AUTH|CONNECT|BIND|LOGIN/i],['提交',/SUBMIT|SMS_SEND/i],['状态',/REPORT|STATUS|_DR/i],['上行',/\bMO\b|_MO/i]] as const).map(([label,re])=>{
 const latest=packets.filter(p=>p.channelId===ch.id&&re.test(p.commandName)).map(p=>Date.parse(p.timestamp)).filter(Number.isFinite);
 return <p key={label}>{label} · {latest.length?new Date(Math.max(...latest)).toLocaleString():'无样本'}</p>
})}
<button type="button" className="work-action" onClick={async()=>{try{await navigator.clipboard.writeText(ch.id);pushToast('success','已复制通道 ID')}catch{pushToast('error','复制失败')}}}>复制通道 ID</button>
                     <label>本机分组<input className="work-input w-full" maxLength={24} value={groups[ch.id]||''} onChange={e=>{const next={...groups,[ch.id]:e.target.value};saveGroups(next);try{localStorage.setItem('channel-groups',JSON.stringify(next))}catch{pushToast('info','当前浏览器无法保存分组')}}}/></label>
                    </div>}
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
                    <td className="px-3 py-3 align-middle">
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                          {isPersistent ? (
                            <button
                              type="button"
                              onClick={() => handleTogglePersistent(ch, false)}
                              disabled={connectingId === ch.id}
                              title="关闭空闲常驻连接并立即释放 TCP 长连接"
                              className="inline-flex h-7 w-[88px] shrink-0 items-center justify-center gap-1 rounded-[5px] border border-ok/40 bg-ok/10 text-xs font-medium text-ok transition-colors hover:border-danger/50 hover:bg-danger/10 hover:text-danger disabled:opacity-45"
                            >
                              <Unlink className="h-3.5 w-3.5" />
                              <span>{connectingId === ch.id ? '断开中' : '断开常驻'}</span>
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
                              className="inline-flex h-7 w-[88px] shrink-0 items-center justify-center gap-1 rounded-[5px] border border-line-strong bg-panel text-xs font-medium text-ink transition-colors hover:border-ok hover:text-ok disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              <Link2 className="h-3.5 w-3.5 text-[var(--signal-ok)]" />
                              <span>{connectingId === ch.id ? '建连中' : '常驻建连'}</span>
                            </button>
                          )}
                          <button
                            onClick={() => handleTest(ch)}
                            disabled={!isEnabled || testingId === ch.id}
                            title={!isEnabled ? '通道已停用，请先启用' : '测试 TCP 与协议鉴权握手（测完即断）'}
                            className="inline-flex h-7 w-[88px] shrink-0 items-center justify-center gap-1 rounded-[5px] border border-line-strong bg-panel text-xs font-medium text-ink transition-colors hover:border-brand hover:text-brand disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <Wifi className="h-3.5 w-3.5 text-brand" />
                            <span>{testingId === ch.id ? '握手中' : '测试握手'}</span>
                          </button>
                          {ch.protocol === 'http_v3' && (
                            <button
                              type="button"
                              onClick={() => setWorkbenchChannel(ch)}
                              title="打开 HTTP V3 客户联调工作台：一键签名探测、curl 生成、模板拉取、幂等测试与常驻回调接收器"
                              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[5px] border border-[#0891B2]/50 bg-[#0891B2]/10 px-2.5 text-xs font-medium text-[#0891B2] transition-colors hover:bg-[#0891B2]/20"
                            >
                              <Wrench className="h-3.5 w-3.5" />
                              <span>V3 联调台</span>
                            </button>
                          )}
                        </div>
                        {isEnabled && result !== undefined && !testRes && <span className="text-xs text-ink-3">配置已变更，待复测</span>}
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
                            <span className="max-w-[240px] truncate" title={testRes.message}>
                              {testRes.message}
                            </span>
                            <time className="text-ink-3">{new Date(testRes.time).toLocaleTimeString()}</time>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-3 pl-3 pr-4 align-middle">
                      <div className="ml-auto flex items-center justify-end gap-1.5">
                        {isEnabled ? (
                          <button
                            type="button"
                            onClick={() => handleToggleEnabled(ch, false)}
                            disabled={togglingId === ch.id}
                            title="停用通道并立即释放断开所有活动连接"
                            className="inline-flex h-7 w-[64px] items-center justify-center gap-1 rounded-[5px] border border-line-strong bg-bench text-xs font-medium text-ink-2 transition-colors hover:border-danger/50 hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                          >
                            <Power className="h-3.5 w-3.5" />
                            <span>{togglingId === ch.id ? '...' : '停用'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleToggleEnabled(ch, true)}
                            disabled={togglingId === ch.id}
                            title="启用通道"
                            className="inline-flex h-7 w-[64px] items-center justify-center gap-1 rounded-[5px] border border-ok/40 bg-ok/10 text-xs font-medium text-ok transition-colors hover:bg-ok/20 disabled:opacity-50"
                          >
                            <Power className="h-3.5 w-3.5" />
                            <span>{togglingId === ch.id ? '...' : '启用'}</span>
                          </button>
                        )}
                        <button
                          onClick={() => openForm(ch)}
                          title="编辑通道"
                          className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-ink-2 transition-colors hover:bg-well hover:text-ink"
                        >
                          <Edit3 className="h-4 w-4" />
                        </button>
                        {!ch.isBuiltinMock ? (
                          <button
                            onClick={() => confirm({
                              title: '删除通道',
                              detail: `将删除「${ch.name}」并断开连接，可能中断正在使用该通道的任务。此操作无法撤销。`,
                              accept: '确认删除',
                              run: () => handleDelete(ch.id, ch.name),
                            })}
                            title="删除通道"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-ink-2 transition-colors hover:bg-danger/10 hover:text-danger"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        ) : (
                          <span className="inline-block h-7 w-7" aria-hidden="true" />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!visibleChannels.length && <div className="p-6 text-center text-sm text-ink-2">
            {channels.length ? <>没有匹配的通道 <button className="text-brand" onClick={clearFilters}>清除筛选</button></> : '暂无通道'}
          </div>}
        </div>
      </section>

      {/* Slide-over Channel Drawer (Protocol-Aware Sectioned Form) */}
      {draft && (() => {
        const isHttpProto = form.protocol?.startsWith('http_');
        return (
        <EditDialog
          drawer
          label={editingId ? '编辑协议通道' : '新增运营商协议通道'}
          onClose={() => setDraft(null)}
          dirty={dirty}
          busy={draft.saving}
        >
          <div className="flex h-full w-full max-w-2xl flex-col border-l border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line bg-bench px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-ink">
                  {editingId ? '编辑协议通道' : '新增运营商协议通道'}
                </h2>
                <p className="mt-0.5 text-xs text-ink-3">
                  {dirty ? '更改尚未保存，关闭前需要确认' : '切换协议时会保留手动填写的端口'}
                </p>
              </div>
              <CloseEditDialog
                disabled={draft.saving}
                aria-label="关闭通道编辑抽屉"
                className="rounded-[6px] p-1.5 text-ink-3 transition-colors hover:bg-well hover:text-ink"
              >
                <X className="h-5 w-5" />
              </CloseEditDialog>
            </div>

            <SectionLinks label="通道编辑分区" items={[
              ['channel-endpoint', '基本信息'], ['channel-receipt-policy', '回执策略'],
              ['channel-credentials', '鉴权信息'],
              (!!isHttpProto || form.protocol === 'sgip12' || form.protocol === 'smpp34') && ['channel-options', '协议参数'],
              !isHttpProto && ['channel-heartbeat', '长连接'],
            ]} />
            <fieldset onChangeCapture={() => setValidation(undefined)} disabled={draft.saving} className="min-w-0 flex-1 space-y-5 overflow-y-auto p-5 text-xs">
              {/* Section 1: Endpoint & Concurrency */}
              <div className="space-y-3">
                <div id="channel-endpoint" tabIndex={-1} className="border-b border-line pb-1.5 text-xs font-semibold text-ink">
                  基础端点与并发
                </div>
                <div>
                  <label htmlFor="channel-name" className="mb-1 block font-medium text-ink-2">通道名称</label>
                  <input
                    id="channel-name"
                    aria-invalid={validation?.field === 'name'}
                    aria-describedby={validation?.field === 'name' ? 'channel-error' : undefined}
                    value={form.name ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                    placeholder="例如：生产移动 CMPP 3.0 通道"
                    className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 text-sm text-ink focus:border-brand focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="col-span-2">
                    <label htmlFor="channel-protocol" className="mb-1 block font-medium text-ink-2">运营商协议</label>
                    <select
                      id="channel-protocol"
                      value={form.protocol ?? 'cmpp2'}
                      onChange={(e) => {
                        const nextProto = e.target.value as ProtocolType;
                        const defaultPorts: Record<ProtocolType, number> = {
                          cmpp2: 7890,
                          cmpp3: 7891,
                          sgip12: 8801,
                          smgp3: 8890,
                          smpp34: 2775,
                          http_plain: SMS_HTTP.http_plain.port,
                          http_techown: SMS_HTTP.http_techown.port,
                          http_gw: 8088,
                          http_v3: 8089,
                        };
                        setForm((p) => {
                          return {
                            ...p,
                            ...withoutSample,
                            protocol: nextProto,
                            ...(isSmsHttp(nextProto) || isSmsHttp(p.protocol) ? {
                              httpSendPath: isSmsHttp(nextProto) ? SMS_HTTP[nextProto].path : undefined,
                              httpCallbackHost: '127.0.0.1', httpCallbackPort: 0, keepConnected: false,
                            } : {}),
                            port: draft.portEdited ? p.port : defaultPorts[nextProto],
                            ...(nextProto === 'http_v3' && !editingId
                              ? {
                                  httpV3SendMode: p.httpV3SendMode ?? 'personality',
                                  httpV3TemplateCode: p.httpV3TemplateCode ?? 'SMS_test',
                                  httpV3TemplateParamKey: p.httpV3TemplateParamKey ?? 'custmized',
                                  httpV3SignFormat: p.httpV3SignFormat ?? 'hex',
                                }
                              : {}),
                          };
                        });
                      }}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 text-sm text-ink focus:border-brand focus:outline-none"
                    >
                      <option value="cmpp2">中国移动 CMPP 2.0</option>
                      <option value="cmpp3">中国移动 CMPP 3.0</option>
                      <option value="sgip12">中国联通 SGIP 1.2</option>
                      <option value="smgp3">中国电信 SMGP 3.0</option>
                      <option value="smpp34">国际通道 SMPP 3.4</option>
                      <option value="http_plain">HTTP Plain</option>
                      <option value="http_techown">HTTP Techown</option>
                      <option value="http_gw">HTTP/HTTPS 短信网关</option>
                      <option value="http_v3">HTTP V3 (新短信平台 /inter/sms/V3)</option>
                    </select>
                  </div>

                  <div className="col-span-2 space-y-2 rounded-md border border-line p-3">
                    <label htmlFor="channel-receipt-policy" className="block font-medium text-ink-2">回执覆盖策略</label>
                    <select id="channel-receipt-policy" className="h-9 w-full rounded-md border border-line-strong bg-panel px-2 text-ink"
                      value={form.receiptPolicy ?? 'latest'}
                      onChange={e => setForm(p => ({ ...p, receiptPolicy: e.target.value as ChannelConfig['receiptPolicy'] }))}>
                      <option value="latest">最新状态为准（默认）</option>
                      <option value="first">首次状态为准</option>
                      <option value="success">成功状态优先</option>
                      <option value="manual">手动确认覆盖</option>
                    </select>
                    <p className="text-xs leading-5 text-ink-3">{({
                      latest: '新状态会修正当前任务和历史报告，重复回执不会重复计费。',
                      first: '保留首条状态，后续不同状态仅记录冲突。',
                      success: '允许失败修正为成功，送达后不再回退。',
                      manual: '在历史报告的状态报告收件箱中筛选「待确认」，决定是否采用新状态。',
                    })[form.receiptPolicy ?? 'latest']}</p>
                    {(form.receiptPolicy ?? 'latest') !== 'first' && <label className="flex items-start gap-2 text-xs leading-5">
                      <input type="checkbox" className="mt-1" checked={form.receiptTimeOrder ?? true}
                        onChange={e => setForm(p => ({ ...p, receiptTimeOrder: e.target.checked }))} />
                      优先按报告时间排序，防止旧状态回退。时间相同或无法识别时按接收顺序处理。
                    </label>}
                  </div>

                  <div>
                    <label htmlFor="channel-host" className="mb-1 block font-medium text-ink-2">网关主机 Host</label>
                    <input
                      id="channel-host"
                      aria-invalid={validation?.field === 'host'}
                      aria-describedby={validation?.field === 'host' ? 'channel-error' : undefined}
                      value={form.host ?? ''}
                      onChange={(e) => setForm((p) => ({ ...p, ...withoutSample, host: e.target.value }))}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm focus:border-brand focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="channel-port" className="mb-1 block font-medium text-ink-2">端口 Port</label>
                    <input
                      id="channel-port"
                      type="number"
                      min={1}
                      max={65535}
                      aria-invalid={validation?.field === 'port'}
                      aria-describedby={validation?.field === 'port' ? 'channel-error' : undefined}
                      value={form.port ?? ''}
                      onChange={(e) => {
                        const port = e.target.value === '' ? undefined : Number(e.target.value);
                        setDraft({ ...draft, portEdited: true, form: { ...form, ...withoutSample, port } });
                      }}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="channel-connections" className="mb-1 block font-medium text-ink-2">
                      {form.protocol === 'http_v3' ? '最大并发连接数 (1-2000)' : '默认连接数 (1-200)'}
                    </label>
                    <input
                      id="channel-connections"
                      type="number"
                      min={1}
                      max={form.protocol === 'http_v3' ? 2000 : 200}
                      aria-invalid={validation?.field === 'connections'}
                      aria-describedby={validation?.field === 'connections' ? 'channel-error' : undefined}
                      value={form.connections ?? ''}
                      onChange={(e) => {
                        const connections = e.target.value === '' ? undefined : Number(e.target.value);
                        setForm((p) => ({ ...p, connections }));
                      }}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                    />
                    {form.protocol === 'http_v3' && (
                      <p className="mt-1 text-[11px] text-ink-3">
                        HTTP/1.1 Keep-Alive 并发 Socket 池上限；公网 20–50ms RTT 冲刺 30,000 SMS/s 建议 200–1500
                      </p>
                    )}
                  </div>

                  <div>
                    <label htmlFor="channel-windowSize" className="mb-1 block font-medium text-ink-2">默认滑动窗口</label>
                    <input
                      id="channel-windowSize"
                      type="number"
                      min={1}
                      max={2048}
                      aria-invalid={validation?.field === 'windowSize'}
                      aria-describedby={validation?.field === 'windowSize' ? 'channel-error' : undefined}
                      value={form.windowSize ?? ''}
                      onChange={(e) => {
                        const windowSize = e.target.value === '' ? undefined : Number(e.target.value);
                        setForm((p) => ({ ...p, windowSize }));
                      }}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: Credentials & Routing */}
              <div className="space-y-3">
                <div id="channel-credentials" tabIndex={-1} className="border-b border-line pb-1.5 text-xs font-semibold text-ink">
                  鉴权与扩展码
                </div>
                {!editingId && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-ink-2">
                    <span>{example ? '已使用模拟凭据，变更协议或地址时将自动清除。' :
                      form.protocol === 'http_v3' ? '联调时请填写平台分配的 appKey 与 appSecret。' :
                      isSmsHttp(form.protocol) ? '填写账号和密码。握手只探测路径，首次提交时验证凭据。' :
                      '请填写网关分配的账号和密钥，仅免鉴权网关可留空。'}</span>
                    {!form.password && !form.account && ['localhost', '127.0.0.1', '::1'].includes(form.host ?? '') && (
                      <button type="button" className="text-brand" onClick={() =>
                        setForm(p => ({ ...p, ...SAMPLE_CREDENTIALS }))}>按模拟示例填充</button>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="channel-account" className="mb-1 block font-medium text-ink-2">
                      {form.protocol === 'http_v3'
                        ? 'appKey (公钥)'
                        : form.protocol === 'http_plain' ? '账号 (acctno)' : form.protocol === 'http_techown' ? '账号 (un)' : '账号 (SourceAddr / ClientID)'}
                    </label>
                    <input
                      id="channel-account"
                      value={form.account ?? ''}
                      onChange={(e) => setForm((p) => ({ ...p, account: e.target.value }))}
                      placeholder={form.protocol === 'http_v3' ? '如 100001 或客户分配 appKey' : undefined}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm focus:border-brand focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="channel-password" className="mb-1 block font-medium text-ink-2">
                      {form.protocol === 'http_v3'
                        ? 'appSecret (HMAC-SHA1 密钥)'
                        : form.protocol === 'http_plain' ? '密码 (passwd)' : form.protocol === 'http_techown' ? '密码 (pw)' : '鉴权密钥 (SharedSecret)'}
                    </label>
                    <SecretInput
                      id="channel-password"
                      label="通道鉴权密钥"
                      value={form.password ?? ''}
                      onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
                      placeholder={form.protocol === 'http_v3' ? '客户分配 appSecret' : isSmsHttp(form.protocol) ? '填写平台密码' : '按网关要求填写，无需鉴权时留空'}
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm focus:border-brand focus:outline-none"
                    />
                  </div>

                  {!isHttpProto && (
                    <>
                      <div>
                        <label htmlFor="channel-spId" className="mb-1 block font-medium text-ink-2">
                          接入码 (SrcId / SPNumber)
                        </label>
                        <input
                          id="channel-spId"
                          value={form.spId ?? ''}
                          onChange={(e) => setForm((p) => ({ ...p, spId: e.target.value }))}
                          className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm focus:border-brand focus:outline-none"
                        />
                      </div>

                      <div>
                        <label htmlFor="channel-serviceId" className="mb-1 block font-medium text-ink-2">
                          业务代码 (ServiceId)
                        </label>
                        <input
                          id="channel-serviceId"
                          value={form.serviceId ?? ''}
                          onChange={(e) => setForm((p) => ({ ...p, serviceId: e.target.value }))}
                          className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm focus:border-brand focus:outline-none"
                        />
                      </div>
                    </>
                  )}

                  <div className={isHttpProto ? 'col-span-2' : ''}>
                    <label htmlFor="channel-extCode" className="mb-1 block font-medium text-ink-2">
                      扩展码后缀 (ExtCode)
                    </label>
                    <input
                      id="channel-extCode"
                      value={form.extCode ?? ''}
                      onChange={(e) => setForm((p) => ({ ...p, extCode: e.target.value }))}
                      placeholder="例如：888（可选扩展码）"
                      className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm focus:border-brand focus:outline-none"
                    />
                  </div>

                  {!isHttpProto && (
                    <div className="flex items-end pb-1.5">
                      <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
                        <input
                          type="checkbox"
                          checked={Boolean(form.autoPrefix86)}
                          onChange={(e) =>
                            setForm((p) => ({ ...p, autoPrefix86: e.target.checked }))
                          }
                          className="rounded border-line-strong accent-brand"
                        />
                        <span>被叫号码自动补全 86 前缀</span>
                      </label>
                    </div>
                  )}
                </div>
              </div>

              {/* Section 3: Protocol-Specific Parameters */}
              {(isHttpProto ||
                form.protocol === 'sgip12' ||
                form.protocol === 'smpp34') && (
                <div className="space-y-3">
                  <div id="channel-options" tabIndex={-1} className="border-b border-line pb-1.5 text-xs font-semibold text-ink">
                    协议专属参数
                  </div>
                  <div className="grid grid-cols-2 gap-3">

                {form.protocol === 'smpp34' && (
                  <div className="col-span-2">
                    <label htmlFor="channel-smppSystemType" className="mb-1 block font-medium text-ink-2">
                      SMPP System Type (可选)
                    </label>
                    <input
                      id="channel-smppSystemType"
                      value={form.smppSystemType ?? ''}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, smppSystemType: e.target.value }))
                      }
                      placeholder="例如：EXT_SMS 或留空"
                      className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                    />
                  </div>
                )}

                {isSmsHttp(form.protocol) && (
                  <div className="col-span-2 space-y-3">
                    <label className="block text-ink-2" htmlFor="channel-httpSendPath">短信提交路径</label>
                    <input id="channel-httpSendPath" className="h-9 w-full rounded-md border border-line-strong bg-panel px-3 font-mono"
                      value={form.httpSendPath ?? ''} placeholder={SMS_HTTP[form.protocol].path}
                      onChange={e => setForm(p => ({ ...p, httpSendPath: e.target.value }))} />
                    {form.protocol === 'http_plain' ? (
                      <div className="space-y-1.5">
                        <p className="text-ink-3">表单使用 /plain/SmsMt.php，JSON 使用 /plain/SmsJson.php。</p>
                        <label htmlFor="channel-serviceId" className="block text-ink-2">产品编号 (product，可选)</label>
                        <input id="channel-serviceId" className="h-9 w-full rounded-md border border-line-strong bg-panel px-3"
                          value={form.serviceId ?? ''} onChange={e => setForm(p => ({ ...p, serviceId: e.target.value }))} />
                      </div>
                    ) : form.httpCallbackPort ? (
                      <p className="text-ink-2">推送的上行 sm 在 dc=8 时自动按 UTF-16BE 十六进制解码。</p>
                    ) : (
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={!!form.httpTechownMoHex}
                          onChange={e => setForm(p => ({ ...p, httpTechownMoHex: e.target.checked }))} />
                        拉取时将上行 sm 按 UTF-16BE 十六进制解码（默认 UTF-8 文本）
                      </label>
                    )}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="space-y-1 text-ink-2">接收方式
                        <select aria-label="接收方式" className="h-9 w-full rounded-md border border-line-strong bg-panel px-2"
                          value={form.httpCallbackPort ? 'push' : 'poll'}
                          onChange={e => setForm(p => ({ ...p, httpCallbackPort: e.target.value === 'push'
                            ? (p.protocol === 'http_plain' ? 18090 : 18091) : 0 }))}>
                          <option value="poll">主动拉取状态和上行</option>
                          <option value="push">监听网关推送</option>
                        </select>
                      </label>
                      {Boolean(form.httpCallbackPort) && <>
                        <label className="space-y-1 text-ink-2">本地监听地址
                          <input id="channel-httpCallbackHost" className="h-9 w-full rounded-md border border-line-strong bg-panel px-2"
                            value={form.httpCallbackHost ?? '127.0.0.1'}
                            onChange={e => setForm(p => ({ ...p, httpCallbackHost: e.target.value }))} />
                        </label>
                        <label className="space-y-1 text-ink-2">本地监听端口
                          <input id="channel-httpCallbackPort" type="number" min={1} max={65535}
                            className="h-9 w-full rounded-md border border-line-strong bg-panel px-2"
                            value={form.httpCallbackPort === -1 ? '' : form.httpCallbackPort}
                            onChange={e => setForm(p => ({ ...p, httpCallbackPort: Number(e.target.value) || -1 }))} />
                        </label>
                      </>}
                    </div>
                    <p className="break-all rounded-md bg-bench p-2.5 leading-relaxed text-ink-2">
                      {form.httpCallbackPort
                        ? smsPushHint(form.httpCallbackHost, form.httpCallbackPort, SMS_HTTP[form.protocol].callback)
                        : '拉取会消费该账号的消息，请使用独立压测账号。' +
                          (form.protocol === 'http_plain' ? '分别拉取 rpt.php 和 mo.php。' : '通过 mo.php 混合拉取。')}
                    </p>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={!!form.keepConnected}
                        onChange={e => setForm(p => ({ ...p, keepConnected: e.target.checked }))} />
                      空闲时也保持接收状态与上行
                    </label>
                  </div>
                )}

                {form.protocol === 'http_gw' && (
                  <>
                    <div>
                      <label htmlFor="channel-httpSendPath" className="mb-1 block font-medium text-ink-2">
                        HTTP 发送接口路径
                      </label>
                      <input
                        id="channel-httpSendPath"
                        value={form.httpSendPath ?? '/sms/send'}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpSendPath: e.target.value }))
                        }
                        placeholder="/sms/send"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="channel-httpCallbackUrl" className="mb-1 block font-medium text-ink-2">
                        HTTP 回执回调 URL (留空自动)
                      </label>
                      <SecretInput
                        id="channel-httpCallbackUrl"
                        label="HTTP 回调地址"
                        aria-invalid={validation?.field === 'httpCallbackUrl'}
                        aria-describedby={validation?.field === 'httpCallbackUrl' ? 'channel-error' : undefined}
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

                {form.protocol === 'http_v3' && (
                  <>
                    <div>
                      <label htmlFor="channel-httpV3SendMode" className="mb-1 block font-medium text-ink-2">
                        发送接口模式
                      </label>
                      <select
                        id="channel-httpV3SendMode"
                        value={form.httpV3SendMode ?? 'personality'}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            httpV3SendMode: e.target.value as 'personality' | 'template',
                          }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 text-sm text-ink"
                      >
                        <option value="personality">个性化内容 (/inter/sms/V3/sendPersonality)</option>
                        <option value="template">模板内容 (/inter/sms/V3/send)</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="channel-httpV3SignFormat" className="mb-1 block font-medium text-ink-2">
                        HMAC-SHA1 签名编码
                      </label>
                      <select
                        id="channel-httpV3SignFormat"
                        value={form.httpV3SignFormat ?? 'hex'}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            httpV3SignFormat: e.target.value as 'hex' | 'hex_upper' | 'base64',
                          }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 text-sm text-ink"
                      >
                        <option value="hex">Hex 小写（默认）</option>
                        <option value="hex_upper">Hex 大写</option>
                        <option value="base64">Base64</option>
                      </select>
                    </div>
                    {form.httpV3SendMode === 'template' && (
                      <>
                        <div>
                          <label htmlFor="channel-httpV3TemplateCode" className="mb-1 block font-medium text-ink-2">
                            模板编码 (templateCode)
                          </label>
                          <input
                            id="channel-httpV3TemplateCode"
                            aria-invalid={validation?.field === 'httpV3TemplateCode'}
                            aria-describedby={validation?.field === 'httpV3TemplateCode' ? 'channel-error' : undefined}
                            value={form.httpV3TemplateCode ?? 'SMS_test'}
                            onChange={(e) =>
                              setForm((p) => ({ ...p, httpV3TemplateCode: e.target.value }))
                            }
                            placeholder="如 SMS_test / SMS_123"
                            className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                          />
                        </div>
                        <div>
                          <label htmlFor="channel-httpV3SignName" className="mb-1 block font-medium text-ink-2">
                            短信签名 (signName 可选)
                          </label>
                          <input
                            id="channel-httpV3SignName"
                            value={form.httpV3SignName ?? ''}
                            onChange={(e) =>
                              setForm((p) => ({ ...p, httpV3SignName: e.target.value }))
                            }
                            placeholder="可选短信签名"
                            className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                          />
                        </div>
                        <div className="col-span-2">
                          <label htmlFor="channel-httpV3TemplateParamKey" className="mb-1 block font-medium text-ink-2">
                            模板变量默认键名 (纯文本内容自动包装为 JSON)
                          </label>
                          <input
                            id="channel-httpV3TemplateParamKey"
                            value={form.httpV3TemplateParamKey ?? 'custmized'}
                            onChange={(e) =>
                              setForm((p) => ({ ...p, httpV3TemplateParamKey: e.target.value }))
                            }
                            placeholder="如 custmized 或 code（若短信内容已是 JSON 对象则直接透传）"
                            className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                          />
                        </div>
                      </>
                    )}
                    <div>
                      <label htmlFor="channel-httpCallbackHost" className="mb-1 block font-medium text-ink-2">
                        本地回调监听地址 (接客户推送可填 0.0.0.0)
                      </label>
                      <input
                        id="channel-httpCallbackHost"
                        aria-invalid={validation?.field === 'httpCallbackHost'}
                        aria-describedby={validation?.field === 'httpCallbackHost' ? 'channel-error' : undefined}
                        value={form.httpCallbackHost ?? '127.0.0.1'}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpCallbackHost: e.target.value }))
                        }
                        placeholder="127.0.0.1 或 0.0.0.0"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="channel-httpCallbackPort" className="mb-1 block font-medium text-ink-2">
                        本地回调端口 (0=自测随机端口)
                      </label>
                      <input
                        id="channel-httpCallbackPort"
                        type="number"
                        min={0}
                        max={65535}
                        aria-invalid={validation?.field === 'httpCallbackPort'}
                        aria-describedby={validation?.field === 'httpCallbackPort' ? 'channel-error' : undefined}
                        value={form.httpCallbackPort ?? 0}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpCallbackPort: Number(e.target.value) || 0 }))
                        }
                        placeholder="0 或固定端口如 8099"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label htmlFor="channel-httpBasePath" className="mb-1 block font-medium text-ink-2">
                        接口路径前缀 (httpBasePath 可选)
                      </label>
                      <input
                        id="channel-httpBasePath"
                        value={form.httpBasePath ?? ''}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpBasePath: e.target.value }))
                        }
                        placeholder="如 /sms-gw（留空直连 /inter/sms/V3/*）"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="channel-httpV3TimestampFormat" className="mb-1 block font-medium text-ink-2">
                        时间戳格式 (Header timestamp)
                      </label>
                      <select
                        id="channel-httpV3TimestampFormat"
                        value={form.httpV3TimestampFormat ?? 'ms13'}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            httpV3TimestampFormat: e.target.value as 'ms13' | 'dt14',
                          }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 text-sm text-ink"
                      >
                        <option value="ms13">13 位 UNIX 毫秒时间戳（规范默认）</option>
                        <option value="dt14">14 位 yyyyMMddHHmmss（兼容部分示例实现）</option>
                      </select>
                    </div>
                    <div className="col-span-2">
                      <label htmlFor="channel-httpV3BizProperties" className="mb-1 block font-medium text-ink-2">
                        默认透传 bizProperties（个性化发送可选）
                      </label>
                      <input
                        id="channel-httpV3BizProperties"
                        value={form.httpV3BizProperties ?? ''}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, httpV3BizProperties: e.target.value }))
                        }
                        placeholder="如 trace_customer_01（用于验证客户回执原样透传）"
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div className="col-span-2 grid grid-cols-1 gap-2 rounded-[6px] border border-line bg-bench p-2.5 text-xs sm:grid-cols-3">
                      <label className="flex cursor-pointer items-center gap-2 text-ink">
                        <input
                          type="checkbox"
                          checked={Boolean(form.httpV3NoSplitLongSms)}
                          onChange={(e) =>
                            setForm((p) => ({ ...p, httpV3NoSplitLongSms: e.target.checked }))
                          }
                          className="accent-brand"
                        />
                        <span>长短信整包直发 (≤1000字不拆包)</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-ink">
                        <input
                          type="checkbox"
                          checked={Boolean(form.httpV3StrictHeaders)}
                          onChange={(e) =>
                            setForm((p) => ({ ...p, httpV3StrictHeaders: e.target.checked }))
                          }
                          className="accent-brand"
                        />
                        <span>严格纯净请求头 (不发 x-* 辅助头)</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-ink">
                        <input
                          type="checkbox"
                          checked={Boolean(form.httpAllowInsecureTls)}
                          onChange={(e) =>
                            setForm((p) => ({ ...p, httpAllowInsecureTls: e.target.checked }))
                          }
                          className="accent-brand"
                        />
                        <span>忽略自签名 HTTPS 证书校验</span>
                      </label>
                    </div>
                    <div className="col-span-2 rounded-[6px] border border-[#0891B2]/30 bg-[#0891B2]/5 px-3 py-2 text-[11px] text-ink-2">
                      <div>
                        <strong className="text-[#0891B2]">HTTP V3 协议说明：</strong>
                        所有请求自动附带 Header <code>appKey</code> / <code>timestamp</code> /{' '}
                        <code>sign=HMAC-SHA1(appKey+timestamp, appSecret)</code>；握手巡检调用{' '}
                        <code>/inter/sms/V3/querySmsTemplate</code>（不扣费）；收到状态报告与上行推送自动返回纯文本{' '}
                        <code>SUCCESS</code>。
                      </div>
                      {(form.httpCallbackPort ?? 0) > 0 && (
                        <div className="mt-1 space-y-0.5 font-mono text-[10.5px] text-ink">
                          <div>
                            提供给客户的接收地址：状态报告{' '}
                            <code>http://&lt;本机IP&gt;:{form.httpCallbackPort}/callback/report</code> · 上行{' '}
                            <code>http://&lt;本机IP&gt;:{form.httpCallbackPort}/callback/mo</code>
                          </div>
                          {!((form.httpCallbackUrl ?? '').trim()) && (
                            <div className="font-sans text-[11px] text-amber-600 dark:text-amber-400">
                              提示：高并发多核压测建议保持本地回调端口为 0 并改用“全局回调接收器”固定 URL，以免发压被绑定到单核 Worker。
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}

                {form.protocol === 'sgip12' && (
                  <>
                    <div>
                      <label htmlFor="channel-nodeId" className="mb-1 block font-medium text-ink-2">
                        SGIP NodeId
                      </label>
                      <input
                        id="channel-nodeId"
                        type="number"
                        aria-invalid={validation?.field === 'nodeId'}
                        aria-describedby={validation?.field === 'nodeId' ? 'channel-error' : undefined}
                        value={form.nodeId ?? 3000000001}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, nodeId: Number(e.target.value) }))
                        }
                        className="w-full rounded-[6px] border border-line-strong bg-panel px-3 py-2 font-mono text-sm tabular-nums"
                      />
                    </div>
                    <div>
                      <label htmlFor="channel-sgipCallbackPort" className="mb-1 block font-medium text-ink-2">
                        SGIP 回调监听端口
                      </label>
                      <input
                        id="channel-sgipCallbackPort"
                        type="number"
                        aria-invalid={validation?.field === 'sgipCallbackPort'}
                        aria-describedby={validation?.field === 'sgipCallbackPort' ? 'channel-error' : undefined}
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
                      <label htmlFor="channel-sgipCallbackHost" className="mb-1 block font-medium text-ink-2">
                        SGIP 回调监听 Host
                      </label>
                      <input
                        id="channel-sgipCallbackHost"
                        aria-invalid={validation?.field === 'sgipCallbackHost'}
                        aria-describedby={validation?.field === 'sgipCallbackHost' ? 'channel-error' : undefined}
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
              )}

              {/* Section 4: TCP Persistent Keep-Alive (Hidden for Stateless HTTP Protocols) */}
              {!isHttpProto && (
                <div className="space-y-3">
                  <div id="channel-heartbeat" tabIndex={-1} className="border-b border-line pb-1.5 text-xs font-semibold text-ink">
                    长连接心跳与保活策略
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="channel-heartbeatIntervalMs" className="mb-1 block font-medium text-ink-2">
                        心跳间隔 (ms)
                      </label>
                      <input
                        id="channel-heartbeatIntervalMs"
                        type="number"
                        min={3000}
                        max={120000}
                        step={1000}
                        aria-invalid={validation?.field === 'heartbeatIntervalMs'}
                        aria-describedby={validation?.field === 'heartbeatIntervalMs' ? 'channel-error' : undefined}
                        value={form.heartbeatIntervalMs ?? ''}
                        onChange={(e) => {
                          const heartbeatIntervalMs = e.target.value === '' ? undefined : Number(e.target.value);
                          setForm((p) => ({ ...p, heartbeatIntervalMs }));
                        }}
                        className="h-9 w-full rounded-[6px] border border-line-strong bg-panel px-3 font-mono text-sm tabular-nums focus:border-brand focus:outline-none"
                      />
                    </div>
                  </div>
                  <div className="space-y-2 rounded-[8px] border border-line bg-bench p-3.5">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
                      <input
                        type="checkbox"
                        checked={Boolean(form.keepConnected)}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, keepConnected: e.target.checked }))
                        }
                        className="rounded border-line-strong accent-brand"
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
                        className="rounded border-line-strong accent-brand"
                      />
                      <span>远端闪断自动指数退避重连</span>
                    </label>
                  </div>
                </div>
              )}
            </fieldset>

            {validation && <p role="alert" id="channel-error" className="px-5 py-2 text-xs text-danger">{validation.message}</p>}
            <div className="flex justify-end gap-2 border-t border-line bg-bench px-5 py-3.5">
              <CloseEditDialog
                disabled={draft.saving}
                className="rounded-[6px] border border-line-strong bg-panel px-4 py-2 text-xs font-medium text-ink-2 transition-colors hover:bg-well hover:text-ink"
              >
                取消
              </CloseEditDialog>
              <button
                disabled={draft.saving}
                onClick={handleSave}
                className="rounded-[6px] bg-brand px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-brand-hover"
              >
                {draft.saving ? '正在保存…' : '保存通道'}
              </button>
            </div>
          </div>
        </EditDialog>
        );
      })()}
      {workbenchChannel && (
        <HttpV3WorkbenchModal
          channel={workbenchChannel}
          onClose={() => setWorkbenchChannel(null)}
          onChannelUpdated={(updated) => {
            setWorkbenchChannel((current) => current?.id === updated.id ? updated : current);
            onRefresh();
          }}
        />
      )}
    </div>
  );
}
