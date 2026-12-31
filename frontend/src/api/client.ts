import type { DispatchTarget } from '@sms-lab/shared';
import type {
  AuditLogEntry,
  CapturedPacket,
  ChannelConfig,
  ChannelPoolStatus,
  ConformanceSuiteResult,
  EncodingMode,
  EncodingPreviewResult,
  FailedSample,
  HttpV3CallbackReceiverConfig,
  HttpV3CallbackReceiverStatus,
  HttpV3DiagnosticResult,
  HttpV3ErrorCodeItem,
  HttpV3IdempotencyTestResult,
  LoadTestConfig,
  LoadTestPlan,
  MetricsSnapshot,
  MoBatchJobStatus,
  MoMessageItem,
  MockGatewayConfig,
  MockInboxItem,
  PaginatedResult,
  ProtocolType,
  SingleSendRequest,
  SingleSendResult,
  SmsTemplate,
  StubAccount,
  StubAlertConfig,
  StubArchiveDetail,
  StubArchiveRecord,
  StubEventRecord,
  StubMoRecord,
  StubRetentionConfig,
  StubRule,
  StubStorageStats,
  StubTelemetryRollupPoint,
  StubTelemetrySnapshot,
  TestRunRecord,
  UdhMode,
} from '@sms-lab/shared';

const AUTH_STORAGE_KEY = 'sms-lab-auth-token';

export function getStoredAuthToken(): string {
  try {
    return sessionStorage.getItem(AUTH_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setStoredAuthToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      sessionStorage.setItem(AUTH_STORAGE_KEY, trimmed);
    } else {
      sessionStorage.removeItem(AUTH_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getStoredAuthToken();
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : {};
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      setStoredAuthToken('');
      window.dispatchEvent(new CustomEvent('sms-lab-auth-required'));
    }
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (typeof data.error === 'string') {
        msg = data.error;
      } else if (data.error?.fieldErrors) {
        const parts = Object.entries(data.error.fieldErrors as Record<string, string[]>)
          .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
          .map(([k, arr]) => `${k}: ${arr.join(', ')}`);
        msg = parts.length > 0 ? parts.join('；') : JSON.stringify(data.error);
      } else {
        msg = '操作失败 (HTTP ' + res.status + ')';
      }
    } catch {
      // ignore
    }
    throw Object.assign(new Error(msg), { status: res.status });
  }
  const result = await res.json();
  if (init?.method === 'DELETE' && result?.ok === false) {
    throw new Error(result.error || '删除未成功，记录可能已经变更，请刷新后重试');
  }
  return result as T;
}

