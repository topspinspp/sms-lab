import type {
  CapturedPacket,
  ChannelConfig,
  ConformanceSuiteResult,
  EncodingMode,
  EncodingPreviewResult,
  FailedSample,
  LoadTestConfig,
  LoadTestPlan,
  MetricsSnapshot,
  MoMessageItem,
  MockGatewayConfig,
  MockInboxItem,
  ProtocolType,
  SingleSendRequest,
  SingleSendResult,
  SmsTemplate,
  TestRunRecord,
  UdhMode,
} from '@sms-lab/shared';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      msg = typeof data.error === 'string' ? data.error : JSON.stringify(data.error ?? data);
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () =>
    request<{
      ok: boolean;
      runningLoadTest: boolean;
      mockGateways: Array<{ protocol: ProtocolType; running: boolean; port: number }>;
    }>('/api/health'),

  // Channels
  listChannels: () => request<ChannelConfig[]>('/api/channels'),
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
  sendSingle: (body: SingleSendRequest) =>
    request<SingleSendResult>('/api/send-single', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runConformance: (body: {
    channelId: string;
    phone?: string;
    waitReportMs?: number;
  }) =>
    request<ConformanceSuiteResult>('/api/conformance/run', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Load Tests
  getActiveLoadTest: () =>
    request<{
      running: boolean;
      run: TestRunRecord | null;
      latestSnapshot: MetricsSnapshot | null;
    }>('/api/load-tests/active'),
  getActiveFailures: () => request<FailedSample[]>('/api/load-tests/active/failures'),
  startLoadTest: (config: LoadTestConfig) =>
    request<TestRunRecord>('/api/load-tests/start', {
      method: 'POST',
      body: JSON.stringify(config),
    }),
  stopLoadTest: () => request<{ ok: boolean }>('/api/load-tests/stop', { method: 'POST' }),
  updateRunningQps: (targetQps: number) =>
    request<{ ok: boolean; targetQps: number }>('/api/load-tests/qps', {
      method: 'POST',
      body: JSON.stringify({ targetQps }),
    }),
  listRuns: () => request<TestRunRecord[]>('/api/load-tests'),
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
    }
  ) =>
    request<{ ok: boolean; pushedSegments: number }>(`/api/mock/${protocol}/push-mo`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listMoInbox: (protocol?: ProtocolType) =>
    request<MoMessageItem[]>(`/api/mo-inbox${protocol ? `?protocol=${protocol}` : ''}`),
  clearMoInbox: () => request<{ ok: boolean }>('/api/mo-inbox', { method: 'DELETE' }),

  // Packets
  listPackets: (params?: {
    protocol?: string;
    direction?: string;
    channelId?: string;
    channelIds?: string[];
    command?: string;
    q?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.protocol) qs.set('protocol', params.protocol);
    if (params?.direction) qs.set('direction', params.direction);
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
      channelId?: string;
      channelIds?: string[];
      command?: string;
      q?: string;
    }
  ) => {
    const qs = new URLSearchParams({ format });
    if (params?.protocol) qs.set('protocol', params.protocol);
    if (params?.direction) qs.set('direction', params.direction);
    if (params?.channelId) qs.set('channelId', params.channelId);
    if (params?.channelIds && params.channelIds.length > 0) {
      qs.set('channelIds', params.channelIds.join(','));
    }
    if (params?.command) qs.set('command', params.command);
    if (params?.q) qs.set('q', params.q);
    return `/api/packets/export?${qs.toString()}`;
  },
  clearPackets: () => request<{ ok: boolean }>('/api/packets', { method: 'DELETE' }),
};
