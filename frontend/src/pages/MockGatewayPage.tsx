import { SMS_HTTP, isSmsHttp, integerInRange, inRange, isHost, isHttpUrl, isHttpPushUrl, isPhoneNumber } from '@sms-lab/shared';
import { ImportText, SecretInput, SecretText } from '../components/SecretField.tsx';
import { useConfirmAction } from '../components/ConfirmAction.tsx';
import { useDraftState } from '../components/WorkspaceDrafts.tsx';
import { useEffect, useState } from 'react';
import type {
  MoBatchJobStatus,
  MoMessageItem,
  MockGatewayConfig,
  MockInboxItem,
  ProtocolType,
  StubAccount,
  StubAlertConfig,
  StubReportAction,
  StubRule,
  StubSegmentFaultAction,
  StubSubmitAction,
  StubTelemetrySnapshot,
} from '@sms-lab/shared';
import {
  Activity,
  Archive,
  Bell,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  Globe,
  Inbox,
  KeyRound,
  Plus,
  Power,
  RotateCcw,
  Save,
  Send,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  Users,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import { useDownload } from '../components/useDownload.ts';
import { api } from '../api/client.ts';
import { CloseEditDialog, EditDialog } from '../components/EditDialog.tsx';
import { PROTOCOL_META, ProtocolBadge } from '../components/StatusBadge.tsx';
import { StubMonitorPanel } from '../components/StubMonitorPanel.tsx';
import { StubTraceabilityPanel } from '../components/StubTraceabilityPanel.tsx';
import { useToast } from '../components/Toast.tsx';

const GATEWAY_ROLE_NAME: Record<ProtocolType, string> = {
  cmpp2: 'CMPP 2.0 挡板服务',
  cmpp3: 'CMPP 3.0 挡板服务',
  sgip12: 'SGIP 1.2 挡板服务',
  smgp3: 'SMGP 3.0 挡板服务',
  smpp34: 'SMPP 3.4 国际挡板',
  http_plain: 'HTTP Plain 挡板',
  http_techown: 'HTTP Techown 挡板',
  http_gw: 'HTTP/Webhook 网关挡板',
  http_v3: 'HTTP V3 新短信平台挡板',
};

const REALISTIC_REPORT_DIST = [
  { stat: 'DELIVRD', weight: 92 },
  { stat: 'UNDELIV', weight: 4 },
  { stat: 'EXPIRED', weight: 2 },
  { stat: 'REJECTD', weight: 1 },
  { stat: 'DROP', weight: 1 },
];

const FAULT_PRESETS = [
  {
    label: '理想零延迟',
    patch: { submitDelayMs: 0, submitDelayJitterMs: 0, slowResponseRate: 0, submitFailRate: 0, reportDelayMs: 30, reportFailRate: 0, maxTps: 0 },
  },
  {
    label: '50ms±20抖动',
    patch: { submitDelayMs: 50, submitDelayJitterMs: 20, slowResponseRate: 0.02, slowResponseDelayMs: 300, submitFailRate: 0, reportDelayMs: 120, reportFailRate: 0, maxTps: 0 },
  },
  {
    label: '10% 拒收',
    patch: { submitDelayMs: 10, submitFailRate: 0.1, reportDelayMs: 60, reportFailRate: 0, maxTps: 0 },
  },
  {
    label: '20% 回执失败',
    patch: { submitDelayMs: 5, submitFailRate: 0, reportDelayMs: 80, reportFailRate: 0.2, maxTps: 0 },
  },
];

interface MockDraft {
  submitDelayMs: number;
  submitDelayJitterMs: number;
  slowResponsePct: number;
  slowResponseDelayMs: number;
  submitFailPct: number; // 0..100
  reportDelayMs: number;
  reportFailPct: number; // 0..100
  maxTps: number;
  sgipCallbackPoolSize: number;
  httpReliablePush:boolean;
  httpSmsPushMethod: 'g' | 'p' | 'gp';
  httpPlainBatchSize: number;
  httpPlainPushUser: string;
  httpPlainPushPassword: string;
  clearPushPassword: boolean;
  httpReportCallbackUrl: string;
  httpMoCallbackUrl: string;
  httpV3StrictTimestamp: boolean;
  serverHeartbeatEnabled: boolean;
  serverHeartbeatIntervalSec: number;
  serverHeartbeatMaxMissed: number;
  blackholeMode: boolean;
  reportTailDelayPct: number; // 0..100
  reportTailDelayMs: number;
  failSegmentIndex: number;
  failSegmentAction: StubSegmentFaultAction;
  useRealisticDist: boolean;
}

function buildDraftFromMock(m: MockGatewayConfig): MockDraft {
  return {
    submitDelayMs: m.submitDelayMs ?? 0,
    submitDelayJitterMs: m.submitDelayJitterMs ?? 0,
    slowResponsePct: Math.round((m.slowResponseRate ?? 0) * 100),
    slowResponseDelayMs: m.slowResponseDelayMs ?? 300,
    submitFailPct: Math.round((m.submitFailRate ?? 0) * 100),
    reportDelayMs: m.reportDelayMs ?? 60,
    reportFailPct: Math.round((m.reportFailRate ?? 0) * 100),
    maxTps: m.maxTps ?? 0,
    sgipCallbackPoolSize: m.sgipCallbackPoolSize ?? 1,
    httpReliablePush:m.httpReliablePush ?? false,
    httpSmsPushMethod: m.httpSmsPushMethod ?? 'g',
    httpPlainBatchSize: m.httpPlainBatchSize ?? 0,
    httpPlainPushUser: m.httpPlainPushUser ?? '',
    httpPlainPushPassword: '',
    clearPushPassword: false,
    httpReportCallbackUrl: m.httpReportCallbackUrl ?? '',
    httpMoCallbackUrl: m.httpMoCallbackUrl ?? '',
    httpV3StrictTimestamp: m.httpV3StrictTimestamp !== false,
    serverHeartbeatEnabled: Boolean(m.serverHeartbeatEnabled),
    serverHeartbeatIntervalSec: Math.round((m.serverHeartbeatIntervalMs ?? 30000) / 1000),
    serverHeartbeatMaxMissed: m.serverHeartbeatMaxMissed ?? 3,
    blackholeMode: Boolean(m.blackholeMode),
    reportTailDelayPct: Math.round((m.reportTailDelayPct ?? 0) * 100),
    reportTailDelayMs: m.reportTailDelayMs ?? 2000,
    failSegmentIndex: m.failSegmentIndex ?? 0,
    failSegmentAction: m.failSegmentAction ?? 'none',
    useRealisticDist: Array.isArray(m.reportStatDistribution) && m.reportStatDistribution.length > 0,
  };
}

const sections = ['overview', 'instances', 'messages', 'rules', 'accounts', 'alerts', 'history'] as const;
type MockSection = typeof sections[number];

export function MockGatewayPage({
  section,
  mocks,
  stubTelemetry = null,
  telemetryUnavailable = false,
  inbox,
  moInbox,
  onRefresh,
}: {
  section?: string;
  mocks: MockGatewayConfig[];
  stubTelemetry?: StubTelemetrySnapshot | null;
  telemetryUnavailable?: boolean;
  inbox: MockInboxItem[];
  moInbox: MoMessageItem[];
  onRefresh: () => void;
}) {
  const { pushToast } = useToast();
  const confirm = useConfirmAction();
  const downloadAuthenticated = useDownload();
  const [drafts, setDrafts] = useDraftState<Record<string, MockDraft>>('mock.edits', {});
  const [, setHasUnsaved] = useDraftState('dirty.instances', false);
  const [picked, setPicked] = useDraftState('mock.selected', '');
  useEffect(() => {
    setHasUnsaved(Object.keys(drafts).length > 0);
  }, [drafts]);
  const [expandedId, setExpandedId] = useDraftState<string | null>('mock.expanded', null);
  const [expandedSessionsId, setExpandedSessionsId] = useState<string | null>(null);
  const [filterProto, setFilterProto] = useDraftState<string>('mock.filter', 'all');
  const [inboxTab, setInboxTab] = useDraftState<'mt' | 'mo'>('mock.inboxTab', 'mt');
  const workspaceTab = sections.find(name => name === section) ?? 'overview';
  const setWorkspaceTab = (id: MockSection) => {
    window.location.hash = id === 'overview' ? 'mock' : 'mock/' + id;
  };
  const [instanceSearch, setInstanceSearch] = useState('');
  const [expandedAdvId, setExpandedAdvId] = useDraftState<string | null>('mock.advanced', null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const [moProto, setMoProto] = useDraftState<ProtocolType>('mock.proto', 'cmpp2');
  const [moSrcPhone, setMoSrcPhone] = useDraftState('mock.source', '13800138888');
  const [moDestId, setMoDestId] = useDraftState('mock.dest', '10690001');
  const [moContent, setMoContent] = useDraftState('mock.content', 'TD 退订确认回复');
  const [moTargetAccount, setMoTargetAccount] = useState('');
  const [moInstanceId, setMoInstanceId] = useState('');
  const [moTargetSessionId, setMoTargetSessionId] = useState('');
  const [moPushing, setMoPushing] = useState(false);

  // Batch MO generator
  const [moBatchOpen, setMoBatchOpen] = useState(false);
  const [moBatchCount, setMoBatchCount] = useState(50);
  const [moBatchRate, setMoBatchRate] = useState(10);
  const [moBatchPrefix, setMoBatchPrefix] = useState('1380013');
  const [moBatchStatus, setMoBatchStatus] = useState<MoBatchJobStatus | null>(null);

  // Stub anomaly webhook alert config
  const [savedAlert, setSavedAlert] = useState<StubAlertConfig>({
    enabled: false,
    webhookUrl: '',
    cooldownSec: 60,
    maxErrorRatePct: 20,
    maxBackpressureDrops: 100,
    maxThrottlePerMin: 500,
    alertOnSessionDrop: true,
  });
  // Other workspace actions refresh the saved configuration. Keep local edits on top.
  const [alertDraft, setAlertDraft] = useDraftState<Partial<StubAlertConfig>>('mock.alert', {});
  const alertCfg = { ...savedAlert, ...alertDraft };
  const [alertSaving, setAlertSaving] = useState(false);
  const [alertTesting, setAlertTesting] = useState(false);

  // Bulk import dialog
  const [importModal, setImportModal] = useState<{
    kind: 'accounts' | 'rules';
    format: 'json' | 'csv';
    content: string;
    partialImport?: string;
  } | null>(null);

  const [importBusy, setImportBusy] = useState(false);
  const [creatingRule, setCreatingRule] = useState(false);
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [moBatchBusy, setMoBatchBusy] = useState(false);
  const [creatingInstance, setCreatingInstance] = useState(false);

  // Stub rules & SP accounts
  const [rules, setRules] = useState<StubRule[]>([]);
  const [accounts, setAccounts] = useState<StubAccount[]>([]);
  const [guideOpen, setGuideOpen] = useState(false);
  const [newInstanceOpen, setNewInstanceOpen] = useState(false);
  useEffect(() => {
    if (!guideOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) setGuideOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [guideOpen]);

  const [newInstForm, setNewInstForm] = useState<{
    protocol: ProtocolType;
    name: string;
    host: string;
    port: number;
    authMode: 'permissive' | 'strict';
    performanceMode: boolean;
    sgipCallbackHost: string;
    sgipCallbackPort: number;
  }>({
    protocol: 'cmpp3',
    name: '外部联调 CMPP 3.0 挡板',
    host: '0.0.0.0',
    port: 7991,
    authMode: 'permissive',
    performanceMode: false,
    sgipCallbackHost: 'auto',
    sgipCallbackPort: 8802,
  });

  const [ruleForm, setRuleForm, resetRule] = useDraftState<{
    name: string;
    instanceId: string;
    priority: number;
    phonePattern: string;
    contentKeyword: string;
    accountPattern: string;
    submitAction: StubSubmitAction;
    submitErrorCode: number;
    submitDelayMs: string;
    reportAction: StubReportAction;
    reportStat: string;
    reportErrorCode: number;
    reportDelayMs: string;
  }>('mock.rule', {
    name: '',
    instanceId: '*',
    priority: 10,
    phonePattern: '',
    contentKeyword: '',
    accountPattern: '',
    submitAction: 'accept',
    submitErrorCode: 8,
    submitDelayMs: '',
    reportAction: 'deliver',
    reportStat: 'BLACKLT',
    reportErrorCode: 10,
    reportDelayMs: '',
  });

  const [accountForm, setAccountForm, resetAccount] = useDraftState<{
    instanceId: string;
    account: string;
    password: string;
    maxConnections: number;
    maxTps: number;
    dailyQuota: number;
    allowedIpsText: string;
    sgipCallbackHost: string;
    sgipCallbackPort: string;
    description: string;
  }>('mock.account', {
    instanceId: '*',
    account: '',
    password: '',
    maxConnections: 0,
    maxTps: 0,
    dailyQuota: 0,
    allowedIpsText: '',
    sgipCallbackHost: '',
    sgipCallbackPort: '',
    description: '',
  });

  const loadStubGovernance = async () => {
    try {
      const [r, a, alert, batch] = await Promise.all([
        api.listStubRules(),
        api.listStubAccounts(),
        api.getStubAlertConfig().catch(() => { pushToast('error', '告警策略加载失败，请刷新后重试'); return null; }),
        api.getMoBatchStatus().catch(() => { pushToast('error', '批量上行状态加载失败，请刷新后重试'); return null; }),
      ]);
      setRules(r);
      setAccounts(a);
      if (alert) setSavedAlert(alert);
      if (batch) setMoBatchStatus(batch);
    } catch {
      pushToast('error', '挡板规则或账号加载失败，请刷新重试');
    }
  };

  useEffect(() => {
    loadStubGovernance();
  }, []);

  useEffect(() => {
    if (!moBatchStatus?.running) return;
    const t = window.setInterval(() => {
      api
        .getMoBatchStatus()
        .then((s) => setMoBatchStatus(s))
        .catch(() => {});
    }, 800);
    return () => window.clearInterval(t);
  }, [moBatchStatus?.running]);

  const discard = (id: string) =>
    setDrafts((p) => {
      const n = { ...p };
      delete n[id];
      return n;
    });

  const patchDraft = (m: MockGatewayConfig, patch: Partial<MockDraft>) => {
    const id = m.id ?? m.protocol;
    setDrafts((prev) => {
      const initial = buildDraftFromMock(m);
      const next = { ...(prev[id] ?? initial), ...patch };
      const edits = { ...prev };
      if ((Object.keys(next) as (keyof MockDraft)[]).every((k) => Object.is(next[k], initial[k])))
        delete edits[id];
      else edits[id] = next;
      return edits;
    });
  };

  const toggleMock = async (m: MockGatewayConfig) => {
    const id = m.id ?? m.protocol;
    try {
      if (m.running) {
        await api.stopStubInstance(id);
        pushToast('info', `已停止「${m.name}」`);
      } else {
        await api.startStubInstance(id);
        pushToast('success', `已启动「${m.name}」(${m.host}:${m.port})`);
      }
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const saveConfig = async (
    m: MockGatewayConfig,
    override?: Partial<MockGatewayConfig>
  ) => {
    const id = m.id ?? m.protocol;
    setSavingId(id);
    try {
      const d = drafts[id] ?? buildDraftFromMock(m);
      if (!override) {
        if (![d.slowResponsePct, d.submitFailPct, d.reportFailPct, d.reportTailDelayPct].every((n) => inRange(n, 0, 100))) {
          return pushToast('error', '挡板概率应在 0% 到 100% 之间');
        }
        if (!integerInRange(d.submitDelayMs, 0, 10000) || !integerInRange(d.submitDelayJitterMs, 0, 5000) ||
            !integerInRange(d.slowResponseDelayMs, 0, 15000) || !integerInRange(d.reportDelayMs, 0, 30000) ||
            !integerInRange(d.reportTailDelayMs, 0, 60000)) {
          return pushToast('error', '请检查提交、抖动、慢响应和回执延迟，单位为整数毫秒');
        }
        if (!integerInRange(d.maxTps, 0, 1000000) || !integerInRange(d.failSegmentIndex, 0, 100) ||
            !inRange(d.serverHeartbeatIntervalSec, 3, 300) || !integerInRange(d.serverHeartbeatMaxMissed, 1, 20) ||
            (m.protocol === 'sgip12' && !integerInRange(d.sgipCallbackPoolSize, 1, 16))) {
          return pushToast('error', '请检查挡板限速、分片、心跳及回调连接池设置');
        }
        if (m.protocol === 'http_plain' && !integerInRange(d.httpPlainBatchSize, 0, 1000)) {
          return pushToast('error', 'Plain 批量回执条数须为 0 到 1000 之间的整数');
        }
        if ((m.protocol === 'http_v3' || isSmsHttp(m.protocol)) && [d.httpReportCallbackUrl, d.httpMoCallbackUrl].some((url) =>
          url.trim() && !isHttpPushUrl(url.trim()))) {
          return pushToast('error', '推送地址须为有效的 HTTP 或 HTTPS 地址，最多 500 个字符，不能指向 0.0.0.0 或 ::');
        }
      }
      const payload: Partial<MockGatewayConfig> =
        override ??
        {
          submitDelayMs: d.submitDelayMs,
          submitDelayJitterMs: d.submitDelayJitterMs,
          slowResponseRate: d.slowResponsePct / 100,
          slowResponseDelayMs: d.slowResponseDelayMs,
          submitFailRate: d.submitFailPct / 100,
          reportDelayMs: d.reportDelayMs,
          reportFailRate: d.reportFailPct / 100,
          maxTps: d.maxTps,
          serverHeartbeatEnabled: d.serverHeartbeatEnabled,
          serverHeartbeatIntervalMs: Math.round(d.serverHeartbeatIntervalSec * 1000),
          serverHeartbeatMaxMissed: d.serverHeartbeatMaxMissed,
          blackholeMode: d.blackholeMode,
          reportTailDelayPct: d.reportTailDelayPct / 100,
          reportTailDelayMs: d.reportTailDelayMs,
          failSegmentIndex: d.failSegmentIndex,
          failSegmentAction: d.failSegmentAction,
          reportStatDistribution: d.useRealisticDist ? REALISTIC_REPORT_DIST : [],
          ...(m.protocol === 'sgip12' ? { sgipCallbackPoolSize: d.sgipCallbackPoolSize } : {}),
          ...(m.protocol === 'http_v3' || isSmsHttp(m.protocol)
            ? {
                httpReportCallbackUrl: d.httpReportCallbackUrl.trim(),
                httpMoCallbackUrl: d.httpMoCallbackUrl.trim(),
                ...(isSmsHttp(m.protocol) && { httpReliablePush:d.httpReliablePush, httpSmsPushMethod: d.httpSmsPushMethod }),
                ...(m.protocol === 'http_plain' && {
                  httpPlainBatchSize: d.httpPlainBatchSize,
                  httpPlainPushUser: d.httpPlainPushUser,
                  httpPlainPushPassword: d.clearPushPassword ? '' : d.httpPlainPushPassword || undefined,
                }),
                ...(m.protocol === 'http_v3' && { httpV3StrictTimestamp: d.httpV3StrictTimestamp }),
              }
            : {}),
        };
      await api.updateStubInstance(id, payload);
      if (!override)
        setDrafts((p) => {
          if (p[id] !== d) return p;
          const n = { ...p };
          delete n[id];
          return n;
        });
      if (override) {
        setDrafts((p) => {
          if (!p[id]) return p;
          const base = p[id];
          return {
            ...p,
            [id]: {
              ...base,
              ...(override.submitDelayMs !== undefined ? { submitDelayMs: override.submitDelayMs } : {}),
              ...(override.submitDelayJitterMs !== undefined
                ? { submitDelayJitterMs: override.submitDelayJitterMs }
                : {}),
              ...(override.slowResponseRate !== undefined
                ? { slowResponsePct: Math.round(override.slowResponseRate * 100) }
                : {}),
              ...(override.slowResponseDelayMs !== undefined
                ? { slowResponseDelayMs: override.slowResponseDelayMs }
                : {}),
              ...(override.submitFailRate !== undefined
                ? { submitFailPct: Math.round(override.submitFailRate * 100) }
                : {}),
              ...(override.reportDelayMs !== undefined ? { reportDelayMs: override.reportDelayMs } : {}),
              ...(override.reportFailRate !== undefined
                ? { reportFailPct: Math.round(override.reportFailRate * 100) }
                : {}),
              ...(override.maxTps !== undefined ? { maxTps: override.maxTps } : {}),
              ...(override.sgipCallbackPoolSize !== undefined
                ? { sgipCallbackPoolSize: override.sgipCallbackPoolSize }
                : {}),
            },
          };
        });
      }
      pushToast('success', `${m.name} 挡板参数已生效`);
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingId(null);
    }
  };

  const handleCreateInstance = async () => {
    if (!newInstForm.name.trim() || !newInstForm.port) {
      pushToast('error', '请填写挡板名称与监听端口');
      return;
    }
    if (!isHost(newInstForm.host.trim()) || !integerInRange(newInstForm.port, 1, 65535)) {
      return pushToast('error', '请填写有效的监听主机和 1 到 65535 之间的端口');
    }
    if (newInstForm.protocol === 'sgip12' && ((newInstForm.sgipCallbackHost.trim() &&
        !isHost(newInstForm.sgipCallbackHost.trim())) || !integerInRange(newInstForm.sgipCallbackPort, 1, 65535))) {
      return pushToast('error', '请检查 SGIP 回调主机与端口');
    }
    if (creatingInstance) return;
    setCreatingInstance(true);
    try {
      const created = await api.createStubInstance({
        protocol: newInstForm.protocol,
        name: newInstForm.name.trim(),
        host: newInstForm.host.trim(),
        port: Number(newInstForm.port),
        authMode: newInstForm.authMode,
        performanceMode: newInstForm.performanceMode,
        sgipCallbackHost:
          newInstForm.protocol === 'sgip12' ? newInstForm.sgipCallbackHost.trim() || 'auto' : undefined,
        sgipCallbackPort: newInstForm.protocol === 'sgip12' ? newInstForm.sgipCallbackPort : undefined,
      });
      pushToast('success', `已创建并启动挡板端口 :${newInstForm.port}`);
      setNewInstanceOpen(false);
      setInstanceSearch('');
      setPicked(created.id??created.protocol);setHealth('');
      setWorkspaceTab('instances');
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingInstance(false);
    }
  };

  const handleDeleteInstance = async (m: MockGatewayConfig) => {
    const id = m.id ?? m.protocol;
    try {
      await api.deleteStubInstance(id);
      discard(id);
      if (picked === id) setPicked('');
      pushToast('info', `已移除自定义挡板「${m.name}」`);
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleBindHostAll = async (host: string) => {
    const warning = host === '127.0.0.1'
      ? '确认将全部挡板切回 127.0.0.1 仅本机监听？此操作会重启监听端口并立即断开外部客户端。'
      : '确认将全部挡板切换至 0.0.0.0？此操作会重启监听端口并允许外部客户端连接，请先确认网络和鉴权设置。';
    if (!window.confirm(warning)) return;
    try {
      await api.setStubBindHost(host);
      pushToast(
        'success',
        host === '0.0.0.0'
          ? '全部挡板已切换为 0.0.0.0（允许跨主机外部压测客户端连接）'
          : '全部挡板已切回 127.0.0.1 仅本机监听'
      );
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateRule = async () => {
    if (!ruleForm.name.trim()) {
      pushToast('error', '请填写规则名称');
      return;
    }
    if (creatingRule) return;
    if (ruleForm.phonePattern.trim().length > 120 || ruleForm.accountPattern.trim().length > 120 ||
        ruleForm.contentKeyword.trim().length > 200) {
      return pushToast('error', '手机号和账号匹配条件最多 120 个字符，关键词最多 200 个字符');
    }
    if (!integerInRange(ruleForm.priority, 1, 10000)) return pushToast('error', '规则优先级须为 1 到 10000 之间的整数');
    if ((ruleForm.submitDelayMs.trim() && !integerInRange(Number(ruleForm.submitDelayMs), 0, 10000)) ||
        (ruleForm.reportDelayMs.trim() && !integerInRange(Number(ruleForm.reportDelayMs), 0, 30000))) {
      return pushToast('error', '提交延迟须为 0 到 10000 毫秒，回执延迟须为 0 到 30000 毫秒');
    }
    const techown = ruleForm.instanceId === 'http_techown' ||
      mocks.some(m => m.id === ruleForm.instanceId && m.protocol === 'http_techown');
    if ((ruleForm.submitAction === 'reject' && !integerInRange(ruleForm.submitErrorCode, 1, techown ? 9999 : 255)) ||
        (ruleForm.reportAction === 'fail' && (!integerInRange(ruleForm.reportErrorCode, 0, 255) ||
          ruleForm.reportStat.trim().length > 7))) {
      return pushToast('error', '提交错误码须为 1 到 ' + (techown ? 9999 : 255) + '，回执错误码须为 0 到 255，回执状态最多 7 个字符');
    }
    setCreatingRule(true);
    try {
      await api.createStubRule({
        name: ruleForm.name.trim(),
        instanceId: ruleForm.instanceId || '*',
        priority: ruleForm.priority,
        enabled: true,
        phonePattern: ruleForm.phonePattern.trim() || undefined,
        contentKeyword: ruleForm.contentKeyword.trim() || undefined,
        accountPattern: ruleForm.accountPattern.trim() || undefined,
        submitAction: ruleForm.submitAction,
        submitErrorCode: ruleForm.submitAction === 'reject' ? ruleForm.submitErrorCode : undefined,
        submitDelayMs: ruleForm.submitDelayMs.trim() ? Number(ruleForm.submitDelayMs) : undefined,
        reportAction: ruleForm.reportAction,
        reportStat: ruleForm.reportAction === 'fail' ? ruleForm.reportStat.trim() || 'UNDELIV' : undefined,
        reportErrorCode: ruleForm.reportAction === 'fail' ? ruleForm.reportErrorCode : undefined,
        reportDelayMs: ruleForm.reportDelayMs.trim() ? Number(ruleForm.reportDelayMs) : undefined,
      });
      pushToast('success', `已添加挡板规则「${ruleForm.name}」`);
      resetRule();
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingRule(false);
    }
  };

  const handleQuickRulePreset = async (preset: 'throttle' | 'blacklist' | 'timeout' | 'drop_report') => {
    const presets = {
      throttle: {
        name: '13800001* 流控拒收 (Code 8)',
        phonePattern: '13800001*',
        submitAction: 'reject' as const,
        submitErrorCode: 8,
        reportAction: 'deliver' as const,
      },
      blacklist: {
        name: '13800002* 黑名单回执 (BLACKLT)',
        phonePattern: '13800002*',
        submitAction: 'accept' as const,
        reportAction: 'fail' as const,
        reportStat: 'BLACKLT',
        reportErrorCode: 10,
      },
      timeout: {
        name: '13800003* 提交不回包超时模拟',
        phonePattern: '13800003*',
        submitAction: 'timeout' as const,
        reportAction: 'drop' as const,
      },
      drop_report: {
        name: '13800004* 静默丢弃状态回执',
        phonePattern: '13800004*',
        submitAction: 'accept' as const,
        reportAction: 'drop' as const,
      },
    }[preset];
    try {
      await api.createStubRule({
        ...presets,
        instanceId: '*',
        priority: 20,
        enabled: true,
      });
      pushToast('success', `已注入预设规则「${presets.name}」`);
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleRule = async (r: StubRule) => {
    try {
      await api.updateStubRule(r.id, { ...r, enabled: !r.enabled });
      pushToast('success', r.enabled ? '已停用规则' : '已启用规则');
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteRule = async (id: string) => {
    try {
      await api.deleteStubRule(id);
      pushToast('info', '已删除规则');
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateAccount = async () => {
    if (!accountForm.account.trim()) {
      pushToast('error', '请填写 SP 登录账号');
      return;
    }
    if (creatingAccount) return;
    if (accountForm.account.trim().length > 32 || accountForm.password.length > 64 || accountForm.description.trim().length > 200) {
      return pushToast('error', 'SP 账号最多 32 个字符，密钥最多 64 个字符，备注最多 200 个字符');
    }
    if (accounts.some((a) => a.account === accountForm.account.trim() && a.instanceId === accountForm.instanceId)) {
      return pushToast('error', '该挡板已存在同名 SP 账号');
    }
    if (!integerInRange(accountForm.maxConnections, 0, 512) || !integerInRange(accountForm.maxTps, 0, 1000000) ||
        !integerInRange(accountForm.dailyQuota, 0, 1000000000)) {
      return pushToast('error', 'SP 连接数、限速和日配额须为非负整数，上限分别为 512、1000000 和 1000000000');
    }
    if ((accountForm.sgipCallbackHost.trim() && !isHost(accountForm.sgipCallbackHost.trim())) ||
        (accountForm.sgipCallbackPort.trim() && !integerInRange(Number(accountForm.sgipCallbackPort), 0, 65535))) {
      return pushToast('error', '请检查 SP 账号的 SGIP 回调主机和端口');
    }
    setCreatingAccount(true);
    try {
      await api.createStubAccount({
        instanceId: accountForm.instanceId || '*',
        account: accountForm.account.trim(),
        password: accountForm.password,
        maxConnections: accountForm.maxConnections,
        maxTps: accountForm.maxTps,
        dailyQuota: accountForm.dailyQuota,
        allowedIps: accountForm.allowedIpsText
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        sgipCallbackHost: accountForm.sgipCallbackHost.trim() || undefined,
        sgipCallbackPort: accountForm.sgipCallbackPort.trim()
          ? Number(accountForm.sgipCallbackPort)
          : undefined,
        enabled: true,
        description: accountForm.description.trim() || undefined,
      });
      pushToast('success', `已新增 SP 鉴权账号「${accountForm.account}」`);
      resetAccount();
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingAccount(false);
    }
  };

  const handleToggleAccount = async (a: StubAccount) => {
    try {
      await api.updateStubAccount(a.id, { ...a, enabled: !a.enabled });
      pushToast('success', a.enabled ? '已停用账号' : '已启用账号');
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteAccount = async (id: string) => {
    try {
      await api.deleteStubAccount(id);
      pushToast('info', '已删除 SP 账号');
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handlePushMo = async () => {
    if (!moSrcPhone.trim() || !moContent.trim()) {
      pushToast('error', '请填写模拟主叫手机和上行内容');
      return;
    }
    if (moPushing) return;
    if (!isPhoneNumber(moSrcPhone.trim())) return pushToast('error', '模拟主叫手机号格式不正确');
    if (moContent.length > 16000) return pushToast('error', '上行内容最多 16000 个字符');
    setMoPushing(true);
    try {
      const res = await api.pushMockMo(moProto, {
        instanceId: moInstanceId || undefined,
        srcPhone: moSrcPhone.trim(),
        destId: moDestId.trim() || '10690000',
        content: moContent,
        targetAccount: moTargetAccount.trim() || undefined,
        targetSessionId: moTargetSessionId.trim() || undefined,
      });
      if (!res.pushedSegments) return pushToast('error', '未推送任何报文，请检查会话连接和目标账号');
      setInboxTab('mo');
      pushToast(
        'success',
        isSmsHttp(moProto) ? '上行已进入挡板队列，请在接收端核对结果' : `已从 ${moProto.toUpperCase()} 网关推送 ${res.pushedSegments} 段上行 MO 报文`
      );
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setMoPushing(false);
    }
  };

  const handleStartMoBatch = async () => {
    if (!/^\d{1,7}$/.test(moBatchPrefix.trim())) return pushToast('error', '批量 MO 号段前缀须为 1 到 7 位数字');
    if (!moContent.trim() || moContent.length > 16000) return pushToast('error', '请填写上行内容，最多 16000 个字符');
    if (!integerInRange(moBatchCount, 1, 50000) || !integerInRange(moBatchRate, 1, 2000)) {
      return pushToast('error', '批量 MO 总条数须为 1 到 50000，速率须为每秒 1 到 2000 条');
    }
    if (moBatchBusy) return;
    setMoBatchBusy(true);
    try {
      const status = await api.startMoBatch({
        idOrProtocol: moInstanceId || moProto,
        srcPhonePrefix: moBatchPrefix.trim(),
        destId: moDestId.trim() || '10690000',
        content: moContent,
        count: moBatchCount,
        ratePerSec: moBatchRate,
        targetAccount: moTargetAccount.trim() || undefined,
        targetSessionId: moTargetSessionId.trim() || undefined,
      });
      setMoBatchStatus(status);
      pushToast('success', `已启动批量 MO 推送任务（总计 ${status.total} 条，${status.ratePerSec}/s）`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setMoBatchBusy(false);
    }
  };

  const handleStopMoBatch = async () => {
    if (moBatchBusy) return;
    setMoBatchBusy(true);
    try {
      const status = await api.stopMoBatch();
      setMoBatchStatus(status);
      pushToast('info', '已停止批量 MO 推送任务');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setMoBatchBusy(false);
    }
  };

  const handleSaveAlertConfig = async () => {
    const webhookUrl = alertCfg.webhookUrl.trim();
    if ((alertCfg.enabled || webhookUrl) && !isHttpUrl(webhookUrl)) {
      return pushToast('error', '请填写有效的 HTTP 或 HTTPS 告警 Webhook 地址');
    }
    if (!inRange(alertCfg.maxErrorRatePct, 0, 100) || !integerInRange(alertCfg.cooldownSec, 10, 3600) ||
        !integerInRange(alertCfg.maxBackpressureDrops, 0, 1000000) || !integerInRange(alertCfg.maxThrottlePerMin, 0, 10000000)) {
      return pushToast('error', '请检查告警阈值，错误率应为 0% 到 100%，冷却时间应为 10 到 3600 秒');
    }
    setAlertSaving(true);
    try {
      const saved = await api.saveStubAlertConfig({ ...alertCfg, webhookUrl });
      setSavedAlert(saved);
      setAlertDraft((current) => current === alertDraft ? {} : current);
      pushToast('success', '挡板异常告警配置已保存');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setAlertSaving(false);
    }
  };

  const handleTestAlertWebhook = async () => {
    if (!isHttpUrl(alertCfg.webhookUrl.trim())) {
      return pushToast('error', '请填写有效的 HTTP 或 HTTPS 告警 Webhook 地址');
    }
    setAlertTesting(true);
    try {
      const res = await api.testStubAlertWebhook(alertCfg.webhookUrl.trim());
      if (res.ok) {
        pushToast('success', '告警测试消息已成功推送到 Webhook');
      } else {
        pushToast('error', res.error || 'Webhook 测试发送失败');
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setAlertTesting(false);
    }
  };

  const handleBulkImport = async () => {
    if (!importModal || !importModal.content.trim()) {
      pushToast('error', '请粘贴 JSON 或 CSV 内容');
      return;
    }
    if (importBusy) return;
    setImportBusy(true);
    try {
      const res =
        importModal.kind === 'accounts'
          ? await api.importStubAccounts({ format: importModal.format, content: importModal.content })
          : await api.importStubRules({ format: importModal.format, content: importModal.content });
      pushToast(
        res.imported === 0 ? 'error' : res.failed > 0 ? 'info' : 'success',
        `导入完成：成功 ${res.imported} 条${res.failed > 0 ? `，跳过 ${res.failed} 条` : ''}`
      );
      if (res.failed === 0 && res.imported > 0) {
        setImportModal(null);
      } else {
        setImportModal({
          ...importModal,
          partialImport: res.failed === 0 ? '未识别到可导入的记录，请检查内容和格式。' : `已导入 ${res.imported} 条，失败 ${res.failed} 条。请只保留并修正失败的行后再提交，避免重复导入。${res.errors.join('，')}`,
        });
      }
      await loadStubGovernance();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  };

  const allPublic = mocks.length > 0 && mocks.every((m) => m.host === '0.0.0.0');
  const allLocal = mocks.length > 0 && mocks.every((m) => m.host === '127.0.0.1');
  const bindHostLabel =
    mocks.length === 0
      ? '读取中...'
      : allPublic
        ? '对外 0.0.0.0'
        : allLocal
          ? '本机 127.0.0.1'
          : '混合监听';
  const allPerf = mocks.length > 0 && mocks.every((m) => Boolean(m.performanceMode));

  const handleTogglePerfAll = async () => {
    try {
      await api.setStubPerformanceMode(!allPerf);
      pushToast(
        'success',
        !allPerf
          ? '已开启全部挡板高速压测模式（跳过逐帧抓包与收件箱重组）'
          : '已恢复全部挡板全抓包调试模式'
      );
      onRefresh();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const [health,setHealth]=useState('');
  const shownMocks = mocks.filter(m =>
    (!health||(health==='dirty'?!!drafts[m.id??m.protocol]:health==='running'?m.running:!m.running)) &&
    [m.name, m.protocol, PROTOCOL_META[m.protocol].label, m.port].join(' ').toLowerCase().includes(instanceSearch.trim().toLowerCase())
  );
  const selectedMock =
    shownMocks.find((m) => (m.id ?? m.protocol) === picked) ??
    shownMocks.find((m) => m.protocol === 'http_plain') ??
    shownMocks[0];
  const filteredInbox =
    filterProto === 'all' ? inbox : inbox.filter((i) => i.protocol === filterProto);
  const filteredMoInbox =
    filterProto === 'all' ? moInbox : moInbox.filter((i) => i.protocol === filterProto);

  return (
    <div className="space-y-6">
      {/* Carrier Stub Service Header + Clean Separated Sub-Navigation & Utility Bar */}
      <section className="scroll-mt-24 overflow-hidden rounded-[12px] border border-line bg-panel shadow-panel">
        {/* Top Row: Title + Bind Host + Primary CTA */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-ink">
              运营商挡板服务工作台
            </h1>
            <p className="mt-0.5 text-xs text-ink-3">
              {mocks.filter(m => m.running).length} / {mocks.length} 个实例运行中 · {allLocal ? '仅本机可连接' : allPublic ? '允许外部客户端连接' : '各实例监听范围不同'}
            </p>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-2 text-xs">
            <div className="inline-flex h-8 items-center divide-x divide-line overflow-hidden rounded-[6px] border border-line-strong bg-bench">
              <span
                className={`inline-flex h-full items-center gap-1.5 px-2.5 font-medium ${
                  allPublic ? 'text-ok' : allLocal ? 'text-ink-2' : 'text-warn'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    allPublic ? 'bg-ok' : allLocal ? 'bg-ink-3' : 'bg-warn'
                  }`}
                />
                <span>{bindHostLabel}</span>
              </span>
              <button
                type="button"
                onClick={() => handleBindHostAll(allPublic ? '127.0.0.1' : '0.0.0.0')}
                title={
                  allPublic
                    ? '点击切回仅本机监听（将断开外部连接）'
                    : '点击开放 0.0.0.0 允许外部客户端连接'
                }
                className={`inline-flex h-full items-center gap-1 px-2.5 font-medium transition-colors ${
                  allPublic
                    ? 'text-ink-2 hover:bg-danger/10 hover:text-danger'
                    : 'text-brand hover:bg-brand/10'
                }`}
              >
                <Globe className="h-3.5 w-3.5" />
                <span>{allPublic ? '切回本机' : '开放外部'}</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => setNewInstanceOpen(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] bg-brand px-3.5 font-semibold text-white transition-colors hover:bg-brand-hover"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新增挡板端口</span>
            </button>
          </div>
        </div>

        {/* Bottom Row: Sub-workbench Tabs on Left + Secondary Utilities on Right */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-bench/50 px-5 py-2.5 text-xs">
          <div role="group" aria-label="挡板功能" className="workspace-switch">
            {([
              ['overview', '实时监控', Activity],
              ['instances', '挡板实例 (' + mocks.length + ')', Power],
              ['messages', '短信收发', Inbox],
              ['rules', '响应规则引擎 (' + rules.length + ')', SlidersHorizontal],
              ['accounts', 'SP 鉴权账号 (' + accounts.length + ')', KeyRound],
              ['alerts', alertCfg.enabled ? '异常告警 (ON)' : '异常告警', Bell],
              ['history', '数据留存与追溯', Archive],
            ] as const).map(([id, label, Icon]) => (
              <button key={id} type="button" aria-pressed={workspaceTab === id}
                onClick={() => setWorkspaceTab(id)}>
                <Icon className="h-4 w-4 shrink-0" />{label}
              </button>
            ))}
          </div>

          {(workspaceTab === 'overview' || workspaceTab === 'instances') &&
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleTogglePerfAll}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-2.5 font-medium transition-colors ${
                allPerf
                  ? 'border-brand/45 bg-brand/10 text-brand hover:bg-brand/15'
                  : 'border-line bg-panel text-ink-2 hover:border-brand hover:text-brand'
              }`}
            >
              <Zap className="h-3.5 w-3.5" />
              <span>{allPerf ? '已开启全量高速模式' : '一键高速挡板模式'}</span>
            </button>
            <div className="inline-flex h-8 items-center divide-x divide-line overflow-hidden rounded-[6px] border border-line bg-panel">
              <button
                type="button"
                onClick={async () => {
                  try {
                    const rec = await api.createStubArchive();
                    pushToast('success', `已归档挡板快照「${rec.name}」`);
                  } catch (err) {
                    pushToast('error', err instanceof Error ? err.message : String(err));
                  }
                }}
                className="inline-flex h-full items-center gap-1 px-2.5 font-medium text-ink-2 transition-colors hover:bg-hover hover:text-brand"
              >
                <Archive className="h-3.5 w-3.5" />
                <span>归档快照</span>
              </button>
              <button
                type="button"
                onClick={() => confirm({
                  title: '重置全部挡板统计',
                  detail: '将重置全部挡板的流量与规则命中计数。是否自动归档取决于当前留存策略。',
                  accept: '确认重置',
                  run: async () => {
                    await api.resetStubStats();
                    await loadStubGovernance();
                    onRefresh();
                    pushToast('info', '已重置全部挡板流量与规则命中计数');
                  },
                })}
                className="inline-flex h-full items-center gap-1 px-2.5 font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>重置统计</span>
              </button>
              <button
                type="button"
                onClick={() => setGuideOpen(true)}
                className="inline-flex h-full items-center gap-1 px-2.5 font-medium text-ink-2 transition-colors hover:bg-hover hover:text-brand"
              >
                <BookOpen className="h-3.5 w-3.5" />
                <span>外部接入指南</span>
              </button>
            </div>
          </div>}
        </div>
      </section>

      {workspaceTab === 'history' && <StubTraceabilityPanel />}

      {workspaceTab === 'alerts' && (
        <fieldset disabled={alertSaving} className="min-w-0 rounded-[10px] border border-line bg-panel p-5 shadow-panel space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-ink">
                挡板异常 Webhook 告警（钉钉 / 企业微信 / 飞书 / 通用 JSON）
              </h2>
              <p className="text-xs text-ink-3">
                当拒收失败率超限、TCP 写缓冲背压丢包突增、限速流控飙升或外部客户端全部断连时自动推送告警，内置冷却防风暴机制
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-medium text-ink">
              <input
                type="checkbox"
                checked={alertCfg.enabled}
                onChange={(e) => setAlertDraft((p) => ({ ...p, enabled: e.target.checked }))}
                className="rounded border-line-strong"
              />
              <span>启用自动告警推送</span>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 rounded-[8px] border border-line bg-bench p-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
            <div className="sm:col-span-2 lg:col-span-3">
              <label htmlFor="mock-alertCfg-webhookUrl" className="mb-1 block text-ink-2">Webhook 回调地址</label>
              <SecretInput
                id="mock-alertCfg-webhookUrl"
                label="告警 Webhook 地址"
                value={alertCfg.webhookUrl}
                onChange={(e) => setAlertDraft((p) => ({ ...p, webhookUrl: e.target.value }))}
                placeholder="https://oapi.dingtalk.com/robot/send?access_token=... 或飞书/企微 Webhook"
                className="h-9 w-full rounded-[5px] border border-line-strong bg-panel px-3 font-mono text-ink"
              />
            </div>
            <div>
              <label htmlFor="mock-alertCfg-maxErrorRatePct" className="mb-1 block text-ink-2">拒收/失败率告警阈值 (%)</label>
              <input
                id="mock-alertCfg-maxErrorRatePct"
                type="number"
                min={0}
                max={100}
                value={alertCfg.maxErrorRatePct}
                onChange={(e) =>
                  setAlertDraft((p) => ({ ...p, maxErrorRatePct: Number(e.target.value) || 0 }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="mock-alertCfg-maxBackpressureDrops" className="mb-1 block text-ink-2">背压丢包突增阈值 (包/秒)</label>
              <input
                id="mock-alertCfg-maxBackpressureDrops"
                type="number"
                min={0}
                value={alertCfg.maxBackpressureDrops}
                onChange={(e) =>
                  setAlertDraft((p) => ({ ...p, maxBackpressureDrops: Number(e.target.value) || 0 }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="mock-alertCfg-maxThrottlePerMin" className="mb-1 block text-ink-2">限速流控告警阈值 (次/分)</label>
              <input
                id="mock-alertCfg-maxThrottlePerMin"
                type="number"
                min={0}
                value={alertCfg.maxThrottlePerMin}
                onChange={(e) =>
                  setAlertDraft((p) => ({ ...p, maxThrottlePerMin: Number(e.target.value) || 0 }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="mock-alertCfg-cooldownSec" className="mb-1 block text-ink-2">同类告警冷却时间 (秒)</label>
              <input
                id="mock-alertCfg-cooldownSec"
                type="number"
                min={10}
                max={3600}
                value={alertCfg.cooldownSec}
                onChange={(e) =>
                  setAlertDraft((p) => ({ ...p, cooldownSec: Number(e.target.value) }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div className="flex items-end">
              <label className="inline-flex h-8 items-center gap-2 text-ink">
                <input
                  type="checkbox"
                  checked={alertCfg.alertOnSessionDrop}
                  onChange={(e) =>
                    setAlertDraft((p) => ({ ...p, alertOnSessionDrop: e.target.checked }))
                  }
                  className="rounded border-line-strong"
                />
                <span>外部客户端全部断连 (N→0) 时告警</span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={alertTesting || !alertCfg.webhookUrl.trim()}
              onClick={handleTestAlertWebhook}
              className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-line-strong bg-bench px-3 text-xs font-medium text-ink-2 hover:border-brand hover:text-brand disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              <span>{alertTesting ? '测试发送中...' : '发送测试告警'}</span>
            </button>
            <button
              type="button"
              disabled={alertSaving}
              onClick={handleSaveAlertConfig}
              className="inline-flex h-8 items-center gap-1.5 rounded-[5px] bg-brand px-4 text-xs font-semibold text-white hover:bg-brand-hover disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{alertSaving ? '保存中...' : '保存告警策略'}</span>
            </button>
          </div>
        </fieldset>
      )}

      {workspaceTab === 'rules' && (
        <section className="rounded-[12px] border border-line bg-panel p-5 shadow-panel space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-ink">
                按手机号 / 关键词 / SP账号规则化挡板引擎
              </h2>
              <p className="mt-0.5 text-xs text-ink-3">
                支持精确手机号、138000* 前缀、/regex/ 正则及短信关键词匹配，按优先级从小到大命中第一条生效
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <div className="inline-flex h-8 items-center divide-x divide-line overflow-hidden rounded-[6px] border border-line bg-bench">
                <button
                  type="button"
                  onClick={() =>
                    downloadAuthenticated('/api/stub/rules/export?format=json', 'sms-lab-stub-rules.json')
                  }
                  className="inline-flex h-full items-center gap-1 px-2.5 text-ink-2 transition-colors hover:bg-panel hover:text-brand"
                >
                  <Download className="h-3 w-3" />
                  <span>导出JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadAuthenticated('/api/stub/rules/export?format=csv', 'sms-lab-stub-rules.csv')
                  }
                  className="inline-flex h-full items-center gap-1 px-2.5 text-ink-2 transition-colors hover:bg-panel hover:text-brand"
                >
                  <Download className="h-3 w-3" />
                  <span>CSV</span>
                </button>
              </div>
              <button
                type="button"
                onClick={() => setImportModal({ kind: 'rules', format: 'json', content: '' })}
                className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-brand/40 bg-brand/10 px-2.5 font-medium text-brand transition-colors hover:bg-brand/15"
              >
                <Upload className="h-3 w-3" />
                <span>批量导入</span>
              </button>
              <button
                type="button"
                onClick={() => confirm({
                  title: '清空命中计数',
                  detail: '所有挡板规则的命中次数将归零，规则内容保持不变。',
                  accept: '确认清空',
                  run: async () => {
                    await api.resetStubRuleHits();
                    await loadStubGovernance();
                    pushToast('info', '已清空规则命中统计');
                  },
                })}
                className="h-8 rounded-[6px] border border-line-strong bg-panel px-2.5 text-ink-2 transition-colors hover:text-ink"
              >
                清空命中计数
              </button>
            </div>
          </div>

          {/* Quick Scenario Presets Strip */}
          <div className="flex flex-wrap items-center gap-2 rounded-[8px] border border-line bg-bench/50 px-3.5 py-2 text-xs">
            <span className="font-medium text-ink-2">一键注入典型场景</span>
            <div className="inline-flex flex-wrap divide-x divide-line overflow-hidden rounded-[6px] border border-line bg-panel">
              <button
                type="button"
                onClick={() => handleQuickRulePreset('throttle')}
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-hover hover:text-brand"
              >
                流控拒收
              </button>
              <button
                type="button"
                onClick={() => handleQuickRulePreset('blacklist')}
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-hover hover:text-brand"
              >
                黑名单回执失败
              </button>
              <button
                type="button"
                onClick={() => handleQuickRulePreset('timeout')}
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-hover hover:text-brand"
              >
                提交超时不回包
              </button>
              <button
                type="button"
                onClick={() => handleQuickRulePreset('drop_report')}
                className="h-7 px-3 text-ink-2 transition-colors hover:bg-hover hover:text-brand"
              >
                静默丢弃回执
              </button>
            </div>
          </div>

          {/* Structured 2-Row Rule Builder Form */}
          <fieldset disabled={creatingRule} className="min-w-0 space-y-3.5 rounded-[10px] border border-line bg-bench/70 p-4 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div>
                <label htmlFor="mock-ruleForm-name" className="mb-1 block font-medium text-ink-2">规则名称</label>
                <input
                  id="mock-ruleForm-name"
                  value={ruleForm.name}
                  onChange={(e) => setRuleForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="例如：测试号段必超时"
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-ink focus:border-brand focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="mock-ruleForm-instanceId" className="mb-1 block font-medium text-ink-2">作用域 (实例/协议)</label>
                <select
                  id="mock-ruleForm-instanceId"
                  value={ruleForm.instanceId}
                  onChange={(e) => setRuleForm((p) => ({ ...p, instanceId: e.target.value }))}
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2 text-ink"
                >
                  <option value="*">全部挡板 (*)</option>
                  <option value="cmpp2">全部 CMPP 2.0</option>
                  <option value="cmpp3">全部 CMPP 3.0</option>
                  <option value="sgip12">全部 SGIP 1.2</option>
                  <option value="smgp3">全部 SMGP 3.0</option>
                  <option value="http_plain">HTTP Plain</option>
                      <option value="http_techown">HTTP Techown</option>
                  <option value="http_v3">全部 HTTP V3</option>
                  {mocks.map((m) => (
                    <option key={m.id ?? m.protocol} value={m.id ?? m.protocol}>
                      {m.name} (:{m.port})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="mock-ruleForm-phonePattern" className="mb-1 block font-medium text-ink-2">手机号匹配 (* / 正则)</label>
                <input
                  id="mock-ruleForm-phonePattern"
                  value={ruleForm.phonePattern}
                  onChange={(e) => setRuleForm((p) => ({ ...p, phonePattern: e.target.value }))}
                  placeholder="1380001* 或精确号码"
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-ink focus:border-brand focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="mock-ruleForm-contentKeyword" className="mb-1 block font-medium text-ink-2">短信内容关键词</label>
                <input
                  id="mock-ruleForm-contentKeyword"
                  value={ruleForm.contentKeyword}
                  onChange={(e) => setRuleForm((p) => ({ ...p, contentKeyword: e.target.value }))}
                  placeholder="例如：超时测试"
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 text-ink focus:border-brand focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="mock-ruleForm-accountPattern" className="mb-1 block font-medium text-ink-2">SP 账号过滤</label>
                <input
                  id="mock-ruleForm-accountPattern"
                  value={ruleForm.accountPattern}
                  onChange={(e) => setRuleForm((p) => ({ ...p, accountPattern: e.target.value }))}
                  placeholder="可选，如 100001*"
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-ink focus:border-brand focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 items-end gap-3 border-t border-line/70 pt-3 sm:grid-cols-2 lg:grid-cols-[1.5fr_1.1fr_0.6fr_0.9fr_0.9fr_auto]">
              <div>
                <label className="mb-1 block font-medium text-ink-2">提交阶段动作</label>
                <div className="flex flex-wrap gap-1.5">
                  <select
                    value={ruleForm.submitAction}
                    onChange={(e) =>
                      setRuleForm((p) => ({ ...p, submitAction: e.target.value as StubSubmitAction }))
                    }
                    className="h-8 min-w-[100px] flex-1 rounded-[6px] border border-line-strong bg-panel px-2 text-ink"
                  >
                    <option value="accept">正常受理</option>
                    <option value="reject">拒收报错</option>
                    <option value="timeout">不回包(超时)</option>
                  </select>
                  {ruleForm.submitAction === 'reject' && (
                    <>
                      <input
                        type="number"
                        value={ruleForm.submitErrorCode}
                        onChange={(e) =>
                          setRuleForm((p) => ({ ...p, submitErrorCode: Number(e.target.value) }))
                        }
                        title="Submit 错误码"
                        className="h-8 w-16 rounded-[6px] border border-line-strong bg-panel px-2 font-mono text-ink tabular-nums"
                      />
                      {(ruleForm.instanceId === 'http_v3' ||
                        ruleForm.instanceId.startsWith('mock-http-v3')) && (
                        <select
                          value={ruleForm.submitErrorCode}
                          onChange={(e) =>
                            setRuleForm((p) => ({ ...p, submitErrorCode: Number(e.target.value) }))
                          }
                          title="HTTP V3 标准错误码快速选择"
                          className="h-8 min-w-[140px] flex-1 rounded-[6px] border border-line-strong bg-panel px-2 text-xs text-ink"
                        >
                          <option value={1001}>1001 APP_KEY_ERROR</option>
                          <option value={1002}>1002 MOBILE_ERROR</option>
                          <option value={1003}>1003 MOBILE_LARGER</option>
                          <option value={1004}>1004 CONTENT_EMPTY</option>
                          <option value={1005}>1005 CONTENT_LARGER</option>
                          <option value={1006}>1006 EXTENDED_CODE</option>
                          <option value={1007}>1007 CUSTOM_ID_ERROR</option>
                          <option value={1008}>1008 JSON_FORMAT</option>
                          <option value={1009}>1009 TIMER_FORAMT</option>
                          <option value={1010}>1010 TIMER_OUT</option>
                          <option value={1011}>1011 IP_ERROR</option>
                          <option value={1012}>1012 BALANCE_ERROR</option>
                          <option value={1013}>1013 TIMESTAMP_ERROR</option>
                          <option value={1014}>1014 SIGN_ERROR</option>
                          <option value={1015}>1015 OTHER_ERROR</option>
                          <option value={1016}>1016 PNY_LENGTH</option>
                          <option value={1017}>1017 PNY_DATA</option>
                          <option value={1018}>1018 PNY_TEMPLE</option>
                          <option value={1019}>1019 PNY_TEMPLE_LARGER</option>
                          <option value={1020}>1020 PNY_TEMPLE_ITEM</option>
                          <option value={1021}>1021 PNY_TEMPLE_MOBILE</option>
                          <option value={1022}>1022 PNY_SEND_EMTPTY</option>
                          <option value={1023}>1023 PNY_SEND_MORE</option>
                          <option value={1024}>1024 PNY_SEND_DEFECT</option>
                        </select>
                      )}
                    </>
                  )}
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-ink-2">回执阶段动作</label>
                <div className="flex gap-1.5">
                  <select
                    value={ruleForm.reportAction}
                    onChange={(e) =>
                      setRuleForm((p) => ({ ...p, reportAction: e.target.value as StubReportAction }))
                    }
                    className="h-8 flex-1 rounded-[6px] border border-line-strong bg-panel px-2 text-ink"
                  >
                    <option value="deliver">正常 DELIVRD</option>
                    <option value="fail">回执失败</option>
                    <option value="drop">丢弃无回执</option>
                  </select>
                  {ruleForm.reportAction === 'fail' && (
                    <input
                      value={ruleForm.reportStat}
                      maxLength={7}
                      onChange={(e) => setRuleForm((p) => ({ ...p, reportStat: e.target.value }))}
                      placeholder="UNDELIV"
                      className="h-8 w-20 rounded-[6px] border border-line-strong bg-panel px-2 font-mono text-ink"
                    />
                  )}
                </div>
              </div>
              <div>
                <label htmlFor="mock-ruleForm-priority" className="mb-1 block font-medium text-ink-2">优先级</label>
                <input
                  id="mock-ruleForm-priority"
                  type="number"
                  min={1}
                  value={ruleForm.priority}
                  onChange={(e) => setRuleForm((p) => ({ ...p, priority: Number(e.target.value) }))}
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="mock-ruleForm-submitDelayMs" className="mb-1 block font-medium text-ink-2">提交延迟 (ms)</label>
                <input
                  id="mock-ruleForm-submitDelayMs"
                  type="number"
                  min={0}
                  value={ruleForm.submitDelayMs}
                  onChange={(e) => setRuleForm((p) => ({ ...p, submitDelayMs: e.target.value }))}
                  placeholder="沿用默认"
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
                />
              </div>
              <div>
                <label htmlFor="mock-ruleForm-reportDelayMs" className="mb-1 block font-medium text-ink-2">回执延迟 (ms)</label>
                <input
                  id="mock-ruleForm-reportDelayMs"
                  type="number"
                  min={0}
                  value={ruleForm.reportDelayMs}
                  onChange={(e) => setRuleForm((p) => ({ ...p, reportDelayMs: e.target.value }))}
                  placeholder="沿用默认"
                  className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
                />
              </div>
              <button type="button" className="h-8 px-3 whitespace-nowrap text-ink-2 hover:text-danger"
                onClick={() => confirm({
                  title: '放弃规则草稿', detail: '将清空本次未保存的填写内容。', accept: '确认放弃',
                  run: async () => resetRule(),
                })}>放弃填写</button>
              <button
                type="button"
                onClick={handleCreateRule}
                className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] bg-brand px-4 font-semibold text-white transition-colors hover:bg-brand-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{creatingRule ? '保存中…' : '添加规则'}</span>
              </button>
            </div>
          </fieldset>

          {/* Rules Table */}
          <div className="overflow-x-auto rounded-[8px] border border-line">
            <table className="stub-ledger w-full text-left text-xs">
              <thead className="border-b border-line bg-bench text-ink-2">
                <tr>
                  <th className="py-2.5 pl-4 pr-2 font-medium">优先级</th>
                  <th className="px-2 py-2.5 font-medium">规则名称</th>
                  <th className="px-2 py-2.5 font-medium">作用域</th>
                  <th className="px-2 py-2.5 font-medium">匹配条件</th>
                  <th className="px-2 py-2.5 font-medium">响应动作</th>
                  <th className="px-2 py-2.5 font-medium">命中次数</th>
                  <th className="py-2.5 pl-2 pr-4 text-right font-medium">状态 / 操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rules.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-ink-3">
                      暂无自定义挡板规则，当前请求使用「挡板实例」中配置的延迟和概率参数
                    </td>
                  </tr>
                ) : (
                  rules.map((r) => (
                    <tr key={r.id} className="hover:bg-hover">
                      <td data-label="优先级" className="py-2.5 pl-4 pr-2 font-mono text-ink-2 tabular-nums">
                        #{r.priority}
                      </td>
                      <td data-label="规则名称" className="px-2 py-2.5 font-medium text-ink">{r.name}</td>
                      <td data-label="作用域" className="px-2 py-2.5 font-mono text-ink-2">{r.instanceId}</td>
                      <td data-label="匹配条件" className="px-2 py-2.5 font-mono text-[11px] text-ink-2">
                        {[
                          r.phonePattern ? `手机=${r.phonePattern}` : '',
                          r.contentKeyword ? `关键词="${r.contentKeyword}"` : '',
                          r.accountPattern ? `账号=${r.accountPattern}` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ') || '全流量匹配'}
                      </td>
                      <td data-label="响应动作" className="px-2 py-2.5 font-mono text-[11px]">
                        <span
                          className={
                            r.submitAction === 'accept'
                              ? 'text-ok'
                              : r.submitAction === 'timeout'
                                ? 'text-warn'
                                : 'text-danger'
                          }
                        >
                          SUBMIT:{r.submitAction}
                          {r.submitAction === 'reject' ? `(${r.submitErrorCode ?? 8})` : ''}
                        </span>
                        <span className="mx-1.5 text-ink-3">|</span>
                        <span
                          className={
                            r.reportAction === 'deliver'
                              ? 'text-brand'
                              : r.reportAction === 'drop'
                                ? 'text-ink-3'
                                : 'text-danger'
                          }
                        >
                          RPT:{r.reportAction}
                          {r.reportAction === 'fail' ? `(${r.reportStat ?? 'UNDELIV'})` : ''}
                        </span>
                      </td>
                      <td data-label="命中次数" className="px-2 py-2.5 font-mono font-semibold text-brand tabular-nums">
                        {r.hitCount ?? 0}
                      </td>
                      <td data-label="状态 / 操作" className="py-2.5 pl-2 pr-4 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleToggleRule(r)}
                            className={`rounded-[4px] border px-2 py-0.5 text-[11px] font-medium ${
                              r.enabled
                                ? 'border-ok/35 bg-ok/10 text-ok'
                                : 'border-line bg-well text-ink-3'
                            }`}
                          >
                            {r.enabled ? '启用' : '停用'}
                          </button>
                          <button
                            type="button"
                            onClick={() => confirm({
                              title: '删除规则',
                              detail: `将永久删除「${r.name}」，后续请求将不再匹配此规则。`,
                              accept: '确认删除',
                              run: () => handleDeleteRule(r.id),
                            })}
                            title="删除规则"
                            className="rounded-[4px] p-1 text-ink-3 hover:bg-danger/10 hover:text-danger"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {workspaceTab === 'accounts' && (
        <section className="rounded-[10px] border border-line bg-panel p-5 shadow-panel space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-ink">
                外部压测端 SP 鉴权账号、IP 白名单与 SGIP 多回调路由
              </h2>
              <p className="text-xs text-ink-3">
                支持单账号独立 TPS 限速、日配额限制、最大并发连接与来源 IP 白名单，同时支持 JSON/CSV 批量导入导出
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => confirm({
                  title: '导出 SP 账号',
                  detail: 'JSON 文件包含明文鉴权密钥，请仅保存在受信任的位置。',
                  accept: '确认导出',
                  run: () => downloadAuthenticated('/api/stub/accounts/export?format=json', 'sms-lab-stub-accounts.json'),
                })}
                className="inline-flex items-center gap-1 rounded-[4px] border border-line-strong bg-bench px-2.5 py-1 text-ink-2 hover:border-brand hover:text-brand"
              >
                <Download className="h-3 w-3" />
                <span>导出 JSON</span>
              </button>
              <button
                type="button"
                onClick={() => confirm({
                  title: '导出 SP 账号',
                  detail: 'CSV 文件包含明文鉴权密钥，请仅保存在受信任的位置。',
                  accept: '确认导出',
                  run: () => downloadAuthenticated('/api/stub/accounts/export?format=csv', 'sms-lab-stub-accounts.csv'),
                })}
                className="inline-flex items-center gap-1 rounded-[4px] border border-line-strong bg-bench px-2.5 py-1 text-ink-2 hover:border-brand hover:text-brand"
              >
                <Download className="h-3 w-3" />
                <span>导出 CSV</span>
              </button>
              <button
                type="button"
                onClick={() => setImportModal({ kind: 'accounts', format: 'json', content: '' })}
                className="inline-flex items-center gap-1 rounded-[4px] border border-brand/40 bg-brand/10 px-2.5 py-1 font-medium text-brand hover:bg-brand/15"
              >
                <Upload className="h-3 w-3" />
                <span>批量导入</span>
              </button>
            </div>
          </div>

          <fieldset disabled={creatingAccount} className="min-w-0 grid grid-cols-1 gap-3 rounded-[8px] border border-line bg-bench p-4 text-xs sm:grid-cols-2 lg:grid-cols-5">
            <div>
              <label htmlFor="mock-accountForm-account" className="mb-1 block text-ink-2">SP 登录账号</label>
              <input
                id="mock-accountForm-account"
                value={accountForm.account}
                onChange={(e) => setAccountForm((p) => ({ ...p, account: e.target.value }))}
                placeholder="例如：ext_client_01"
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-password" className="mb-1 block text-ink-2">鉴权密钥 (SharedSecret)</label>
              <SecretInput
                id="mock-accountForm-password"
                label="SP 账号鉴权密钥"
                value={accountForm.password}
                onChange={(e) => setAccountForm((p) => ({ ...p, password: e.target.value }))}
                placeholder="例如：prod-secret-123"
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-instanceId" className="mb-1 block text-ink-2">适用挡板作用域</label>
              <select
                id="mock-accountForm-instanceId"
                value={accountForm.instanceId}
                onChange={(e) => setAccountForm((p) => ({ ...p, instanceId: e.target.value }))}
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 text-ink"
              >
                <option value="*">全部挡板 (*)</option>
                {mocks.map((m) => (
                  <option key={m.id ?? m.protocol} value={m.id ?? m.protocol}>
                    {m.name} (:{m.port})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="mock-accountForm-maxConnections" className="mb-1 block text-ink-2">最大连接数 (0=不限)</label>
              <input
                id="mock-accountForm-maxConnections"
                type="number"
                min={0}
                value={accountForm.maxConnections}
                onChange={(e) =>
                  setAccountForm((p) => ({ ...p, maxConnections: Number(e.target.value) }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-maxTps" className="mb-1 block text-ink-2">账号限速 TPS (0=不限)</label>
              <input
                id="mock-accountForm-maxTps"
                type="number"
                min={0}
                value={accountForm.maxTps}
                onChange={(e) =>
                  setAccountForm((p) => ({ ...p, maxTps: Number(e.target.value) }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-dailyQuota" className="mb-1 block text-ink-2">账号日配额 (0=不限)</label>
              <input
                id="mock-accountForm-dailyQuota"
                type="number"
                min={0}
                value={accountForm.dailyQuota}
                onChange={(e) =>
                  setAccountForm((p) => ({ ...p, dailyQuota: Number(e.target.value) }))
                }
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-allowedIpsText" className="mb-1 block text-ink-2">来源 IP 白名单 (逗号分隔)</label>
              <input
                id="mock-accountForm-allowedIpsText"
                value={accountForm.allowedIpsText}
                onChange={(e) => setAccountForm((p) => ({ ...p, allowedIpsText: e.target.value }))}
                placeholder="留空不限，如 127.0.0.1,10.0.0.5"
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-sgipCallbackHost" className="mb-1 block text-ink-2">SGIP 专属回调 Host</label>
              <input
                id="mock-accountForm-sgipCallbackHost"
                value={accountForm.sgipCallbackHost}
                onChange={(e) =>
                  setAccountForm((p) => ({ ...p, sgipCallbackHost: e.target.value }))
                }
                placeholder="留空默认 / auto 取对端 IP"
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
              />
            </div>
            <div>
              <label htmlFor="mock-accountForm-sgipCallbackPort" className="mb-1 block text-ink-2">SGIP 专属回调端口</label>
              <input
                id="mock-accountForm-sgipCallbackPort"
                type="number"
                min={0}
                value={accountForm.sgipCallbackPort}
                onChange={(e) =>
                  setAccountForm((p) => ({ ...p, sgipCallbackPort: e.target.value }))
                }
                placeholder="例如：8812"
                className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
              />
            </div>
            <div className="flex items-end">
              <button type="button" className="h-8 px-3 whitespace-nowrap text-ink-2 hover:text-danger"
                onClick={() => confirm({
                  title: '放弃SP 账号草稿', detail: '将清空本次未保存的填写内容。', accept: '确认放弃',
                  run: async () => resetAccount(),
                })}>放弃填写</button>
              <button
                type="button"
                onClick={handleCreateAccount}
                className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[5px] bg-brand px-4 font-semibold text-white hover:bg-brand-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{creatingAccount ? '保存中…' : '保存 SP 账号'}</span>
              </button>
            </div>
          </fieldset>

          <div className="overflow-x-auto rounded-[8px] border border-line">
            <table className="stub-ledger w-full text-left text-xs">
              <thead className="border-b border-line bg-bench text-ink-2">
                <tr>
                  <th className="py-2.5 pl-4 pr-2 font-medium">SP 账号</th>
                  <th className="px-2 py-2.5 font-medium">作用域</th>
                  <th className="px-2 py-2.5 font-medium">密钥</th>
                  <th className="px-2 py-2.5 font-medium">最大连接</th>
                  <th className="px-2 py-2.5 font-medium">TPS / 日配额</th>
                  <th className="px-2 py-2.5 font-medium">IP 白名单</th>
                  <th className="px-2 py-2.5 font-medium">SGIP 回调路由</th>
                  <th className="py-2.5 pl-2 pr-4 text-right font-medium">状态 / 操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {accounts.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-10 text-center text-ink-3">
                      暂无 SP 账号，请添加后在挡板卡片开启「严格鉴权」校验外部接入方身份
                    </td>
                  </tr>
                ) : (
                  accounts.map((a) => (
                    <tr key={a.id} className="hover:bg-hover">
                      <td data-label="SP 账号" className="py-2.5 pl-4 pr-2 font-mono font-semibold text-ink">
                        {a.account}
                      </td>
                      <td data-label="作用域" className="px-2 py-2.5 font-mono text-ink-2">{a.instanceId}</td>
                      <td data-label="密钥" className="px-2 py-2.5 font-mono text-ink-2"><SecretText label={a.account + ' 的密钥'} value={a.password} /></td>
                      <td data-label="最大连接" className="px-2 py-2.5 font-mono text-ink-2 tabular-nums">
                        {a.maxConnections > 0 ? a.maxConnections : '不限'}
                      </td>
                      <td data-label="TPS / 日配额" className="px-2 py-2.5 font-mono text-ink-2 tabular-nums">
                        {a.maxTps && a.maxTps > 0 ? `${a.maxTps}/s` : '不限'} /{' '}
                        {a.dailyQuota && a.dailyQuota > 0 ? a.dailyQuota : '不限'}
                      </td>
                      <td data-label="IP 白名单" className="px-2 py-2.5 font-mono text-ink-2">
                        {a.allowedIps.length > 0 ? a.allowedIps.join(', ') : '全部 IP'}
                      </td>
                      <td data-label="SGIP 回调路由" className="px-2 py-2.5 font-mono text-ink-2">
                        {a.sgipCallbackHost || a.sgipCallbackPort
                          ? `${a.sgipCallbackHost || 'default'}:${a.sgipCallbackPort || 'default'}`
                          : '-'}
                      </td>
                      <td data-label="状态 / 操作" className="py-2.5 pl-2 pr-4 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleToggleAccount(a)}
                            className={`rounded-[4px] border px-2 py-0.5 text-[11px] font-medium ${
                              a.enabled
                                ? 'border-ok/35 bg-ok/10 text-ok'
                                : 'border-line bg-well text-ink-3'
                            }`}
                          >
                            {a.enabled ? '启用' : '停用'}
                          </button>
                          <button
                            type="button"
                            onClick={() => confirm({
                              title: '删除 SP 账号',
                              detail: `将永久删除账号「${a.account}」（${a.instanceId === "*" ? "全部挡板" : a.instanceId}）。该账号将无法继续用于严格鉴权。`,
                              accept: '确认删除',
                              run: () => handleDeleteAccount(a.id),
                            })}
                            title="删除 SP 账号"
                            className="rounded-[4px] p-1 text-ink-3 hover:bg-danger/10 hover:text-danger"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {workspaceTab === 'overview' && (
          <StubMonitorPanel
            telemetry={stubTelemetry}
            telemetryUnavailable={telemetryUnavailable}
            mocks={mocks}
            rulesCount={rules.filter((r) => r.enabled).length}
            accountsCount={accounts.filter((a) => a.enabled).length}
          />

      )}

      {workspaceTab === 'instances' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">实例配置</h2>
          {Object.keys(drafts).length>0&&<span className="text-xs text-warn">有 {Object.keys(drafts).length} 份实例草稿 · 仅本次会话保留</span>}
            <input type="search" aria-label="筛选挡板实例" placeholder="搜索实例、协议或端口" className="work-input w-full sm:w-72"
              value={instanceSearch} onChange={e => setInstanceSearch(e.target.value)} />
          </div>
<select aria-label="实例状态" className="work-input" value={health} onChange={e=>setHealth(e.target.value)}><option value="">全部状态</option><option value="running">运行中</option><option value="stopped">未运行</option><option value="dirty">有草稿</option></select>
<div className="instance-split">
{shownMocks.length>0&&<nav aria-label="实例列表" className="instance-list">{shownMocks.map(m=>{
 const id=m.id??m.protocol;
 return <button key={id} type="button" aria-pressed={selectedMock===m} onClick={()=>setPicked(id)}><strong>{m.name}</strong><small className="block">{PROTOCOL_META[m.protocol].label} · :{m.port} · {m.running?'运行中':'未运行'} {drafts[id]?' · 草稿':''}</small></button>
})}</nav>}
            {!shownMocks.length && <p className="text-sm text-ink-2">没有匹配的挡板实例
              <button type="button" className="ml-2 text-brand" onClick={() => {setInstanceSearch('');setHealth('')}}>清除筛选</button>
            </p>}
            {shownMocks.filter(m=>m===selectedMock).map((m) => {
              const id = m.id ?? m.protocol;
              const d = drafts[id] ?? buildDraftFromMock(m);
              const meta = PROTOCOL_META[m.protocol];
              const isStrict = m.authMode === 'strict';
              const isPerf = Boolean(m.performanceMode);
              const sessionsOpen = expandedSessionsId === id;


              return (
                <section
                  key={id}
className="min-w-0 flex flex-col justify-between rounded-[12px] border border-line bg-panel p-5 shadow-panel space-y-4"
                  style={{ borderLeftWidth: '4px', borderLeftColor: meta.color }}
                >
                  <div className="space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ProtocolBadge protocol={m.protocol} showCarrier />
                        <h2 className="truncate text-sm font-semibold text-ink">
                          {m.isBuiltin === false ? m.name : GATEWAY_ROLE_NAME[m.protocol]}
                        </h2>
                        <span
                          className={`inline-flex items-center gap-1 text-xs font-medium ${
                            m.running ? 'text-ok' : 'text-ink-3'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              m.running ? 'bg-ok' : 'bg-line-strong'
                            }`}
                          />
                          {m.running ? '运行中' : '已停止'}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-ink-3 tabular-nums">
                        <span className="font-mono text-ink-2">
                          监听 {m.host}:{m.port}
                        </span>
                        <span className="text-ink-2">
                          入站 <strong className="text-brand">{m.inboundSubmitTps ?? 0}/s</strong> · 回执{' '}
                          <strong className="text-ok">{m.outboundReportTps ?? 0}/s</strong>
                        </span>
                        {m.sgipCallbackPort !== undefined && m.sgipCallbackPort > 0 && (
                          <span className="font-mono">
                            回调 {m.sgipCallbackHost || '127.0.0.1'}:{m.sgipCallbackPort}
                            {(m.sgipCallbackPoolSize ?? 1) > 1
                              ? ` (池×${m.sgipCallbackPoolSize})`
                              : ''}
                          </span>
                        )}
                        {m.workerIsolated && (
                          <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[11px] font-medium text-brand">
                            Worker 隔离
                          </span>
                        )}
                        {(m.totalBackpressureDropped ?? 0) > 0 && (
                          <span className="text-danger">
                            背压丢弃 {m.totalBackpressureDropped}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {!m.isBuiltin && (
                        <button
                          type="button"
                          onClick={() => confirm({
                            title: '删除自定义挡板',
                            detail: `将删除「${m.name}」并关闭端口 ${m.port}。已连接的客户端将断开，此操作无法撤销。`,
                            accept: '确认删除',
                            run: () => handleDeleteInstance(m),
                          })}
                          title="删除自定义挡板"
                          className="inline-flex h-8 items-center rounded-[6px] border border-line bg-bench px-2 text-ink-3 transition-colors hover:border-danger hover:text-danger"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        onClick={() => toggleMock(m)}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-xs font-medium transition-colors ${
                          m.running
                            ? 'border-line-strong bg-panel text-ink-2 hover:border-danger hover:text-danger'
                            : 'border-brand bg-brand text-white hover:bg-brand-hover'
                        }`}
                      >
                        <Power className="h-3.5 w-3.5" />
                        <span>{m.running ? '停止网关' : '启动网关'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Mode Switches (Clean Single Row) */}
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() =>
                        saveConfig(m, { authMode: isStrict ? 'permissive' : 'strict' })
                      }
                      className={`inline-flex h-7 items-center gap-1 rounded-[5px] border px-2 font-medium transition-colors ${
                        isStrict
                          ? 'border-warn/45 bg-warn/12 text-warn'
                          : 'border-line bg-bench text-ink-2 hover:border-brand'
                      }`}
                    >
                      <KeyRound className="h-3 w-3" />
                      <span>{isStrict ? '严格鉴权' : '宽松放行'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => saveConfig(m, { performanceMode: !isPerf })}
                      className={`inline-flex h-7 items-center gap-1 rounded-[5px] border px-2 font-medium transition-colors ${
                        isPerf
                          ? 'border-brand/45 bg-brand/12 text-brand'
                          : 'border-line bg-bench text-ink-2 hover:border-brand'
                      }`}
                      title="关闭逐帧抓包解析与收件箱重组，大幅提升挡板承载外部高并发 TPS"
                    >
                      <Zap className="h-3 w-3" />
                      <span>{isPerf ? '高速模式 ON' : '全抓包调试'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setExpandedSessionsId(sessionsOpen ? null : id)}
                      className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-line bg-bench px-2 font-medium text-ink-2 transition-colors hover:border-brand hover:text-brand"
                    >
                      <Users className="h-3 w-3" />
                      <span>
                        {m.protocol.startsWith('http_')
                          ? `连接 (${m.activeTcpConnections ?? m.activeSessions})`
                          : `会话 (${m.activeSessions})`}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => saveConfig(m, { blackholeMode: !m.blackholeMode })}
                      className={`inline-flex h-7 items-center gap-1 rounded-[5px] border px-2 font-medium transition-colors ${
                        m.blackholeMode
                          ? 'border-warn bg-warn/20 text-warn'
                          : 'border-line bg-bench text-ink-2 hover:border-warn hover:text-warn'
                      }`}
                      title="实例级黑洞静音：接收报文但不回复任何响应/回执，用于验证客户端超时重连"
                    >
                      <VolumeX className="h-3 w-3" />
                      <span>{m.blackholeMode ? '黑洞 ON' : '黑洞静音'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setExpandedAdvId(expandedAdvId === id ? null : id)}
                      className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-line bg-bench px-2 font-medium text-ink-2 transition-colors hover:border-brand hover:text-brand"
                    >
                      <SlidersHorizontal className="h-3 w-3" />
                      <span>{expandedAdvId === id ? '收起高级混沌' : '心跳/分布/分片故障'}</span>
                    </button>
                  </div>

                  {sessionsOpen && (
                    <div className="rounded-[8px] border border-line bg-bench p-3 text-xs">
                      {!m.sessions || m.sessions.length === 0 ? (
                        <div className="text-ink-3">当前无活动客户端 TCP 连接</div>
                      ) : (
                        <div className="space-y-1.5 font-mono">
                          {m.sessions.map((s) => (
                            <div
                              key={s.sessionId}
                              className="flex flex-wrap items-center justify-between gap-2 text-ink-2"
                            >
                              <span>
                                {s.remoteIp}:{s.remotePort} · 账号{' '}
                                <strong className="text-ink">{s.account || '(未鉴权)'}</strong>
                              </span>
                              <span>
                                {(m.protocol.startsWith('http_')) && (
                                  <span className="mr-1.5 font-semibold text-brand">
                                    {s.tcpConnections ?? 0} TCP ·
                                  </span>
                                )}
                                收 {s.receivedCount} / 拒 {s.failedCount}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Counters Ledger */}
                  <div className="grid grid-cols-3 divide-x divide-line/70 rounded-[8px] border border-line bg-bench/50 text-center">
                    <div className="py-2">
                      <div className="text-xs text-ink-3">
                        {m.protocol.startsWith('http_')
                          ? '实时 TCP 连接'
                          : '活动会话'}
                      </div>
                      <div className="mt-0.5 text-sm font-semibold text-brand tabular-nums">
                        {m.activeTcpConnections ?? m.activeSessions}
                      </div>
                      {(m.protocol.startsWith('http_')) && (
                        <div className="mt-0.5 text-[10.5px] text-ink-3 tabular-nums">
                          在途 {m.inFlightRequests ?? 0}
                          {m.protocol === 'http_v3' &&
                            ` · 回调 ${m.callbackActiveSockets ?? 0}`}
                        </div>
                      )}
                    </div>
                    <div className="py-2">
                      <div className="text-xs text-ink-3">接收 / 拒收</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums">
                        <span className="text-ok">{m.totalReceived.toLocaleString()}</span>
                        <span className="mx-1 text-line-strong">/</span>
                        <span className="text-danger">{m.totalFailed.toLocaleString()}</span>
                      </div>
                    </div>
                    <div className="py-2">
                      <div className="text-xs text-ink-3">已推回执</div>
                      <div className="mt-0.5 text-sm font-semibold text-ink tabular-nums">
                        {m.totalReportsSent.toLocaleString()}
                      </div>
                    </div>
                  </div>

                  {/* Parameter Inputs (Consistent 3-Col Grid for Equal Card Height, 6-Col when Full-Width) */}
                  <div
className="grid grid-cols-2 items-end gap-3 sm:grid-cols-3 2xl:grid-cols-6"
                  >
                    <div>
                      <label className="mb-1 block text-xs text-ink-2">
                        Submit 延迟 (ms)
                      </label>
                      <input aria-label="Submit 延迟 (ms)"
                        type="number"
                        min={0}
                        value={d.submitDelayMs ?? 0}
                        onChange={(e) => patchDraft(m, { submitDelayMs: Number(e.target.value) })}
                        className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-ink-2">
                        延迟抖动 ±(ms)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={d.submitDelayJitterMs ?? 0}
                        onChange={(e) =>
                          patchDraft(m, { submitDelayJitterMs: Number(e.target.value) })
                        }
                        className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-ink-2">
                        Submit 失败率 (%)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={d.submitFailPct ?? 0}
                        onChange={(e) =>
                          patchDraft(m, {
                            submitFailPct: Math.min(100, Math.max(0, Number(e.target.value))),
                          })
                        }
                        className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-ink-2">
                        回执延迟 (ms)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={d.reportDelayMs ?? 0}
                        onChange={(e) => patchDraft(m, { reportDelayMs: Number(e.target.value) })}
                        className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-ink-2">
                        回执失败率 (%)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={d.reportFailPct ?? 0}
                        onChange={(e) =>
                          patchDraft(m, {
                            reportFailPct: Math.min(100, Math.max(0, Number(e.target.value))),
                          })
                        }
                        className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-ink-2">
                        限速上限 (TPS)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={d.maxTps ?? 0}
                        onChange={(e) => patchDraft(m, { maxTps: Number(e.target.value) })}
                        className="h-8 w-full rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] tabular-nums"
                      />
                    </div>
                  </div>

                  {m.protocol === 'sgip12' && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line bg-bench/60 px-3 py-2 text-xs">
                      <span className="text-ink-2">SGIP 回调连接池并发数 (1-16)</span>
                      <input
                        type="number"
                        min={1}
                        max={16}
                        value={d.sgipCallbackPoolSize ?? 1}
                        onChange={(e) =>
                          patchDraft(m, {
                            sgipCallbackPoolSize: Math.max(
                              1,
                              Math.min(16, Number(e.target.value) || 1)
                            ),
                          })
                        }
                        className="h-7 w-20 rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-xs tabular-nums"
                      />
                    </div>
                  )}

                  {isSmsHttp(m.protocol) && (
                    <div className="space-y-2 rounded-md border border-line bg-bench p-3 text-xs">
                      <div className="break-all font-medium text-ink">
                        {m.protocol === 'http_plain' ? '提交 /plain/SmsMt.php 或 /plain/SmsJson.php' : '提交 /techown/mt.php'}
                      </div>
                      <p className="break-words leading-relaxed text-ink-2">
                        {m.protocol === 'http_plain' ? '拉取 /plain/rpt.php、/plain/mo.php' : '混合拉取 /techown/mo.php'}。
                        地址留空时按账号排队待取。接收端应返回 HTTP 200 和纯文本 0。普通模式失败后可拉取。
                      </p>
                      <label className="flex items-start gap-2 text-xs leading-5">
                        <input type="checkbox" className="mt-1" checked={d.httpReliablePush}
                          onChange={e=>patchDraft(m,{httpReliablePush:e.target.checked})}/>
                        可靠推送（文件数据库） · 状态及上行持久化，失败最多尝试 5 次。关闭后暂停已有任务，可在系统性能页重推失败项。
                      </label>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="min-w-0 space-y-1">
                          <span>{m.protocol === 'http_plain' ? '单条状态报告推送方式' : '状态和上行推送方式'}</span>
                          <select value={d.httpSmsPushMethod}
                            onChange={e => patchDraft(m, { httpSmsPushMethod: e.target.value as MockDraft['httpSmsPushMethod'] })}
                            className="h-8 w-full rounded border border-line-strong bg-panel px-2">
                            <option value="g">GET 查询参数 (g)</option>
                            <option value="p">POST 表单 (p)</option>
                            <option value="gp">兼容配置 (gp，使用 GET)</option>
                          </select>
                        </label>
                        {m.protocol === 'http_plain' ? <>
                          <label className="min-w-0 space-y-1">
                            <span>批量回执条数（0 单条，1–1000 JSON）</span>
                            <input type="number" min={0} max={1000} value={d.httpPlainBatchSize}
                              onChange={e => patchDraft(m, { httpPlainBatchSize: Number(e.target.value) })}
                              className="h-8 w-full rounded border border-line-strong bg-panel px-2" />
                          </label>
                          <label className="space-y-1">
                            <span>推送账号 IUser</span>
                            <input value={d.httpPlainPushUser} maxLength={128}
                              onChange={e => patchDraft(m, { httpPlainPushUser: e.target.value })}
                              className="h-8 w-full rounded border border-line-strong bg-panel px-2" />
                          </label>
                          <div className="min-w-0 space-y-1">
                            <span>推送密码 IPass</span>
                            <SecretInput label="Plain 推送密码" value={d.httpPlainPushPassword} maxLength={128}
                              placeholder={m.httpPlainPushPasswordSet ? '已设置，留空保持原值' : '可选，仅用模拟密码'}
                              onChange={e => patchDraft(m, { httpPlainPushPassword: e.target.value, clearPushPassword: false })}
                              className="h-8 w-full rounded border border-line-strong bg-panel px-2" />
                            {m.httpPlainPushPasswordSet && (
                              <label className="flex items-center gap-1">
                                <input type="checkbox" checked={d.clearPushPassword}
                                  onChange={e => patchDraft(m, { clearPushPassword: e.target.checked, httpPlainPushPassword: '' })} />
                                保存时清除推送密码
                              </label>
                            )}
                          </div>
                          <p className="text-ink-2 sm:col-span-2">
                            上行固定用 GET。推送凭据独立于提交账号，可能出现在 URL 日志中，请仅用测试值。修改推送地址时需重填或清除已有密码。
                          </p>
                        </> : <p className="self-center text-ink-2">上行使用 dc=8，sm 为 UTF-16BE 十六进制。</p>}
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {(['httpReportCallbackUrl', 'httpMoCallbackUrl'] as const).map(key => {
                          const label = key === 'httpReportCallbackUrl' ? '状态报告推送地址' : '上行 MO 推送地址';
                          return <div key={key} className="min-w-0 space-y-1">
                            <span>{label}</span>
                            <SecretInput label={label} value={d[key]} onChange={e => patchDraft(m, { [key]: e.target.value })}
                              placeholder={'http://127.0.0.1:' + (m.protocol === 'http_plain' ? 18090 : 18091) +
                                (m.protocol === 'http_plain' ? '/plain/callback' : '/techown/callback')}
                              className="h-8 w-full rounded border border-line-strong bg-panel px-2 font-mono text-xs" />
                          </div>;
                        })}
                      </div>
                    </div>
                  )}
                  {m.protocol === 'http_v3' && (
                    <div className="space-y-2 rounded-[6px] border border-[#0891B2]/30 bg-[#0891B2]/5 p-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[#0891B2]">
                        <span className="font-semibold">
                          HTTP V3 服务端接口：/inter/sms/V3/send · /sendPersonality · /querySmsTemplate · /querySmsTemplateByCode
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={async () => {
                              const hostDisplay = m.host === '0.0.0.0' ? window.location.hostname : m.host;
                              const cardText = [
                                `【HTTP V3 短信联调接入参数】`,
                                `服务地址: http://${hostDisplay}:${m.port}`,
                                `模板发送: POST /inter/sms/V3/send`,
                                `个性发送: POST /inter/sms/V3/sendPersonality`,
                                `模板分页: POST /inter/sms/V3/querySmsTemplate`,
                                `模板详情: POST /inter/sms/V3/querySmsTemplateByCode`,
                                `鉴权方式: Header 传 appKey / timestamp(UNIX毫秒,30s内) / sign=HMAC-SHA1(appKey+timestamp, appSecret)`,
                                '请通过安全渠道单独获取鉴权密钥。',
                                `回调要求: 状态报告与上行推送 JSONArray，收到后请返回纯文本 SUCCESS`,
                              ].join('\n');
                              try {
                                await navigator.clipboard.writeText(cardText);
                                pushToast('success', '已复制客户联调接入参数，未包含密钥');
                              } catch {
                                pushToast('error', '剪贴板复制失败');
                              }
                            }}
                            className="rounded border border-[#0891B2]/40 bg-panel px-2 py-0.5 text-[11px] font-medium text-[#0891B2] hover:bg-[#0891B2]/15"
                          >
                            复制客户接入参数
                          </button>
                          <label className="inline-flex items-center gap-1.5 text-ink">
                            <input
                              type="checkbox"
                              checked={d.httpV3StrictTimestamp}
                              onChange={(e) =>
                                patchDraft(m, { httpV3StrictTimestamp: e.target.checked })
                              }
                              className="rounded border-line-strong"
                            />
                            <span>严格校验 30s 时间戳窗口</span>
                          </label>
                        </div>
                      </div>
                      {m.httpV3CallbackStats &&
                        (m.httpV3CallbackStats.successCount > 0 ||
                          m.httpV3CallbackStats.nonSuccessCount > 0) && (
                          <div className="flex flex-wrap items-center gap-3 rounded bg-panel/70 px-2.5 py-1 font-mono text-[11px] text-ink-2">
                            <span>
                              回调 SUCCESS 达标率：
                              <strong
                                className={
                                  m.httpV3CallbackStats.successRatePct >= 99 ? 'text-ok' : 'text-warn'
                                }
                              >
                                {m.httpV3CallbackStats.successRatePct}%
                              </strong>
                            </span>
                            <span>成功 {m.httpV3CallbackStats.successCount}</span>
                            <span>非 SUCCESS/异常 {m.httpV3CallbackStats.nonSuccessCount}</span>
                            <span>触发重试 {m.httpV3CallbackStats.retryCount}</span>
                          </div>
                        )}
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-ink-2">
                            状态报告推送 URL (供外部客户压测本机挡板)
                          </label>
                          <SecretInput
                            label="状态报告推送地址"
                            value={d.httpReportCallbackUrl}
                            onChange={(e) =>
                              patchDraft(m, { httpReportCallbackUrl: e.target.value })
                            }
                            placeholder="留空则优先回推客户端请求头携带地址"
                            className="h-7 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[11px] text-ink"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-ink-2">
                            上行 MO 推送 URL (供外部客户接收上行)
                          </label>
                          <SecretInput
                            label="MO 推送地址"
                            value={d.httpMoCallbackUrl}
                            onChange={(e) =>
                              patchDraft(m, { httpMoCallbackUrl: e.target.value })
                            }
                            placeholder="留空则回推活跃客户端会话地址"
                            className="h-7 w-full rounded-[5px] border border-line-strong bg-panel px-2 font-mono text-[11px] text-ink"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Advanced Chaos, Server Heartbeat, Report Distribution & Segment Fault */}
                  {expandedAdvId === id && (
                    <div className="space-y-3 rounded-[6px] border border-line bg-bench/80 p-3 text-xs">
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                        <label className="flex items-center gap-2 text-ink">
                          <input
                            type="checkbox"
                            checked={d.serverHeartbeatEnabled}
                            onChange={(e) =>
                              patchDraft(m, { serverHeartbeatEnabled: e.target.checked })
                            }
                            className="rounded border-line-strong"
                          />
                          <span>开启服务端主动心跳探活</span>
                        </label>
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-2 whitespace-nowrap">心跳间隔(s)</span>
                          <input
                            type="number"
                            min={3}
                            max={300}
                            value={d.serverHeartbeatIntervalSec}
                            onChange={(e) =>
                              patchDraft(m, {
                                serverHeartbeatIntervalSec: Math.max(3, Number(e.target.value) || 30),
                              })
                            }
                            className="h-7 w-20 rounded-[4px] border border-line-strong bg-panel px-2 font-mono tabular-nums"
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-2 whitespace-nowrap">失联次数踢断</span>
                          <input
                            type="number"
                            min={1}
                            max={20}
                            value={d.serverHeartbeatMaxMissed}
                            onChange={(e) =>
                              patchDraft(m, {
                                serverHeartbeatMaxMissed: Math.max(1, Number(e.target.value) || 3),
                              })
                            }
                            className="h-7 w-16 rounded-[4px] border border-line-strong bg-panel px-2 font-mono tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-2.5 border-t border-line/70 pt-2.5 sm:grid-cols-3">
                        <label className="flex items-center gap-2 text-ink">
                          <input
                            type="checkbox"
                            checked={d.useRealisticDist}
                            onChange={(e) => patchDraft(m, { useRealisticDist: e.target.checked })}
                            className="rounded border-line-strong"
                          />
                          <span>真实回执矩阵 (92% DELIVRD / 4% UNDELIV / 2% EXPIRED / 1% REJECTD / 1% 丢弃)</span>
                        </label>
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-2 whitespace-nowrap">长尾延迟占比(%)</span>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            value={d.reportTailDelayPct}
                            onChange={(e) =>
                              patchDraft(m, {
                                reportTailDelayPct: Math.min(100, Math.max(0, Number(e.target.value) || 0)),
                              })
                            }
                            className="h-7 w-16 rounded-[4px] border border-line-strong bg-panel px-2 font-mono tabular-nums"
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-2 whitespace-nowrap">长尾耗时(ms)</span>
                          <input
                            type="number"
                            min={0}
                            max={60000}
                            value={d.reportTailDelayMs}
                            onChange={(e) =>
                              patchDraft(m, {
                                reportTailDelayMs: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="h-7 w-24 rounded-[4px] border border-line-strong bg-panel px-2 font-mono tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-2.5">
                        <span className="font-medium text-ink">长短信分片故障注入:</span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-2">第 N 片 (0=关闭)</span>
                          <input
                            type="number"
                            min={0}
                            max={20}
                            value={d.failSegmentIndex}
                            onChange={(e) =>
                              patchDraft(m, {
                                failSegmentIndex: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="h-7 w-16 rounded-[4px] border border-line-strong bg-panel px-2 font-mono tabular-nums"
                          />
                        </div>
                        <select
                          value={d.failSegmentAction}
                          onChange={(e) =>
                            patchDraft(m, {
                              failSegmentAction: e.target.value as StubSegmentFaultAction,
                            })
                          }
                          className="h-7 rounded-[4px] border border-line-strong bg-panel px-2 text-xs text-ink"
                        >
                          <option value="none">无动作</option>
                          <option value="reject">拒收该分片 (Submit Error)</option>
                          <option value="timeout">该分片超时不回包</option>
                          <option value="report_fail">该分片回执失败</option>
                          <option value="report_drop">丢弃该分片回执</option>
                        </select>
                      </div>
                    </div>
                  )}

                  </div>
                  {/* Combined Footer */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs text-ink-3">快捷注入</span>
                      <div className="inline-flex divide-x divide-line overflow-hidden rounded-[6px] border border-line bg-bench">
                        {FAULT_PRESETS.map((preset) => (
                          <button
                            key={preset.label}
                            onClick={() => saveConfig(m, preset.patch)}
                            disabled={savingId === id}
                            className="px-2.5 py-1 text-xs text-ink-2 transition-colors hover:bg-panel hover:text-brand disabled:opacity-50"
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>

                {drafts[id]&&<button type="button" className="work-action" disabled={savingId===id} onClick={()=>confirm({title:'放弃实例草稿',detail:m.name+' 未应用的修改将丢失',accept:'确认放弃',run:async()=>{discard(id)}})}>放弃草稿</button>}
                    <button
                      onClick={() => saveConfig(m)}
                      disabled={savingId === id}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-line-strong bg-bench px-3 text-xs font-medium text-ink transition-colors hover:border-brand hover:bg-panel hover:text-brand"
                    >
                      <Save className="h-3.5 w-3.5 text-brand" />
                      <span>应用模拟参数</span>
                    </button>
                  </div>
                </section>
              );
            })}
          </div>

        </>
      )}

      {workspaceTab === 'messages' && (
        <>
      <section className="scroll-mt-24 rounded-[10px] border border-line bg-panel p-4 shadow-panel space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-ink">上行短信 (MO) 反向推送模拟</h2>
            <p className="text-xs text-ink-3">
              模拟手机终端向运营商网关回复短信（如 TD 退订、上行验证码、长上行回复），经 DELIVER 帧推送至本平台记录
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {[
              { label: 'TD退订', text: 'TD' },
              { label: '回复确认', text: 'YES 确认续费' },
              { label: 'Emoji回复', text: '收到感谢 🎉👍' },
              {
                label: '长上行拆分',
                text: '上行长短信测试：这是一段超过70个字符的手机终端回复内容，用于验证网关反向拆片与DELIVER重组是否正确无损！',
              },
            ].map((q) => (
              <button
                key={q.label}
                type="button"
                onClick={() => setMoContent(q.text)}
                className="rounded-[4px] border border-line bg-bench px-2 py-0.5 text-ink-2 hover:border-brand hover:text-brand"
              >
                {q.label}
              </button>
            ))}
          </div>
        </div>

        {isSmsHttp(moProto) && (
          <label className="flex flex-wrap items-center gap-2 text-xs text-ink-2">上行来源挡板
            <select className="h-8 max-w-full rounded border border-line bg-panel px-2" value={moInstanceId}
              onChange={e => { setMoInstanceId(e.target.value); setMoTargetSessionId(''); }}>
              <option value="">按协议选择首个实例</option>
              {mocks.filter(m => m.protocol === moProto).map(m =>
                <option key={m.id} value={m.id}>{m.name} (:{m.port})</option>)}
            </select>
            未设置推送地址时，请填写接收账号，并保持压测端在线拉取。
          </label>
        )}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[130px_140px_130px_140px_minmax(0,1fr)_auto]">
          <select
            aria-label="上行协议" value={moProto}
            onChange={(e) => { setMoProto(e.target.value as ProtocolType); setMoInstanceId(''); setMoTargetSessionId(''); }}
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 text-xs text-ink"
          >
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
            value={moSrcPhone}
            onChange={(e) => setMoSrcPhone(e.target.value)}
            placeholder="主叫手机号"
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-xs text-ink tabular-nums"
          />
          <input
            value={moDestId}
            onChange={(e) => setMoDestId(e.target.value)}
            placeholder="目的特服号"
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-xs text-ink tabular-nums"
          />
          <input
            value={moTargetAccount}
            onChange={(e) => setMoTargetAccount(e.target.value)}
            placeholder="定向 SP 账号(可选)"
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-2.5 font-mono text-xs text-ink"
          />
          <input
            value={moContent}
            onChange={(e) => setMoContent(e.target.value)}
            placeholder="输入上行回复内容..."
            className="h-9 rounded-[6px] border border-line-strong bg-panel px-3 text-xs text-ink"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handlePushMo}
              disabled={moPushing}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[6px] bg-brand px-3.5 text-xs font-semibold text-white hover:bg-brand-hover disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              <span>{moPushing ? '推送中...' : '推送上行 MO'}</span>
            </button>
            <button
              type="button"
              onClick={() => setMoBatchOpen((v) => !v)}
              className={`h-9 rounded-[6px] border px-2.5 text-xs font-medium ${
                moBatchOpen || moBatchStatus?.running
                  ? 'border-brand bg-brand/10 text-brand'
                  : 'border-line-strong bg-bench text-ink-2 hover:text-ink'
              }`}
            >
              批量压测
            </button>
          </div>
        </div>

        {(moBatchOpen || moBatchStatus?.running) && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-[6px] border border-line bg-bench p-3 text-xs">
            <span className="font-medium text-ink">批量 MO 发生器:</span>
            <div className="flex items-center gap-1">
              <span className="text-ink-2">前缀</span>
              <input
                value={moBatchPrefix}
                onChange={(e) => setMoBatchPrefix(e.target.value)}
                className="h-7 w-24 rounded border border-line-strong bg-panel px-2 font-mono"
              />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-ink-2">总条数</span>
              <input
                type="number"
                min={1}
                max={50000}
                value={moBatchCount}
                onChange={(e) => setMoBatchCount(Number(e.target.value))}
                className="h-7 w-20 rounded border border-line-strong bg-panel px-2 font-mono tabular-nums"
              />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-ink-2">速率/s</span>
              <input
                type="number"
                min={1}
                max={2000}
                value={moBatchRate}
                onChange={(e) => setMoBatchRate(Number(e.target.value))}
                className="h-7 w-16 rounded border border-line-strong bg-panel px-2 font-mono tabular-nums"
              />
            </div>
            <input
              value={moTargetSessionId}
              onChange={(e) => setMoTargetSessionId(e.target.value)}
              placeholder="定向 SessionId(可选)"
              className="h-7 w-36 rounded border border-line-strong bg-panel px-2 font-mono"
            />
            {moBatchStatus?.running ? (
              <button
                type="button"
                disabled={moBatchBusy}
                onClick={handleStopMoBatch}
                className="inline-flex h-7 items-center gap-1 rounded bg-danger px-3 font-medium text-white hover:opacity-90"
              >
                <Square className="h-3 w-3" />
                <span>停止 ({moBatchStatus.sent}/{moBatchStatus.total})</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={moBatchBusy}
                onClick={handleStartMoBatch}
                className="inline-flex h-7 items-center gap-1 rounded bg-brand px-3 font-medium text-white hover:bg-brand-hover"
              >
                <Send className="h-3 w-3" />
                <span>启动批量推送</span>
              </button>
            )}
            {moBatchStatus && !moBatchStatus.running && moBatchStatus.total > 0 && (
              <span className="font-mono text-[11px] text-ink-3">
                最近完成: 成功 {moBatchStatus.sent} / 失败 {moBatchStatus.failed}
              </span>
            )}
          </div>
        )}
      </section>

      {/* Mock Inbox (MT + MO Tabs) */}
      <section className="scroll-mt-24 rounded-[10px] border border-line bg-panel shadow-panel">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex flex-wrap items-center rounded-[6px] border border-line bg-well p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setInboxTab('mt')}
                className={`rounded-[4px] px-3 py-1 font-medium transition-colors ${
                  inboxTab === 'mt' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
              >
                下行收件箱 MT ({filteredInbox.length})
              </button>
              <button
                type="button"
                onClick={() => setInboxTab('mo')}
                className={`rounded-[4px] px-3 py-1 font-medium transition-colors ${
                  inboxTab === 'mo' ? 'bg-panel text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
                }`}
              >
                上行 MO 记录 ({filteredMoInbox.length})
              </button>
            </div>
            <span className="text-xs text-ink-3">
              {inboxTab === 'mt'
                ? '自动重组长短信，点击可展开各分片 UDH/Hex'
                : '接收网关推送的 DELIVER / MO 上行短信并自动重组'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={filterProto}
              onChange={(e) => setFilterProto(e.target.value)}
              className="rounded-[5px] border border-line-strong bg-panel px-2.5 py-1.5 text-xs text-ink"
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
            <button
              onClick={() => confirm({
                title: inboxTab === 'mt' ? '清空下行收件箱' : '清空上行 MO 记录',
                detail: '将清空所有协议的' + (inboxTab === 'mt' ? '下行收件箱' : '上行 MO 记录') +
                  '，包括当前筛选隐藏的记录。持久化历史仍会保留。',
                accept: '确认清空',
                run: async () => {
                  if (inboxTab === 'mt') await api.clearMockInbox();
                  else await api.clearMoInbox();
                  onRefresh();
                  pushToast('info', inboxTab === 'mt' ? '已清空下行收件箱' : '已清空上行 MO 记录');
                },
              })}
              className="inline-flex items-center gap-1 rounded-[6px] border border-line-strong bg-panel px-3 py-1.5 text-xs font-medium text-ink-2 transition-colors hover:bg-bench"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{inboxTab === 'mt' ? '清空收件箱' : '清空 MO'}</span>
            </button>
          </div>
        </div>

        {inboxTab === 'mo' ? (
          <div className="divide-y divide-line">
            {filteredMoInbox.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-bench text-ink-3">
                  <Inbox className="h-5 w-5" />
                </div>
                <p className="mt-3 text-xs font-medium text-ink-2">暂无上行 MO 记录</p>
                <p className="mt-1 text-xs text-ink-3">
                  可在上方使用「推送上行 MO」验证网关 DELIVER 推送与长上行重组能力
                </p>
              </div>
            ) : (
              filteredMoInbox.slice(0, 50).map((mo) => (
                <div key={mo.id} className="px-4 py-3 hover:bg-hover">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <ProtocolBadge protocol={mo.protocol} />
                        <span className="font-mono font-medium text-ink tabular-nums">
                          {mo.srcPhone} → {mo.destId}
                        </span>
                        <span className="font-mono text-[11px] text-ink-3">
                          Fmt={mo.msgFmt}
                        </span>
                        {mo.isLongSms && (
                          <span className="rounded-[4px] border border-ok/30 bg-ok/10 px-1.5 py-0.5 font-mono text-[11px] text-ok">
                            上行长短信已重组
                          </span>
                        )}
                      </div>
                      <div className="text-sm text-ink whitespace-pre-wrap break-all">
                        {mo.text}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">
                      {new Date(mo.receivedAt).toLocaleTimeString('zh-CN')}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        ) : (
        <div className="divide-y divide-line">
          {filteredInbox.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-bench text-ink-3">
                <Inbox className="h-5 w-5" />
              </div>
              <p className="mt-3 text-xs font-medium text-ink-2">暂无网关收件记录</p>
              <p className="mt-1 text-xs text-ink-3">
                前往「场景实验室」或「压测编排」发送短信后，此处将实时展示并重组长短信内容
              </p>
            </div>
          ) : (
            filteredInbox.slice(0, 50).map((item) => {
              const expanded = expandedId === item.id;
              return (
                <div key={item.id} className="px-4 py-3 hover:bg-hover">
                  <button
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    className="flex w-full items-start justify-between gap-3 text-left"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2.5 text-xs">
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-ink-3" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-ink-3" />
                        )}
                        <ProtocolBadge protocol={item.protocol} />
                        <span className="font-mono font-medium text-ink tabular-nums">
                          {item.phone}
                        </span>
                        <span className="text-ink-3">{item.encodingName}</span>
                        {item.isLongSms && (
                          <span
                            className={`rounded-[4px] border px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                              item.completed
                                ? 'border-ok/30 bg-ok/10 text-ok'
                                : 'border-warn/30 bg-warn/10 text-warn'
                            }`}
                          >
                            长短信 {item.receivedParts}/{item.totalParts} (Ref {item.refNum})
                          </span>
                        )}
                      </div>
                      <div className="pl-5 text-sm text-ink whitespace-pre-wrap break-all">
                        {item.text}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">
                      {new Date(item.updatedAt).toLocaleTimeString('zh-CN')}
                    </span>
                  </button>

                  {expanded && (
                    <div className="mt-3 space-y-2 pl-5">
                      {item.segments.map((seg, idx) => (
                        <div
                          key={`${seg.seq}-${idx}`}
                          className="rounded-[5px] border border-scope-line bg-scope-canvas p-2.5 font-mono text-[11px] text-scope-ink"
                        >
                          <div className="flex flex-wrap gap-3 text-scope-ink-3">
                            <span className="font-semibold text-scope-sky">
                              分片 {seg.seq}/{seg.total} ({seg.rawLength}B)
                            </span>
                            {seg.udhHex && (
                              <span className="text-scope-warn">UDH {seg.udhHex}</span>
                            )}
                          </div>
                          <div className="mt-1 break-all text-scope-ok">{seg.bodyHex}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        )}
      </section>
        </>
      )}

      {/* New Stub Instance Modal */}
      {newInstanceOpen && (
        <EditDialog label="新增自定义运营商挡板端口" onClose={() => setNewInstanceOpen(false)} busy={creatingInstance}>
          <fieldset disabled={creatingInstance} className="max-h-[90dvh] min-w-0 w-full max-w-md overflow-y-auto rounded-[12px] border border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">新增自定义运营商挡板端口</h2>
              <CloseEditDialog
                aria-label="关闭新增挡板端口"
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-4 w-4" />
              </CloseEditDialog>
            </div>
            <div className="space-y-3 p-5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-ink-3">快速预设：</span>
                {(['http_plain', 'http_techown'] as const).map(protocol => (
                  <button key={protocol} type="button" onClick={() => setNewInstForm(p => ({
                    ...p, protocol, name: 'HTTP ' + SMS_HTTP[protocol].label + ' 挡板', port: SMS_HTTP[protocol].port,
                  }))} className="rounded border border-line bg-bench px-2 py-0.5 text-[11px] text-ink-2 hover:border-brand hover:text-brand">
                    {SMS_HTTP[protocol].label} (:{SMS_HTTP[protocol].port})
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setNewInstForm((p) => ({
                      ...p,
                      protocol: 'smpp34',
                      name: '国际 SMPP 3.4 挡板',
                      port: 2775,
                    }))
                  }
                  className="rounded border border-line bg-bench px-2 py-0.5 text-[11px] text-ink-2 hover:border-brand hover:text-brand"
                >
                  SMPP 3.4 (:2775)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setNewInstForm((p) => ({
                      ...p,
                      protocol: 'http_gw',
                      name: 'HTTP/HTTPS 短信网关挡板',
                      port: 8088,
                    }))
                  }
                  className="rounded border border-line bg-bench px-2 py-0.5 text-[11px] text-ink-2 hover:border-brand hover:text-brand"
                >
                  HTTP 网关 (:8088)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setNewInstForm((p) => ({
                      ...p,
                      protocol: 'http_v3',
                      name: '新短信平台 HTTP V3 挡板',
                      port: 8089,
                    }))
                  }
                  className="rounded border border-[#0891B2]/40 bg-[#0891B2]/10 px-2 py-0.5 text-[11px] font-medium text-[#0891B2] hover:bg-[#0891B2]/20"
                >
                  HTTP V3 新短信平台 (:8089)
                </button>
              </div>
              <div>
                <label htmlFor="mock-newInstForm-name" className="mb-1 block text-ink-2">挡板名称</label>
                <input
                  id="mock-newInstForm-name"
                  value={newInstForm.name}
                  onChange={(e) => setNewInstForm((p) => ({ ...p, name: e.target.value }))}
                  className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 text-ink"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="mock-newInstForm-protocol" className="mb-1 block text-ink-2">协议</label>
                  <select
                    id="mock-newInstForm-protocol"
                    value={newInstForm.protocol}
                    onChange={(e) =>
                      setNewInstForm((p) => ({
                        ...p,
                        protocol: e.target.value as ProtocolType,
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 text-ink"
                  >
                    <option value="cmpp2">CMPP 2.0</option>
                    <option value="cmpp3">CMPP 3.0</option>
                    <option value="sgip12">SGIP 1.2</option>
                    <option value="smgp3">SMGP 3.0</option>
                    <option value="smpp34">SMPP 3.4 (国际)</option>
                    <option value="http_plain">HTTP Plain</option>
                      <option value="http_techown">HTTP Techown</option>
                    <option value="http_gw">HTTP 网关 (JSON API)</option>
                    <option value="http_v3">HTTP V3 (新短信平台 /inter/sms/V3)</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="mock-newInstForm-port" className="mb-1 block text-ink-2">监听端口</label>
                  <input
                    id="mock-newInstForm-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={newInstForm.port}
                    onChange={(e) =>
                      setNewInstForm((p) => ({ ...p, port: Number(e.target.value) }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="mock-newInstForm-host" className="mb-1 block text-ink-2">绑定地址 Host</label>
                  <input
                    id="mock-newInstForm-host"
                    value={newInstForm.host}
                    onChange={(e) => setNewInstForm((p) => ({ ...p, host: e.target.value }))}
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
                  />
                </div>
                <div>
                  <label htmlFor="mock-newInstForm-authMode" className="mb-1 block text-ink-2">鉴权模式</label>
                  <select
                    id="mock-newInstForm-authMode"
                    value={newInstForm.authMode}
                    onChange={(e) =>
                      setNewInstForm((p) => ({
                        ...p,
                        authMode: e.target.value as 'permissive' | 'strict',
                      }))
                    }
                    className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2 text-ink"
                  >
                    <option value="permissive">宽松全放行</option>
                    <option value="strict">严格 SP 鉴权</option>
                  </select>
                </div>
              </div>
              {newInstForm.protocol === 'sgip12' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="mock-newInstForm-sgipCallbackHost" className="mb-1 block text-ink-2">SGIP 回调 Host</label>
                    <input
                      id="mock-newInstForm-sgipCallbackHost"
                      value={newInstForm.sgipCallbackHost}
                      onChange={(e) =>
                        setNewInstForm((p) => ({ ...p, sgipCallbackHost: e.target.value }))
                      }
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink"
                    />
                  </div>
                  <div>
                    <label htmlFor="mock-newInstForm-sgipCallbackPort" className="mb-1 block text-ink-2">SGIP 回调端口</label>
                    <input
                      id="mock-newInstForm-sgipCallbackPort"
                      type="number"
                      value={newInstForm.sgipCallbackPort}
                      onChange={(e) =>
                        setNewInstForm((p) => ({
                          ...p,
                          sgipCallbackPort: Number(e.target.value),
                        }))
                      }
                      className="h-8 w-full rounded-[5px] border border-line-strong bg-panel px-2.5 font-mono text-ink tabular-nums"
                    />
                  </div>
                </div>
              )}
              <label className="flex items-center gap-2 pt-1 text-ink">
                <input
                  type="checkbox"
                  checked={newInstForm.performanceMode}
                  onChange={(e) =>
                    setNewInstForm((p) => ({ ...p, performanceMode: e.target.checked }))
                  }
                  className="rounded border-line-strong"
                />
                <span>开启高速压测挡板模式（关闭逐帧抓包与收件箱重组）</span>
              </label>
            </div>
            <div className="flex justify-end gap-2 border-t border-line bg-bench px-5 py-3">
              <CloseEditDialog
                className="h-8 rounded-[5px] border border-line-strong bg-panel px-3 text-xs text-ink-2 hover:text-ink"
              >
                取消
              </CloseEditDialog>
              <button
                type="button"
                onClick={handleCreateInstance}
                className="h-8 rounded-[5px] bg-brand px-4 text-xs font-semibold text-white hover:bg-brand-hover"
              >
                创建并启动
              </button>
            </div>
          </fieldset>
        </EditDialog>
      )}

      {/* Bulk JSON/CSV Import Modal */}
      {importModal && (
        <EditDialog label="批量导入" onClose={() => setImportModal(null)} busy={importBusy} dirty={Boolean(importModal.content)}>
          <fieldset disabled={importBusy} className="max-h-[90dvh] min-w-0 w-full max-w-lg overflow-y-auto rounded-[12px] border border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">
                批量导入{importModal.kind === 'accounts' ? ' SP 鉴权账号' : '挡板响应规则'}
              </h2>
              <CloseEditDialog
                aria-label="关闭批量导入"
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-4 w-4" />
              </CloseEditDialog>
            </div>
            <div className="space-y-3 p-5 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-ink-2">格式：</span>
                {(['json', 'csv'] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setImportModal((p) => (p ? { ...p, format: fmt, partialImport: p.format === fmt ? p.partialImport : undefined } : null))}
                    className={`rounded border px-2.5 py-1 font-mono uppercase ${
                      importModal.format === fmt
                        ? 'border-brand bg-brand text-white'
                        : 'border-line bg-bench text-ink-2'
                    }`}
                  >
                    {fmt}
                  </button>
                ))}
              </div>
              {importModal.partialImport && (
                <p role="alert" className="text-danger">{importModal.partialImport}</p>
              )}
              <ImportText
                sensitive={importModal.kind === 'accounts'}
                rows={8}
                value={importModal.content}
                onChange={(e) =>
                  setImportModal((p) => (p ? { ...p, content: e.target.value, partialImport: undefined } : null))
                }
                placeholder={
                  importModal.format === 'json'
                    ? '粘贴导出的 JSON 数组...'
                    : importModal.kind === 'accounts'
                      ? 'instanceId,account,password,maxConnections,maxTps,dailyQuota,enabled\n*,sp_01,secret1,10,500,100000,true'
                      : 'name,instanceId,priority,enabled,phonePattern,submitAction,reportAction\n黑名单,*,10,true,13800002*,accept,fail'
                }
                className="w-full rounded-[6px] border border-line-strong bg-bench p-3 font-mono text-[11px] text-ink"
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-line bg-bench px-5 py-3">
              <CloseEditDialog
                className="h-8 rounded-[5px] border border-line-strong bg-panel px-3 text-xs text-ink-2"
              >
                取消
              </CloseEditDialog>
              <button
                type="button"
                disabled={Boolean(importModal.partialImport)}
                onClick={handleBulkImport}
                className="h-8 rounded-[5px] bg-brand px-4 text-xs font-semibold text-white hover:bg-brand-hover disabled:opacity-50"
              >
                执行批量导入
              </button>
            </div>
          </fieldset>
        </EditDialog>
      )}

      {/* External Integration Guide Modal */}
      {guideOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setGuideOpen(false);
          }}
        >
          <div className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-[12px] border border-line bg-panel shadow-2xl">
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">
                外部压测客户端接入运营商挡板指南
              </h2>
              <button
                type="button"
                onClick={() => setGuideOpen(false)}
                className="rounded-[5px] p-1 text-ink-3 hover:bg-well hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-5 text-xs leading-relaxed text-ink-2">
              <div>
                <h3 className="mb-1.5 font-semibold text-ink">1. 当前在线协议挡板接入端点</h3>
                <div className="space-y-1 rounded-[6px] border border-line bg-bench p-3 font-mono text-[11px]">
                  {mocks.map((m) => (
                    <div key={m.id ?? m.protocol} className="flex justify-between gap-2">
                      <span>
                        [{m.protocol.toUpperCase()}] {m.name}
                      </span>
                      <span className="text-ink">
                        {m.host}:{m.port} ({m.authMode === 'strict' ? '严格鉴权' : '宽松放行'})
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <h3 className="mb-1.5 font-semibold text-ink">2. 跨机器压测 / 纯挡板部署要点</h3>
                <ul className="list-disc space-y-1 pl-4">
                  <li>点击上方「开放外部监听 (0.0.0.0)」或以环境变量 <code className="text-ink">SMS_LAB_MOCK_HOST=0.0.0.0</code> 启动。</li>
                  <li>使用 <code className="text-ink">SMS_LAB_MODE=stub</code>（或 <code className="text-ink">node backend/dist/index.js --stub-only</code>）即以纯挡板模式自动开放 <code className="text-ink">0.0.0.0</code>。</li>
                  <li>若外部客户端校验网关回签（如 Java CMPP SDK），请在「SP 鉴权账号」录入双方约定的密钥。</li>
                  <li>压测 &gt; 5,000 TPS 时建议在挡板卡片开启「高速挡板模式 ON」，避免逐帧抓包与收件箱占用 CPU。</li>
                </ul>
              </div>
              <div>
                <h3 className="mb-1.5 font-semibold text-ink">3. 自动化压测编排 REST API</h3>
                <pre className="overflow-x-auto rounded-[6px] border border-scope-line bg-scope-canvas p-3 font-mono text-[11px] text-scope-ink">{`# 清零统计与规则命中计数
POST /api/stub/reset-stats

# 动态注入按手机号规则（例如 13800003* 超时不回包）
POST /api/stub/rules

# 实时采集外部压测入站 TPS 与活动会话
GET  /api/stub/telemetry
GET  /metrics

# 自动化断言挡板是否收到指定手机号或关键字短信
GET  /api/stub/inbox/search?phone=13800138001&keyword=验证码`}</pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
