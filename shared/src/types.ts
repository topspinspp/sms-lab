export type ProtocolType = 'cmpp2' | 'cmpp3' | 'sgip12' | 'smgp3' | 'smpp34' | 'http_gw';

export type EncodingMode = 'auto' | 'ucs2' | 'gbk' | 'gb18030' | 'ascii';

export type UdhMode = '6byte' | '7byte';

export type TemplateCategory =
  | 'normal'
  | 'long'
  | 'emoji'
  | 'special'
  | 'rare_cjk'
  | 'boundary'
  | 'mixed';

export type LoadMode = 'constant' | 'step' | 'burst' | 'fixed_count' | 'stages';

export type PhoneMode = 'sequence' | 'random' | 'pool' | 'csv';

export interface LoadStage {
  name?: string;
  label?: string;
  durationSec: number;
  startQps: number;
  endQps: number;
}

export interface ProbeConfig {
  enabled: boolean;
  intervalSec: number;
  phone?: string;
  content?: string;
}

export type PacketCaptureMode = 'all' | 'sample' | 'off';

export type TestRunStatus = 'running' | 'draining' | 'completed' | 'stopped' | 'failed';

export interface ChannelConfig {
  id: string;
  name: string;
  protocol: ProtocolType;
  host: string;
  port: number;
  account: string; // SourceAddr / LoginName / ClientID
  password: string; // SharedSecret
  spId: string; // SrcId / SPNumber / CorpId
  serviceId: string;
  nodeId: number; // SGIP 3xxxxxxx nodeId
  sgipCallbackHost: string;
  sgipCallbackPort: number;
  windowSize: number;
  connections?: number; // Default concurrent TCP connections per channel (1..200)
  enabled?: boolean; // Whether the channel is enabled (default true)
  keepConnected?: boolean; // Keep persistent idle TCP connections + heartbeat + MO receive online
  heartbeatIntervalMs: number;
  reconnectEnabled: boolean;
  isBuiltinMock: boolean;
  autoPrefix86?: boolean;
  extCode?: string;
  smppSystemType?: string; // Optional SMPP 3.4 system_type
  httpSendPath?: string; // Optional HTTP GW send endpoint path (default /sms/send)
  httpCallbackUrl?: string; // Optional HTTP GW delivery report callback URL
  createdAt?: string;
  updatedAt?: string;
}

export type ChannelPoolState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'error'
  | 'suspended_for_load';

export interface ChannelPoolStatus {
  channelId: string;
  keepConnected: boolean;
  state: ChannelPoolState;
  targetConnections: number;
  connectedConnections: number;
  lastError?: string;
  updatedAt: string;
}