export async function downloadAuthenticated(
  url: string,
  fallbackFilename: string
): Promise<void> {
  const token = getStoredAuthToken();
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      setStoredAuthToken('');
      window.dispatchEvent(new CustomEvent('sms-lab-auth-required'));
    }
    throw new Error(`导出失败 (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const disp = res.headers.get('content-disposition') ?? '';
  const match = disp.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  const filename = match ? decodeURIComponent(match[1].replace(/"/g, '')) : fallbackFilename;
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
}

export const api = {
  authStatus: () =>
    request<{ authRequired: boolean; authenticated: boolean;restricted?:boolean }>('/api/auth/status'),
  listAuditLogs: (limit = 100) =>
    request<AuditLogEntry[]>(`/api/audit-logs?limit=${limit}`),
  health: () =>
    request<{
      ok: boolean;
      version?: string;
      mode?: 'full' | 'stub';
      timestamp?: string;
      runningLoadTest: boolean;
      mockGateways: Array<{
        id?: string;
        protocol: ProtocolType;
        running: boolean;
        host?: string;
        port: number;
      }>;
    }>('/api/health'),

  // Channels
  listChannels: () => request<ChannelConfig[]>('/api/channels'),
  getChannelPoolStatus: () => request<ChannelPoolStatus[]>('/api/channels/pool-status'),
  createChannel: (body: Partial<ChannelConfig>) =>
    request<ChannelConfig>('/api/channels', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateChannel: (id: string, body: Partial<ChannelConfig>) =>
    request<ChannelConfig>(`/api/channels/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteChannel: (id: string) =>
    request<{ ok: boolean }>(`/api/channels/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  setChannelEnabled: (id: string, enabled: boolean) =>
    request<{ channel: ChannelConfig; disconnectedCount: number; stoppedRun: boolean }>(
      `/api/channels/${encodeURIComponent(id)}/enabled`,
      {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      }
    ),
  connectChannel: (id: string) =>
    request<{ channel: ChannelConfig; poolStatus?: ChannelPoolStatus }>(
      `/api/channels/${encodeURIComponent(id)}/connect`,
      { method: 'POST' }
    ),
  disconnectChannel: (id: string) =>
    request<{
      channel: ChannelConfig;
      disconnectedCount: number;
      poolStatus?: ChannelPoolStatus;
    }>(`/api/channels/${encodeURIComponent(id)}/disconnect`, { method: 'POST' }),
  testChannel: (id: string) =>
    request<{ ok: boolean; latencyMs: number; message: string }>(
      `/api/channels/${encodeURIComponent(id)}/test`,
      { method: 'POST' }
    ),

  // Templates
  listTemplates: () => request<SmsTemplate[]>('/api/templates'),
  createTemplate: (body: Partial<SmsTemplate>) =>
    request<SmsTemplate>('/api/templates', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateTemplate: (id: string, body: Partial<SmsTemplate>) =>
    request<SmsTemplate>(`/api/templates/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteTemplate: (id: string) =>
    request<{ ok: boolean }>(`/api/templates/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Plans
  listPlans: () => request<LoadTestPlan[]>('/api/plans'),
  createPlan: (body: { id?: string; name: string; description?: string; config: LoadTestConfig }) =>
    request<LoadTestPlan>('/api/plans', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePlan: (
    id: string,
    body: { name: string; description?: string; config: LoadTestConfig }
  ) =>
    request<LoadTestPlan>(`/api/plans/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deletePlan: (id: string) =>
    request<{ ok: boolean }>(`/api/plans/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Codec & Single Send
  previewCodec: (body: {
    content: string;
    encodingMode: EncodingMode;
    udhMode: UdhMode;
    normalizeCrlf?: boolean;
  }) =>
    request<EncodingPreviewResult>('/api/codec/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  sendSingle: (body: SingleSendRequest & { expectedTargets: DispatchTarget[] }) =>
    request<SingleSendResult>('/api/send-single', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runConformance: (body: {
    expectedTargets: DispatchTarget[];
    channelId: string;
    phone?: string;
    waitReportMs?: number;
  }) =>
    request<ConformanceSuiteResult>('/api/conformance/run', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Load Tests
  getActiveLoadTest: (runId?: string) =>
    request<{
      running: boolean;
      run: TestRunRecord | null;
      runs?: Array<{ run: TestRunRecord; latestSnapshot: MetricsSnapshot | null }>;
      latestSnapshot: MetricsSnapshot | null;
      snapshots?: MetricsSnapshot[];
    }>(runId ? `/api/load-tests/active?runId=${encodeURIComponent(runId)}` : '/api/load-tests/active'),
  getActiveFailures: (runId?: string) =>
    request<FailedSample[]>(
      runId
        ? `/api/load-tests/active/failures?runId=${encodeURIComponent(runId)}`
        : '/api/load-tests/active/failures'
    ),
  startLoadTest: (config: LoadTestConfig, expectedTargets: DispatchTarget[]) =>
    request<TestRunRecord>('/api/load-tests/start', {
      method: 'POST',
      body: JSON.stringify({ ...config, expectedTargets }),
    }),
  stopLoadTest: (runId?: string) =>
    request<{ ok: boolean }>('/api/load-tests/stop', {
      method: 'POST',
      body: JSON.stringify(runId ? { runId } : {}),
    }),
  updateRunningQps: (targetQps: number, runId?: string) =>
    request<{ ok: boolean; targetQps: number }>('/api/load-tests/qps', {
      method: 'POST',
      body: JSON.stringify(runId ? { targetQps, runId } : { targetQps }),
    }),
  listReceipts: (params: URLSearchParams) =>
    request<import('@sms-lab/shared').ReceiptPage>('/api/receipts?' + params.toString()),
  receiptHistory: (id: number, offset: number) =>
    request<import('@sms-lab/shared').ReceiptHistory>(`/api/receipts/${id}/history?offset=${offset}&limit=20`),
  resolveReceipt: (id: number, eventId: number, approve: boolean) =>
    request<{ status: string }>(`/api/receipts/${id}/resolve`, {
      method: 'POST', body: JSON.stringify({ eventId, approve }),
    }),
  associateReceipts: (runId: string, channelId: string, targets: { id: string; phone: string }[]) =>
    request<{ registered: number; credited: number }>('/api/receipts/associate', {
      method: 'POST', body: JSON.stringify({ runId, channelId, targets }),
    }),
  listRuns: (params?:URLSearchParams) => request<TestRunRecord[]>('/api/load-tests'+(params?'?'+params:'')),
  resolveBatch:(items:{id:number;eventId:number}[],approve:boolean)=>request<{count:number}>('/api/receipts/resolve-batch',{method:'POST',body:JSON.stringify({items,approve})}),
  getRunDetail: (id: string) =>
    request<{ run: TestRunRecord; snapshots: MetricsSnapshot[] }>(
      `/api/load-tests/${encodeURIComponent(id)}`
    ),
  deleteRun: (id: string) =>
    request<{ ok: boolean }>(`/api/load-tests/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Mock Gateways
  listMocks: () => request<MockGatewayConfig[]>('/api/mock'),
  startMock: (protocol: ProtocolType) =>
    request<MockGatewayConfig>(`/api/mock/${protocol}/start`, { method: 'POST' }),
  stopMock: (protocol: ProtocolType) =>
    request<MockGatewayConfig>(`/api/mock/${protocol}/stop`, { method: 'POST' }),
  updateMock: (protocol: ProtocolType, patch: Partial<MockGatewayConfig>) =>
    request<MockGatewayConfig>(`/api/mock/${protocol}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  listMockInbox: (protocol?: ProtocolType) =>
    request<MockInboxItem[]>(
      `/api/mock/inbox${protocol ? `?protocol=${protocol}` : ''}`
    ),
  clearMockInbox: () => request<{ ok: boolean }>('/api/mock/inbox', { method: 'DELETE' }),
  pushMockMo: (
    protocol: ProtocolType,
    body: {
      srcPhone: string;
      destId: string;
      content: string;
      encodingMode?: EncodingMode;
      udhMode?: UdhMode;
      targetAccount?: string;
      targetSessionId?: string;
      instanceId?: string;
    }
  ) =>
    request<{ ok: boolean; pushedSegments: number }>(`/api/mock/${protocol}/push-mo`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listMoInbox: (protocol?: ProtocolType) =>
    request<MoMessageItem[]>(`/api/mo-inbox${protocol ? `?protocol=${protocol}` : ''}`),
  clearMoInbox: () => request<{ ok: boolean }>('/api/mo-inbox', { method: 'DELETE' }),

  // Carrier Stub Instances, Accounts & Rule Engine
  listStubInstances: () => request<MockGatewayConfig[]>('/api/stub/instances'),
  createStubInstance: (body: {
    id?: string;
    protocol: ProtocolType;
    name: string;
    host?: string;
    port: number;
    enabled?: boolean;
    authMode?: 'permissive' | 'strict';
    defaultSecret?: string;
    performanceMode?: boolean;
    submitDelayMs?: number;
    submitDelayJitterMs?: number;
    slowResponseRate?: number;
    slowResponseDelayMs?: number;
    submitFailRate?: number;
    submitErrorCode?: number;
    reportDelayMs?: number;
    reportFailRate?: number;
    reportErrorStat?: string;
    maxTps?: number;
    sgipCallbackHost?: string;
    sgipCallbackPort?: number;
    sgipCallbackPoolSize?: number;
    httpReportCallbackUrl?: string;
    httpMoCallbackUrl?: string;
    httpV3SignFormat?: 'hex' | 'hex_upper' | 'base64';
    httpV3StrictTimestamp?: boolean;
    maxWriteBufferBytes?: number;
  }) =>
    request<MockGatewayConfig>('/api/stub/instances', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createHttpV3SelfTestPair: (body?: {
    port?: number;
    appKey?: string;
    appSecret?: string;
    sendMode?: 'personality' | 'template';
    signFormat?: 'hex' | 'hex_upper' | 'base64';
  }) =>
    request<{
      stub: MockGatewayConfig;
      channel: ChannelConfig;
      stubCreated: boolean;
      channelCreated: boolean;
    }>('/api/stub/presets/http-v3-pair', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  updateStubInstance: (id: string, patch: Partial<MockGatewayConfig>) =>
    request<MockGatewayConfig>(`/api/stub/instances/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  deleteStubInstance: (id: string) =>
    request<{ ok: boolean }>(`/api/stub/instances/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  startStubInstance: (id: string) =>
    request<MockGatewayConfig>(`/api/stub/instances/${encodeURIComponent(id)}/start`, {
      method: 'POST',
    }),
  stopStubInstance: (id: string) =>
    request<MockGatewayConfig>(`/api/stub/instances/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
  resetStubStats: (id?: string) =>
    request<{ ok: boolean }>(
      id ? `/api/stub/instances/${encodeURIComponent(id)}/reset-stats` : '/api/stub/reset-stats',
      { method: 'POST' }
    ),
  setStubBindHost: (host: string) =>
    request<MockGatewayConfig[]>('/api/stub/bind-host', {
      method: 'POST',
      body: JSON.stringify({ host }),
    }),
  setStubPerformanceMode: (enabled: boolean) =>
    request<MockGatewayConfig[]>('/api/stub/performance-mode', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  getStubTelemetry: (windowSec?: number) =>
    request<StubTelemetrySnapshot>(
      windowSec ? `/api/stub/telemetry?windowSec=${encodeURIComponent(windowSec)}` : '/api/stub/telemetry'
    ),
  getStubTelemetryHistory: (range: '6h' | '24h' | '7d' | '30d') =>
    request<StubTelemetryRollupPoint[]>(`/api/stub/telemetry/history?range=${range}`),
  listStubArchives: (limit = 100) =>
    request<StubArchiveRecord[]>(`/api/stub/archives?limit=${limit}`),
  createStubArchive: (body?: { name?: string; note?: string }) =>
    request<StubArchiveRecord>('/api/stub/archives', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  getStubArchiveDetail: (id: string) =>
    request<StubArchiveDetail>(`/api/stub/archives/${encodeURIComponent(id)}`),
  deleteStubArchive: (id: string) =>
    request<{ ok: boolean }>(`/api/stub/archives/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  queryStubInboxHistory: (params?: {
    protocol?: string;
    phone?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.protocol && params.protocol !== 'all') qs.set('protocol', params.protocol);
    if (params?.phone) qs.set('phone', params.phone);
    if (params?.keyword) qs.set('keyword', params.keyword);
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    return request<PaginatedResult<MockInboxItem>>(`/api/stub/records/inbox?${qs.toString()}`);
  },
  queryStubMoHistory: (params?: {
    protocol?: string;
    direction?: string;
    phone?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.protocol && params.protocol !== 'all') qs.set('protocol', params.protocol);
    if (params?.direction && params.direction !== 'all') qs.set('direction', params.direction);
    if (params?.phone) qs.set('phone', params.phone);
    if (params?.keyword) qs.set('keyword', params.keyword);
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    return request<PaginatedResult<StubMoRecord>>(`/api/stub/records/mo?${qs.toString()}`);
  },
  queryStubEvents: (params?: {
    eventType?: string;
    protocol?: string;
    account?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.eventType && params.eventType !== 'all') qs.set('eventType', params.eventType);
    if (params?.protocol && params.protocol !== 'all') qs.set('protocol', params.protocol);
    if (params?.account) qs.set('account', params.account);
    if (params?.keyword) qs.set('keyword', params.keyword);
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    return request<PaginatedResult<StubEventRecord>>(`/api/stub/events?${qs.toString()}`);
  },
  getStubRetention: () =>
    request<{ config: StubRetentionConfig; stats: StubStorageStats }>('/api/stub/retention'),
  saveStubRetention: (cfg: StubRetentionConfig) =>
    request<{ config: StubRetentionConfig; stats: StubStorageStats }>('/api/stub/retention', {
      method: 'PUT',
      body: JSON.stringify(cfg),
    }),
  pruneStubData: () =>
    request<{
      deleted: {
        inboxDeleted: number;
        moDeleted: number;
        eventsDeleted: number;
        rollupsDeleted: number;
        archivesDeleted: number;
      };
      stats: StubStorageStats;
    }>('/api/stub/retention/prune', { method: 'POST' }),
  kickStubSession: (instanceId: string, sessionId: string, mode: 'graceful' | 'rst' = 'graceful') =>
    request<{ ok: boolean }>(
      `/api/stub/instances/${encodeURIComponent(instanceId)}/sessions/${encodeURIComponent(sessionId)}/kick`,
      { method: 'POST', body: JSON.stringify({ mode }) }
    ),
  setStubSessionBlackhole: (instanceId: string, sessionId: string, enabled: boolean) =>
    request<{ ok: boolean; enabled: boolean }>(
      `/api/stub/instances/${encodeURIComponent(instanceId)}/sessions/${encodeURIComponent(sessionId)}/blackhole`,
      { method: 'POST', body: JSON.stringify({ enabled }) }
    ),
  kickStubAccount: (instanceId: string, account: string, mode: 'graceful' | 'rst' = 'graceful') =>
    request<{ ok: boolean; kickedCount: number }>(
      `/api/stub/instances/${encodeURIComponent(instanceId)}/accounts/${encodeURIComponent(account)}/kick`,
      { method: 'POST', body: JSON.stringify({ mode }) }
    ),
  getStubAlertConfig: () => request<StubAlertConfig>('/api/stub/alert-config'),
  saveStubAlertConfig: (cfg: StubAlertConfig) =>
    request<StubAlertConfig>('/api/stub/alert-config', {
      method: 'PUT',
      body: JSON.stringify(cfg),
    }),
  testStubAlertWebhook: (webhookUrl?: string) =>
    request<{ ok: boolean; error?: string }>('/api/stub/alert-config/test', {
      method: 'POST',
      body: JSON.stringify(webhookUrl ? { webhookUrl } : {}),
    }),
  getMoBatchStatus: () => request<MoBatchJobStatus>('/api/stub/mo-batch/status'),
  startMoBatch: (body: {
    idOrProtocol: string;
    srcPhonePrefix: string;
    destId: string;
    content: string;
    count: number;
    ratePerSec: number;
    targetAccount?: string;
    targetSessionId?: string;
    encodingMode?: EncodingMode;
    udhMode?: UdhMode;
  }) =>
    request<MoBatchJobStatus>('/api/stub/mo-batch/start', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stopMoBatch: () => request<MoBatchJobStatus>('/api/stub/mo-batch/stop', { method: 'POST' }),
  importStubAccounts: (body: { format?: 'json' | 'csv'; content?: string; items?: unknown[] }) =>
    request<{ ok: boolean; imported: number; failed: number; errors: string[] }>(
      '/api/stub/accounts/import',
      { method: 'POST', body: JSON.stringify(body) }
    ),
  importStubRules: (body: { format?: 'json' | 'csv'; content?: string; items?: unknown[] }) =>
    request<{ ok: boolean; imported: number; failed: number; errors: string[] }>(
      '/api/stub/rules/import',
      { method: 'POST', body: JSON.stringify(body) }
    ),
  searchStubInbox: (params?: {
    protocol?: ProtocolType;
    phone?: string;
    keyword?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.protocol) qs.set('protocol', params.protocol);
    if (params?.phone) qs.set('phone', params.phone);
    if (params?.keyword) qs.set('keyword', params.keyword);
    if (params?.limit) qs.set('limit', String(params.limit));
    return request<MockInboxItem[]>(`/api/stub/inbox/search?${qs.toString()}`);
  },
  listStubAccounts: () => request<StubAccount[]>('/api/stub/accounts'),
  createStubAccount: (body: Omit<StubAccount, 'id' | 'createdAt' | 'updatedAt'>) =>
    request<StubAccount>('/api/stub/accounts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateStubAccount: (id: string, body: Omit<StubAccount, 'id' | 'createdAt' | 'updatedAt'>) =>
    request<StubAccount>(`/api/stub/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteStubAccount: (id: string) =>
    request<{ ok: boolean }>(`/api/stub/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listStubRules: () => request<StubRule[]>('/api/stub/rules'),
  createStubRule: (body: Omit<StubRule, 'id' | 'hitCount' | 'createdAt' | 'updatedAt'>) =>
    request<StubRule>('/api/stub/rules', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateStubRule: (id: string, body: Omit<StubRule, 'id' | 'hitCount' | 'createdAt' | 'updatedAt'>) =>
    request<StubRule>(`/api/stub/rules/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteStubRule: (id: string) =>
    request<{ ok: boolean }>(`/api/stub/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  resetStubRuleHits: () => request<{ ok: boolean }>('/api/stub/rules/reset-hits', { method: 'POST' }),

  // Packets
  listPackets: (params?: {
    protocol?: string;
    direction?: string;
    source?: 'client' | 'mock';
    channelId?: string;
    channelIds?: string[];
    command?: string;
    q?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.protocol) qs.set('protocol', params.protocol);
    if (params?.direction) qs.set('direction', params.direction);
    if (params?.source) qs.set('source', params.source);
    if (params?.channelId) qs.set('channelId', params.channelId);
    if (params?.channelIds && params.channelIds.length > 0) {
      qs.set('channelIds', params.channelIds.join(','));
    }
    if (params?.command) qs.set('command', params.command);
    if (params?.q) qs.set('q', params.q);
    if (params?.limit) qs.set('limit', String(params.limit));
    return request<CapturedPacket[]>(`/api/packets?${qs.toString()}`);
  },
  getPacketsExportUrl: (
    format: 'json' | 'txt',
    params?: {
      protocol?: string;
      direction?: string;
      source?: 'client' | 'mock';
      channelId?: string;
      channelIds?: string[];
      command?: string;
      q?: string;
    }
  ) => {
    const qs = new URLSearchParams({ format, limit: '500' });
    if (params?.protocol) qs.set('protocol', params.protocol);
    if (params?.direction) qs.set('direction', params.direction);
    if (params?.source) qs.set('source', params.source);
    if (params?.channelId) qs.set('channelId', params.channelId);
    if (params?.channelIds && params.channelIds.length > 0) {
      qs.set('channelIds', params.channelIds.join(','));
    }
    if (params?.command) qs.set('command', params.command);
    if (params?.q) qs.set('q', params.q);
    return `/api/packets/export?${qs.toString()}`;
  },
  getRunExportUrl: (id: string, format: 'json' | 'csv' | 'html') =>
    `/api/load-tests/${encodeURIComponent(id)}/export?format=${format}`,
  clearPackets: () => request<{ ok: boolean }>('/api/packets', { method: 'DELETE' }),

  // HTTP V3 Integration Workbench
  getHttpV3ErrorCodes: () => request<HttpV3ErrorCodeItem[]>('/api/http-v3/error-codes'),
  diagnoseHttpV3: (body: {
    channelId?: string;
    host?: string;
    port?: number;
    account?: string;
    password?: string;
    httpBasePath?: string;
    httpSendPath?: string;
    httpAllowInsecureTls?: boolean;
    httpV3SendMode?: 'personality' | 'template';
    httpV3TemplateCode?: string;
    httpV3SignName?: string;
    httpV3TemplateParamKey?: string;
    httpV3SignFormat?: 'hex' | 'hex_upper' | 'base64';
    httpV3TimestampFormat?: 'ms13' | 'dt14';
    httpV3BizProperties?: string;
  }) =>
    request<HttpV3DiagnosticResult>('/api/http-v3/diagnose', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  queryHttpV3Templates: (channelId: string, pageNum = 1, pageSize = 20) =>
    request<Record<string, unknown>>(
      `/api/http-v3/channels/${encodeURIComponent(channelId)}/templates`,
      {
        method: 'POST',
        body: JSON.stringify({ pageNum, pageSize }),
      }
    ),
  queryHttpV3TemplateByCode: (channelId: string, templateCode: string) =>
    request<Record<string, unknown>>(
      `/api/http-v3/channels/${encodeURIComponent(channelId)}/templates/${encodeURIComponent(templateCode)}`,
      { method: 'POST' }
    ),
  testHttpV3Idempotency: (
    channelId: string,
    body: {
      phone: string;
      content: string;
      requestId?: string;
      bizProperties?: string;
      timer?: string;
    }
  ) =>
    request<HttpV3IdempotencyTestResult>(
      `/api/http-v3/channels/${encodeURIComponent(channelId)}/idempotency-test`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  getHttpV3CallbackReceiver: () =>
    request<HttpV3CallbackReceiverStatus>('/api/http-v3/callback-receiver'),
  startHttpV3CallbackReceiver: (config: Partial<HttpV3CallbackReceiverConfig>) =>
    request<HttpV3CallbackReceiverStatus>('/api/http-v3/callback-receiver/start', {
      method: 'POST',
      body: JSON.stringify(config),
    }),
  stopHttpV3CallbackReceiver: () =>
    request<HttpV3CallbackReceiverStatus>('/api/http-v3/callback-receiver/stop', {
      method: 'POST',
    }),
  resetHttpV3CallbackReceiver: () =>
    request<HttpV3CallbackReceiverStatus>('/api/http-v3/callback-receiver/reset', {
      method: 'POST',
    }),
};
