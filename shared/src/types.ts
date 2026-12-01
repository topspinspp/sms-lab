export type ProtocolType = 'cmpp2' | 'cmpp3' | 'sgip12' | 'smgp3';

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

export type LoadMode = 'constant' | 'step' | 'burst' | 'fixed_count';

export type PhoneMode = 'sequence' | 'random' | 'pool';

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
  heartbeatIntervalMs: number;
  reconnectEnabled: boolean;
  isBuiltinMock: boolean;
  autoPrefix86?: boolean;
  extCode?: string;
  createdAt?: string;
  updatedAt?: string;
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
  windowSize: number;
  batchPhonesPerSubmit?: number; // 1..100
  encodingMode: EncodingMode;
  udhMode: UdhMode;
  phoneMode: PhoneMode;
  phonePrefix: string;
  phonePool: string[];
  scenarios: ScenarioWeight[];
  enableReportTracking: boolean;
  drainTimeoutSec: number;
  normalizeCrlf: boolean;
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

export interface MockGatewayConfig {
  protocol: ProtocolType;
  name: string;
  host: string;
  port: number;
  enabled: boolean;
  running: boolean;
  submitDelayMs: number;
  submitFailRate: number; // 0..1
  submitErrorCode: number;
  reportDelayMs: number;
  reportFailRate: number; // 0..1
  reportErrorStat: string;
  maxTps: number; // 0 = unlimited
  sgipCallbackHost?: string;
  sgipCallbackPort?: number;
  activeSessions: number;
  totalReceived: number;
  totalFailed: number;
  totalReportsSent: number;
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