export interface SmsTemplate {
  id: string;
  name: string;
  category: TemplateCategory;
  content: string;
  encodingMode: EncodingMode;
  udhMode: UdhMode;
  description: string;
  isBuiltin?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface ScenarioWeight {
  templateId: string;
  weight: number;
  customContent?: string;
}

export type RateLimitUnit = 'logical' | 'pdu';
export type ChannelDispatchMode = 'equal' | 'by_connections' | 'weighted';

export interface AuditLogEntry {
  id: number;
  action: string;
  target: string;
  actorIp: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface SlaConfig {
  enabled: boolean;
  minSuccessRatePct: number;
  maxP99LatencyMs: number;
  maxConsecutiveFailures: number;
  autoStopOnBreach: boolean;
}

export interface SlaEvaluation {
  enabled: boolean;
  passed: boolean;
  breached: boolean;
  circuitBroken: boolean;
  reasons: string[];
}

export interface LoadTestConfig {
  name: string;
  channelIds: string[];
  loadMode: LoadMode;
  rateLimitUnit?: RateLimitUnit;
  targetQps: number;
  stepStartQps: number;
  stepIncrementQps: number;
  stepIntervalSec: number;
  stepMaxQps: number;
  burstBaseQps: number;
  burstPeakQps: number;
  burstCycleSec: number;
  burstPeakSec: number;
  totalMessages: number;
  durationSec: number;
  connectionsPerChannel: number;
  useChannelConnections?: boolean; // Use each channel's own configured `connections` instead of uniform override
  channelDispatchMode?: ChannelDispatchMode; // 'equal' | 'by_connections' | 'weighted'
  channelWeights?: Record<string, number>; // Custom per-channel traffic weight (1..100) when channelDispatchMode='weighted'
  windowSize: number;
  batchPhonesPerSubmit?: number; // 1..100
  encodingMode: EncodingMode;
  udhMode: UdhMode;
  phoneMode: PhoneMode;
  phonePrefix: string;
  phonePool: string[];
  csvDataPool?: Array<Record<string, string>>; // Multi-column CSV rows ({ phone, user, code, ... })
  stages?: LoadStage[]; // Custom multi-stage ramp/plateau curve when loadMode='stages'
  scenarios: ScenarioWeight[];
  enableReportTracking: boolean;
  drainTimeoutSec: number;
  normalizeCrlf: boolean;
  packetCaptureMode?: PacketCaptureMode;
  packetSampleRate?: number; // Capture 1 of every N frames when packetCaptureMode='sample'
  loadWorkers?: number; // 0=auto, 1=single-thread, 2..16=multi-core worker_threads
  probeConfig?: ProbeConfig; // Low-rate end-to-end correctness probe during high-QPS load test
  sla?: SlaConfig;
  webhookUrl?: string;
}

export interface LoadTestPlan {
  id: string;
  name: string;
  description: string;
  config: LoadTestConfig;
  createdAt?: string;
  updatedAt?: string;
}

export interface FailedSample {
  id: string;
  timestamp: string;
  channelId: string;
  channelName: string;
  protocol: ProtocolType;
  kind: 'submit_error' | 'timeout' | 'net_error' | 'report_failed';
  phone: string;
  msgId?: string;
  segmentIndex?: number;
  code: string;
  message: string;
  latencyMs?: number;
}

export interface LatencyStats {
  min: number;
  avg: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface ChannelMetrics {
  channelId: string;
  channelName: string;
  protocol: ProtocolType;
  pduSent: number;
  pduSuccess: number;
  pduFailed: number;
  logicalSent: number;
  reportsReceived: number;
  reportsDelivered: number;
  reportsFailed: number;
  currentPduTps: number;
  activeConnections: number;
  inFlight: number;
  windowCapacity: number;
}

export interface MetricsSnapshot {
  runId: string;
  status: TestRunStatus;
  elapsedMs: number;
  timestamp: string;
  rateLimitUnit?: RateLimitUnit;
  targetQps: number;
  pduTps: number;
  logicalTps: number;
  respTps: number;
  reportTps: number;
  totalLogicalSent: number;
  totalPduSent: number;
  totalPduSuccess: number;
  totalPduFailed: number;
  totalSubmitTimeout: number;
  totalReportsReceived: number;
  totalReportsDelivered: number;
  totalReportsFailed: number;
  pendingReports: number;
  submitSuccessRate: number;
  reportDeliveryRate: number;
  submitLatency: LatencyStats;
  reportLatency: LatencyStats;
  errorCodes: Record<string, number>;
  channelMetrics: ChannelMetrics[];
  sla?: SlaEvaluation;
  failedSamplesCount?: number;
  probeStats?: {
    total: number;
    passed: number;
    failed: number;
    lastCheckedAt?: string;
    lastError?: string;
  };
}

export interface PacketField {
  name: string;
  offset: number;
  length: number;
  rawHex: string;
  value: string | number;
  description?: string;
  children?: PacketField[];
}

export interface CapturedPacket {
  id: string;
  timestamp: string;
  protocol: ProtocolType;
  channelId?: string;
  channelName?: string;
  direction: 'outbound' | 'inbound';
  source: 'client' | 'mock';
  commandId: number;
  commandName: string;
  sequenceId: number;
  length: number;
  rawHex: string;
  fields: PacketField[];
  summary: string;
}

export type StubAuthMode = 'permissive' | 'strict';
export type StubSubmitAction = 'accept' | 'reject' | 'timeout';
export type StubReportAction = 'deliver' | 'fail' | 'drop';

export interface StubSessionInfo {
  sessionId: string;
  remoteIp: string;
  remotePort: number;
  account: string;
  authenticated: boolean;
  connectedAt: string;
  lastActiveAt: string;
  receivedCount: number;
  failedCount: number;
  throttledCount?: number;
  reportsSentCount?: number;
  blackhole?: boolean;
  missedHeartbeats?: number;
}

export interface StubAccount {
  id: string;
  instanceId: string; // '*' | mock instanceId | protocol
  account: string;
  password: string;
  spId?: string;
  maxConnections: number; // 0 = unlimited
  maxTps?: number; // 0 = unlimited per-account TPS cap
  dailyQuota?: number; // 0 = unlimited daily submit quota
  allowedIps: string[]; // empty = any IP allowed
  sgipCallbackHost?: string;
  sgipCallbackPort?: number;
  enabled: boolean;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface StubReportDistributionItem {
  stat: string;
  weight: number;
}

export type StubSegmentFaultAction = 'none' | 'reject' | 'timeout' | 'report_fail' | 'report_drop';

export interface StubAccountRuntimeStats {
  account: string;
  received: number;
  accepted: number;
  failed: number;
  throttled: number;
  reportsSent: number;
  activeSessions: number;
  inboundTps: number;
  dailyUsed: number;
  errorCodeCounts: Record<string, number>;
}

export interface StubAccountTelemetry extends StubAccountRuntimeStats {
  maxTps: number;
  dailyQuota: number;
  acceptRatePct: number;
  instances: string[];
}

export interface StubRule {
  id: string;
  name: string;
  instanceId: string; // '*' | mock instanceId | protocol
  priority: number; // lower = evaluated first
  enabled: boolean;
  phonePattern?: string; // exact, prefix*, or /regex/flags
  contentKeyword?: string; // case-insensitive substring or /regex/flags
  accountPattern?: string; // exact, prefix*, or /regex/flags
  submitAction: StubSubmitAction;
  submitErrorCode?: number;
  submitDelayMs?: number;
  submitDelayJitterMs?: number;
  reportAction: StubReportAction;
  reportStat?: string;
  reportErrorCode?: number;
  reportDelayMs?: number;
  reportDelayJitterMs?: number;
  hitCount?: number;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface StubReportRespLatency {
  count: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface MockGatewayConfig {
  id?: string;
  isBuiltin?: boolean;
  protocol: ProtocolType;
  name: string;
  host: string;
  port: number;
  enabled: boolean;
  running: boolean;
  authMode?: StubAuthMode;
  defaultSecret?: string;
  performanceMode?: boolean;
  submitDelayMs: number;
  submitDelayJitterMs?: number;
  slowResponseRate?: number; // 0..1
  slowResponseDelayMs?: number;
  submitFailRate: number; // 0..1
  submitErrorCode: number;
  reportDelayMs: number;
  reportFailRate: number; // 0..1
  reportErrorStat: string;
  maxTps: number; // 0 = unlimited
  serverHeartbeatEnabled?: boolean; // Server-initiated ACTIVE_TEST / ENQUIRE_LINK polling
  serverHeartbeatIntervalMs?: number; // Default 30000ms
  serverHeartbeatMaxMissed?: number; // Kick after N missed responses (default 3)
  blackholeMode?: boolean; // Drop all incoming frames silently (chaos test)
  reportStatDistribution?: StubReportDistributionItem[]; // Multi-status weighted report matrix
  reportTailDelayPct?: number; // 0..100 % of reports receiving long-tail out-of-order delay
  reportTailDelayMs?: number; // Additional long-tail delay in ms
  failSegmentIndex?: number; // 0 = off; 1..N injects fault on the k-th segment of long SMS
  failSegmentAction?: StubSegmentFaultAction; // 'reject' | 'timeout' | 'report_fail'
  sgipCallbackHost?: string;
  sgipCallbackPort?: number;
  sgipCallbackPoolSize?: number;
  maxWriteBufferBytes?: number;
  activeSessions: number;
  totalReceived: number;
  totalFailed: number;
  totalReportsSent: number;
  totalThrottled?: number;
  totalDropped?: number;
  totalBackpressureDropped?: number;
  inboundSubmitTps?: number;
  outboundReportTps?: number;
  reportRespLatency?: StubReportRespLatency;
  reportRespLatencyOverall?: StubReportRespLatency;
  reportRespPending?: number;
  workerIsolated?: boolean;
  errorCodeCounts?: Record<string, number>;
  accountStats?: Record<string, StubAccountRuntimeStats>;
  sessions?: StubSessionInfo[];
  lastError?: string;
}

export interface MockInboxSegment {
  seq: number;
  total: number;
  refNum: number;
  udhHex: string;
  bodyHex: string;
  msgFmt: number;
  rawLength: number;
  receivedAt: string;
}

export interface MockInboxItem {
  id: string;
  protocol: ProtocolType;
  phone: string;
  spId: string;
  msgId: string;
  isLongSms: boolean;
  refNum: number;
  totalParts: number;
  receivedParts: number;
  completed: boolean;
  msgFmt: number;
  encodingName: string;
  text: string;
  segments: MockInboxSegment[];
  receivedAt: string;
  updatedAt: string;
}

export interface TestRunRecord {
  id: string;
  name: string;
  status: TestRunStatus;
  config: LoadTestConfig;
  startedAt: string;
  finishedAt?: string;
  summary?: MetricsSnapshot;
  failedSamples?: FailedSample[];
}

export interface SmsSegmentPreview {
  index: number; // 1-based
  total: number;
  text: string;
  udhHex: string;
  bodyHex: string;
  totalBytes: number;
  payloadBytes: number;
  udhBytes: number;
  msgFmt: number;
  encodingName: string;
  graphemeCount: number;
  hasEmoji: boolean;
  hasSurrogate: boolean;
}

export interface EncodingPreviewResult {
  originalText: string;
  normalizedText: string;
  resolvedEncoding: Exclude<EncodingMode, 'auto'>;
  msgFmt: number;
  udhMode: UdhMode;
  isLongSms: boolean;
  totalSegments: number;
  billingUnits: number;
  totalGraphemes: number;
  totalCodePoints: number;
  totalBytes: number;
  unmappableChars: string[];
  warnings: string[];
  segments: SmsSegmentPreview[];
  reassembledText: string;
  losslessMatch: boolean;
}

export interface ConformanceCaseResult {
  templateId: string;
  templateName: string;
  category: TemplateCategory;
  encodingMode: EncodingMode;
  udhMode: UdhMode;
  passed: boolean;
  totalSegments: number;
  billingUnits: number;
  submitLatencyMs: number;
  reportStatus?: string;
  exactMatch?: boolean;
  error?: string;
}

export interface ConformanceSuiteResult {
  channelId: string;
  channelName: string;
  protocol: ProtocolType;
  phone: string;
  totalCases: number;
  passedCases: number;
  durationMs: number;
  cases: ConformanceCaseResult[];
}

export interface MoMessageItem {
  id: string;
  protocol: ProtocolType;
  channelId?: string;
  srcPhone: string;
  destId: string;
  msgId: string;
  msgFmt: number;
  isLongSms: boolean;
  text: string;
  receivedAt: string;
}

export interface SingleSendRequest {
  channelId: string;
  phone: string;
  content: string;
  encodingMode: EncodingMode;
  udhMode: UdhMode;
  normalizeCrlf?: boolean;
  waitReportMs?: number;
}

export interface SingleSendSegmentResult {
  index: number;
  total: number;
  sequenceId: number;
  msgId: string;
  resultCode: number;
  resultMessage: string;
  latencyMs: number;
  reportStatus?: string;
  reportErrorCode?: number;
  reportLatencyMs?: number;
}

export interface SingleSendResult {
  success: boolean;
  protocol: ProtocolType;
  channelId: string;
  phone: string;
  preview: EncodingPreviewResult;
  segmentResults: SingleSendSegmentResult[];
  mockInboxItem?: MockInboxItem;
  exactMatch?: boolean;
  error?: string;
}

export type CarrierKey = 'cmcc' | 'cucc' | 'ctcc' | 'intl' | 'http';

export interface StubCarrierSummary {
  carrier: CarrierKey;
  label: string;
  protocols: ProtocolType[];
  runningInstances: number;
  totalInstances: number;
  activeSessions: number;
  inboundSubmitTps: number;
  outboundReportTps: number;
  peakInboundTps: number;
  totalReceived: number;
  totalAccepted: number;
  totalFailed: number;
  totalThrottled: number;
  totalDropped: number;
  totalReportsSent: number;
  acceptRatePct: number;
  reportRespAvgMs?: number;
  reportRespP95Ms?: number;
  reportRespP99Ms?: number;
  reportRespMaxMs?: number;
  reportRespCount?: number;
  errorCodeCounts: Record<string, number>;
}

export interface StubTelemetryPoint {
  timestamp: string;
  timeLabel: string;
  totalInboundTps: number;
  totalOutboundReportTps: number;
  totalSessions: number;
  reportRespAvgMs?: number;
  reportRespP95Ms?: number;
  reportRespP99Ms?: number;
  reportRespMaxMs?: number;
  cmccReportRespAvgMs?: number;
  cuccReportRespAvgMs?: number;
  ctccReportRespAvgMs?: number;
  intlReportRespAvgMs?: number;
  httpReportRespAvgMs?: number;
  cmccReportRespP95Ms?: number;
  cuccReportRespP95Ms?: number;
  ctccReportRespP95Ms?: number;
  intlReportRespP95Ms?: number;
  httpReportRespP95Ms?: number;
  cmccInboundTps: number;
  cuccInboundTps: number;
  ctccInboundTps: number;
  intlInboundTps?: number;
  httpInboundTps?: number;
  cmccReportTps: number;
  cuccReportTps: number;
  ctccReportTps: number;
  intlReportTps?: number;
  httpReportTps?: number;
  perProtocol: Record<
    ProtocolType,
    { inboundTps: number; reportTps: number; sessions: number }
  >;
  perInstance: Record<
    string,
    { inboundTps: number; reportTps: number; sessions: number }
  >;
}

export interface StubTelemetrySnapshot {
  timestamp: string;
  totalSessions: number;
  runningInstances: number;
  totalInstances: number;
  totalInboundTps: number;
  totalOutboundReportTps: number;
  peakInboundTps: number;
  totalReceived: number;
  totalAccepted: number;
  totalFailed: number;
  totalReportsSent: number;
  totalThrottled: number;
  totalDropped: number;
  acceptRatePct: number;
  reportRespAvgMs?: number;
  reportRespP95Ms?: number;
  reportRespP99Ms?: number;
  reportRespMaxMs?: number;
  reportRespCount?: number;
  reportRespPending?: number;
  rulesCount: number;
  totalRuleHits: number;
  accountsCount: number;
  errorCodeCounts: Record<string, number>;
  carriers: StubCarrierSummary[];
  byAccount?: StubAccountTelemetry[];
  instances: MockGatewayConfig[];
  history: StubTelemetryPoint[];
}

export interface StubTelemetryRollupPoint {
  tsMinute: number;
  timestamp: string;
  timeLabel: string;
  totalReceived: number;
  totalFailed: number;
  totalThrottled: number;
  totalDropped: number;
  totalBackpressure: number;
  deltaReceived?: number;
  deltaFailed?: number;
  deltaThrottled?: number;
  deltaDropped?: number;
  deltaReports?: number;
  peakInboundTps: number;
  avgInboundTps: number;
  avgReportTps: number;
  avgReportRespMs?: number;
  p95ReportRespMs?: number;
  maxReportRespMs?: number;
  activeSessions: number;
  byCarrier: Record<string, { inboundTps: number; reportTps: number; sessions: number }>;
  byAccount: Record<string, { received: number; failed: number; throttled: number; inboundTps: number }>;
}

export interface StubAlertConfig {
  enabled: boolean;
  webhookUrl: string;
  cooldownSec: number;
  maxErrorRatePct: number;
  maxBackpressureDrops: number;
  maxThrottlePerMin: number;
  alertOnSessionDrop: boolean;
}

export interface MoBatchJobStatus {
  running: boolean;
  id?: string;
  protocol?: ProtocolType;
  instanceId?: string;
  targetAccount?: string;
  total: number;
  sent: number;
  failed: number;
  ratePerSec: number;
  startedAt?: string;
  finishedAt?: string;
  lastError?: string;
}

export type StubEventType =
  | 'session_connect'
  | 'session_disconnect'
  | 'auth_failed'
  | 'session_kick'
  | 'session_blackhole'
  | 'alert_triggered'
  | 'mo_push'
  | 'snapshot_archived'
  | 'stats_reset';

export interface StubEventRecord {
  id: number;
  eventType: StubEventType;
  instanceId: string;
  protocol: string;
  account: string;
  sessionId: string;
  remoteIp: string;
  summary: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface StubArchiveTriggerMeta {
  trigger: 'manual' | 'auto_reset' | 'auto_shutdown';
  note?: string;
}

export interface StubArchiveRecord {
  id: string;
  name: string;
  trigger: 'manual' | 'auto_reset' | 'auto_shutdown';
  note: string;
  periodStart: string;
  periodEnd: string;
  totalReceived: number;
  totalAccepted: number;
  totalFailed: number;
  totalReportsSent: number;
  totalThrottled: number;
  totalDropped: number;
  peakInboundTps: number;
  acceptRatePct: number;
  activeSessions: number;
  createdAt: string;
}

export interface StubArchiveDetail extends StubArchiveRecord {
  snapshot: StubTelemetrySnapshot;
}

export interface StubMoRecord extends MoMessageItem {
  direction: 'stub_push' | 'client_recv';
  instanceId?: string;
  account?: string;
}

export interface StubRetentionConfig {
  rollupRetentionDays: number;
  inboxRetentionDays: number;
  inboxMaxRows: number;
  moRetentionDays: number;
  moMaxRows: number;
  eventRetentionDays: number;
  eventMaxRows: number;
  archiveRetentionDays: number;
  autoArchiveOnReset: boolean;
  autoArchiveOnShutdown: boolean;
}

export interface StubStorageStats {
  inboxCount: number;
  moCount: number;
  eventCount: number;
  rollupCount: number;
  archiveCount: number;
  dbSizeBytes: number;
  oldestInboxAt?: string;
  oldestRollupAt?: string;
  oldestEventAt?: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}
