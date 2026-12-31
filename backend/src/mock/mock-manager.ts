import crypto from 'node:crypto';
import {
  LongSmsReassembler,
  parseUdh,
  type CarrierKey,
  type EncodingMode,
  type MoBatchJobStatus,
  type MoMessageItem,
  type MockGatewayConfig,
  type MockInboxItem,
  type PaginatedResult,
  type ProtocolType,
  type StubAccount,
  type StubAccountTelemetry,
  type StubAlertConfig,
  type StubArchiveDetail,
  type StubArchiveRecord,
  type StubCarrierSummary,
  type StubEventRecord,
  type StubEventType,
  type StubMoRecord,
  type StubReportRespLatency,
  type StubRetentionConfig,
  type StubRule,
  type StubStorageStats,
  type StubTelemetryPoint,
  type StubTelemetryRollupPoint,
  type StubTelemetrySnapshot,
  type UdhMode,
} from '@sms-lab/shared';
import type { SmsLabDatabase } from '../db/database.js';
import { sendStubAlertWebhook } from '../engine/webhook.js';
import { CmppMockServer } from '../protocols/cmpp/mock-server.js';
import { decodeSmsBody } from '../protocols/codec-helper.js';
import type { MoDeliverEvent, RawPacketEvent } from '../protocols/common.js';
import { HttpGwMockServer } from '../protocols/http-gw/mock-server.js';
import { HttpV3MockServer } from '../protocols/http-v3/mock-server.js';
import { SgipMockServer } from '../protocols/sgip/mock-server.js';
import { SmgpMockServer } from '../protocols/smgp/mock-server.js';
import { SmppMockServer } from '../protocols/smpp/mock-server.js';
import { StubEngine } from './stub-engine.js';
import { WorkerStubProxy } from './worker-stub-proxy.js';

export type MockServerInstance =
  | CmppMockServer
  | SgipMockServer
  | SmgpMockServer
  | SmppMockServer
  | HttpGwMockServer
  | HttpV3MockServer
  | WorkerStubProxy;

export interface MockManagerOptions {
  db?: SmsLabDatabase;
  defaultHost?: string;
  basePortOffset?: number;
  sgipCallbackPort?: number;
  stubWorkers?: boolean;
  onPacket?: (event: RawPacketEvent) => void;
  onInboxUpdate?: (item: MockInboxItem) => void;
  onMoMessage?: (item: MoMessageItem) => void;
  onStubTelemetry?: (snapshot: StubTelemetrySnapshot) => void;
}

const BUILTIN_IDS: Partial<Record<ProtocolType, string>> = {
  cmpp2: 'mock-cmpp2',
  cmpp3: 'mock-cmpp3',
  sgip12: 'mock-sgip12',
  smgp3: 'mock-smgp3',
};

const CARRIER_META: Array<{
  carrier: CarrierKey;
  label: string;
  protocols: ProtocolType[];
  alwaysShow: boolean;
}> = [
  { carrier: 'cmcc', label: '中国移动 (CMPP)', protocols: ['cmpp2', 'cmpp3'], alwaysShow: true },
  { carrier: 'cucc', label: '中国联通 (SGIP)', protocols: ['sgip12'], alwaysShow: true },
  { carrier: 'ctcc', label: '中国电信 (SMGP)', protocols: ['smgp3'], alwaysShow: true },
  { carrier: 'intl', label: '国际短信 (SMPP)', protocols: ['smpp34'], alwaysShow: false },
  { carrier: 'http', label: 'HTTP 网关', protocols: ['http_gw', 'http_v3', 'http_plain', 'http_techown'], alwaysShow: false },
];

function protocolToCarrier(proto: ProtocolType): CarrierKey {
  if (proto === 'sgip12') return 'cucc';
  if (proto === 'smgp3') return 'ctcc';
  if (proto === 'smpp34') return 'intl';
  if (proto === 'http_plain' || proto === 'http_techown' || proto === 'http_gw' || proto === 'http_v3') return 'http';
  return 'cmcc';
}

function aggregateReportRespLatency(
  list: Array<StubReportRespLatency | undefined>
): StubReportRespLatency {
  let count = 0;
  let weightedSum = 0;
  let p95 = 0;
  let p99 = 0;
  let max = 0;
  for (const item of list) {
    if (!item || item.count <= 0) continue;
    count += item.count;
    weightedSum += item.avgMs * item.count;
    if (item.p95Ms > p95) p95 = item.p95Ms;
    if (item.p99Ms > p99) p99 = item.p99Ms;
    if (item.maxMs > max) max = item.maxMs;
  }
  return {
    count,
    avgMs: count > 0 ? Math.round((weightedSum / count) * 100) / 100 : 0,
    p95Ms: Math.round(p95 * 100) / 100,
    p99Ms: Math.round(p99 * 100) / 100,
    maxMs: Math.round(max * 100) / 100,
  };
}

function publicStub(config: MockGatewayConfig): MockGatewayConfig {
  const { httpPlainPushPassword, ...safe } = config;
  return config.protocol === 'http_plain'
    ? { ...safe, httpPlainPushPasswordSet: Boolean(httpPlainPushPassword) } : safe;
}

export class MockManager {
  private readonly servers = new Map<string, MockServerInstance>();
  readonly stubEngine = new StubEngine();
  private readonly db?: SmsLabDatabase;
  private readonly hasPortOffset: boolean;
  private readonly stubWorkers: boolean;
  private readonly inbox: MockInboxItem[] = [];
  private readonly moInbox: MoMessageItem[] = [];
  private readonly moReassembler = new LongSmsReassembler();
  private readonly maxInbox = 200;
  private readonly maxTelemetryPoints = Math.max(
    120,
    Math.min(86400, Number(process.env.SMS_LAB_TELEMETRY_WINDOW_SEC) || 3600)
  );
  private telemetryRing: Array<StubTelemetryPoint | undefined>;
  private telemetryWriteIdx = 0;
  private telemetryCount = 0;
  private readonly prevInstanceCounters = new Map<
    string,
    { received: number; reports: number }
  >();
  private readonly latestInstanceRates = new Map<
    string,
    { inboundTps: number; reportTps: number }
  >();
  private peakInboundTps = 0;
  private carrierPeakInboundTps: Record<CarrierKey, number> = {
    cmcc: 0,
    cucc: 0,
    ctcc: 0,
    intl: 0,
    http: 0,
  };
  private telemetryTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private periodStartAt = new Date().toISOString();
  private currentRollupMinute = -1;
  private rollupTicks = 0;
  private rollupInboundSum = 0;
  private rollupReportSum = 0;
  private rollupPeakInbound = 0;
  private rollupRespAvgSum = 0;
  private rollupRespAvgTicks = 0;
  private rollupRespP95Max = 0;
  private rollupRespMax = 0;
  private rollupDeltaReceived = 0;
  private rollupDeltaFailed = 0;
  private rollupDeltaThrottled = 0;
  private rollupDeltaDropped = 0;
  private rollupDeltaReports = 0;
  private prevRollupTotals: {
    received: number;
    failed: number;
    throttled: number;
    dropped: number;
    reports: number;
  } | null = null;
  private readonly pendingInboxWrites = new Map<string, MockInboxItem>();
  private readonly pendingMoWrites = new Map<string, StubMoRecord>();
  private readonly pendingEventWrites: Array<Omit<StubEventRecord, 'id'>> = [];
  private readonly knownSessions = new Map<
    string,
    {
      instanceId: string;
      protocol: ProtocolType;
      account: string;
      remoteIp: string;
      remotePort: number;
      connectedAt: string;
      authenticated: boolean;
      receivedCount: number;
      failedCount: number;
    }
  >();
  private lastAlertSessions = 0;
  private lastAlertBackpressure = 0;
  private lastAlertThrottled = 0;
  private readonly alertCooldowns = new Map<string, number>();
  private moBatchTimer: NodeJS.Timeout | null = null;
  private moBatchStatus: MoBatchJobStatus = {
    running: false,
    total: 0,
    sent: 0,
    failed: 0,
    ratePerSec: 10,
  };
  private readonly onPacket?: (event: RawPacketEvent) => void;
  private readonly onInboxUpdate?: (item: MockInboxItem) => void;
  private readonly onMoMessage?: (item: MoMessageItem) => void;
  private readonly onStubTelemetry?: (snapshot: StubTelemetrySnapshot) => void;

  constructor(options: MockManagerOptions = {}) {
    this.telemetryRing = new Array<StubTelemetryPoint | undefined>(this.maxTelemetryPoints);
    this.db = options.db;
    this.hasPortOffset = Boolean(options.basePortOffset && options.basePortOffset !== 0);
    this.stubWorkers = Boolean(options.stubWorkers);
    this.onPacket = options.onPacket;
    this.onInboxUpdate = options.onInboxUpdate;
    this.onMoMessage = options.onMoMessage;
    this.onStubTelemetry = options.onStubTelemetry;

    const off = options.basePortOffset ?? 0;
    const cbPort = options.sgipCallbackPort ?? 8802 + off;
    const defaultHost = options.defaultHost || '0.0.0.0';

    this.stubEngine.setAuthFailedListener((evt) => {
      this.enqueueStubEvent({
        eventType: 'auth_failed',
        instanceId: evt.instanceId,
        protocol: evt.protocol,
        account: evt.account,
        sessionId: '',
        remoteIp: evt.remoteIp,
        summary: `鉴权拒绝 (${evt.account || 'anonymous'} @ ${evt.remoteIp}): ${evt.reason}`,
        detail: { statusCode: evt.statusCode, reason: evt.reason },
        createdAt: new Date().toISOString(),
      });
    });

    if (this.db) {
      try {
        const recentInbox = this.db.queryStubInbox({ limit: this.maxInbox }).items;
        this.inbox.push(...recentInbox);
        const recentMo = this.db
          .queryStubMo({ direction: 'client_recv', limit: this.maxInbox })
          .items;
        this.moInbox.push(...recentMo);
      } catch {
        // ignore startup hydration error on empty/corrupt tables
      }
    }

    const savedMap = new Map<string, MockGatewayConfig>();
    if (this.db && !this.hasPortOffset) {
      for (const inst of this.db.listStubInstances()) {
        if (inst.id) savedMap.set(inst.id, inst);
      }
      this.stubEngine.setAccounts(this.db.listStubAccounts());
      this.stubEngine.setRules(this.db.listStubRules());
    } else if (this.db) {
      this.stubEngine.setAccounts(this.db.listStubAccounts());
      this.stubEngine.setRules(this.db.listStubRules());
    }

    const baseDefaults = (proto: 'cmpp2' | 'cmpp3' | 'sgip12' | 'smgp3'): MockGatewayConfig => {
      const defaults: Record<'cmpp2' | 'cmpp3' | 'sgip12' | 'smgp3', Partial<MockGatewayConfig>> = {
        cmpp2: { name: '中国移动 CMPP 2.0 运营商挡板', port: 7890 + off, submitErrorCode: 8 },
        cmpp3: { name: '中国移动 CMPP 3.0 运营商挡板', port: 7891 + off, submitErrorCode: 8 },
        sgip12: {
          name: '中国联通 SGIP 1.2 运营商挡板',
          port: 8801 + off,
          submitErrorCode: 11,
          sgipCallbackHost: 'auto',
          sgipCallbackPort: cbPort,
        },
        smgp3: { name: '中国电信 SMGP 3.0 运营商挡板', port: 8890 + off, submitErrorCode: 1 },
      };
      const id = BUILTIN_IDS[proto]!;
      const saved = savedMap.get(id);
      return {
        id,
        isBuiltin: true,
        protocol: proto,
        name: defaults[proto].name!,
        host: defaultHost,
        port: defaults[proto].port!,
        enabled: true,
        authMode: 'permissive',
        defaultSecret: 'mock-secret',
        performanceMode: false,
        submitDelayMs: 5,
        submitDelayJitterMs: 0,
        slowResponseRate: 0,
        slowResponseDelayMs: 0,
        submitFailRate: 0,
        submitErrorCode: defaults[proto].submitErrorCode!,
        reportDelayMs: 60,
        reportFailRate: 0,
        reportErrorStat: 'UNDELIV',
        maxTps: 0,
        sgipCallbackHost: defaults[proto].sgipCallbackHost,
        sgipCallbackPort: defaults[proto].sgipCallbackPort,
        ...saved,
        ...(process.env.SMS_LAB_MOCK_HOST ? { host: process.env.SMS_LAB_MOCK_HOST } : {}),
        running: false,
        activeSessions: 0,
        totalReceived: 0,
        totalFailed: 0,
        totalReportsSent: 0,
        totalThrottled: 0,
        totalDropped: 0,
        totalBackpressureDropped: 0,
        workerIsolated: undefined,
      };
    };

    for (const proto of ['cmpp2', 'cmpp3', 'sgip12', 'smgp3'] as const) {
      const cfg = baseDefaults(proto);
      this.registerServer(cfg);
    }

    if (!this.hasPortOffset) {
      for (const [id, inst] of savedMap) {
        if (!this.servers.has(id)) {
          this.registerServer({
            ...inst,
            isBuiltin: false,
            running: false,
            activeSessions: 0,
            totalReceived: 0,
            totalFailed: 0,
            totalReportsSent: 0,
            totalThrottled: 0,
            totalDropped: 0,
            totalBackpressureDropped: 0,
            workerIsolated: undefined,
          });
        }
      }
    }
  }

  private createHandler(protocol: ProtocolType, name: string) {
    return {
      onInboxItem: (item: MockInboxItem) => this.pushInboxItem(item),
      onPacket: (direction: 'inbound' | 'outbound', frame: Buffer) => {
        this.onPacket?.({
          protocol,
          channelName: name,
          direction,
          source: 'mock',
          frame,
        });
      },
    };
  }

  private createServerInstance(cfg: MockGatewayConfig): MockServerInstance {
    const handler = this.createHandler(cfg.protocol, cfg.name);
    if (this.stubWorkers) {
      return new WorkerStubProxy({
        dbPath:this.db?.dbFilePath,
        initialConfig: cfg,
        accounts: this.stubEngine.getAccounts(),
        rules: this.stubEngine.getRulesWithHits(),
        onInboxItem: handler.onInboxItem,
        onPacket: handler.onPacket,
        onRuleHits: (instanceId, hits) => {
          this.stubEngine.setExternalRuleHits(instanceId, hits);
        },
        onAuthFailed: (evt) => {
          this.enqueueStubEvent({
            eventType: 'auth_failed',
            instanceId: evt.instanceId,
            protocol: evt.protocol,
            account: evt.account,
            sessionId: '',
            remoteIp: evt.remoteIp,
            summary: `鉴权拒绝 (${evt.account || 'anonymous'} @ ${evt.remoteIp}): ${evt.reason}`,
            detail: { statusCode: evt.statusCode, reason: evt.reason },
            createdAt: new Date().toISOString(),
          });
        },
      });
    }
    if (cfg.protocol === 'cmpp2' || cfg.protocol === 'cmpp3') {
      return new CmppMockServer(cfg.protocol, cfg, handler, this.stubEngine);
    }
    if (cfg.protocol === 'sgip12') {
      return new SgipMockServer(cfg, handler, this.stubEngine);
    }
    if (cfg.protocol === 'smpp34') {
      return new SmppMockServer({
        initialConfig: cfg,
        stubEngine: this.stubEngine,
        onInboxItem: handler.onInboxItem,
        onPacket: handler.onPacket,
      });
    }
    if (cfg.protocol === 'http_gw' || cfg.protocol === 'http_plain' || cfg.protocol === 'http_techown') {
      return new HttpGwMockServer({
        dbPath:this.db?.dbFilePath,
        initialConfig: cfg,
        stubEngine: this.stubEngine,
        onInboxItem: handler.onInboxItem,
        onPacket: handler.onPacket,
      });
    }
    if (cfg.protocol === 'http_v3') {
      return new HttpV3MockServer({
        initialConfig: cfg,
        stubEngine: this.stubEngine,
        onInboxItem: handler.onInboxItem,
        onPacket: handler.onPacket,
      });
    }
    return new SmgpMockServer(cfg, handler, this.stubEngine);
  }

  private syncWorkerAccounts(): void {
    if (!this.stubWorkers) return;
    const accounts = this.stubEngine.getAccounts();
    for (const srv of this.servers.values()) {
      if (srv instanceof WorkerStubProxy) {
        srv.syncAccounts(accounts);
      }
    }
  }

  private syncWorkerRules(): void {
    if (!this.stubWorkers) return;
    const rules = this.stubEngine.getRulesWithHits();
    for (const srv of this.servers.values()) {
      if (srv instanceof WorkerStubProxy) {
        srv.syncRules(rules);
      }
    }
  }

  private registerServer(cfg: MockGatewayConfig): MockServerInstance {
    const id =
      cfg.id ??
      BUILTIN_IDS[cfg.protocol] ??
      `mock-${cfg.protocol}-${crypto.randomBytes(3).toString('hex')}`;
    const srv = this.createServerInstance({ ...cfg, id });
    this.servers.set(id, srv);
    return srv;
  }

  private resolveServer(idOrProtocol: string): MockServerInstance | undefined {
    const direct = this.servers.get(idOrProtocol);
    if (direct) return direct;
    const builtinId = BUILTIN_IDS[idOrProtocol as ProtocolType];
    if (builtinId) {
      return this.servers.get(builtinId);
    }
    for (const srv of this.servers.values()) {
      if (srv.getConfig().protocol === idOrProtocol) return srv;
    }
    return undefined;
  }

  private enqueueStubEvent(ev: Omit<StubEventRecord, 'id'>): void {
    if (!this.db) return;
    this.pendingEventWrites.push(ev);
    if (this.pendingEventWrites.length >= 200) {
      this.flushPersistenceBuffers();
    }
  }

  flushPersistenceBuffers(): void {
    if (!this.db) return;
    if (this.pendingInboxWrites.size > 0) {
      const batch = Array.from(this.pendingInboxWrites.values());
      this.pendingInboxWrites.clear();
      try {
        this.db.upsertStubInboxBatch(batch);
      } catch {
        // ignore transient sqlite errors
      }
    }
    if (this.pendingMoWrites.size > 0) {
      const batch = Array.from(this.pendingMoWrites.values());
      this.pendingMoWrites.clear();
      try {
        this.db.upsertStubMoBatch(batch);
      } catch {
        // ignore transient sqlite errors
      }
    }
    if (this.pendingEventWrites.length > 0) {
      const batch = this.pendingEventWrites.splice(0, this.pendingEventWrites.length);
      try {
        this.db.appendStubEventsBatch(batch);
      } catch {
        // ignore transient sqlite errors
      }
    }
  }

  private pushInboxItem(item: MockInboxItem): void {
    const existingIdx = this.inbox.findIndex((i) => i.id === item.id);
    if (existingIdx !== -1) {
      this.inbox.splice(existingIdx, 1);
    }
    this.inbox.unshift(item);
    if (this.inbox.length > this.maxInbox) {
      this.inbox.length = this.maxInbox;
    }
    if (this.db) {
      this.pendingInboxWrites.set(item.id, item);
      if (this.pendingInboxWrites.size >= 500) {
        this.flushPersistenceBuffers();
      }
    }
    this.onInboxUpdate?.(item);
  }

  async startAll(): Promise<void> {
    for (const [proto, srv] of this.servers) {
      const cfg = srv.getConfig();
      if (cfg.enabled && !cfg.running) {
        try {
          await srv.start();
        } catch (err) {
          console.error(`[MockManager] Failed to start ${proto}:`, err);
        }
      }
    }
    this.sampleTelemetryTick(false);
    if (!this.telemetryTimer) {
      this.telemetryTimer = setInterval(() => {
        this.sampleTelemetryTick(true);
      }, 1000);
      this.telemetryTimer.unref();
    }
    if (this.db && !this.pruneTimer) {
      try {
        this.db.pruneStubData();
      } catch {
        // ignore initial prune failure
      }
      this.pruneTimer = setInterval(() => {
        try {
          this.db?.pruneStubData();
        } catch {
          // ignore periodic prune failure
        }
      }, 3_600_000);
      this.pruneTimer.unref();
    }
  }

  async stopAll(): Promise<void> {
    this.stopMoBatch();
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.flushPersistenceBuffers();
    if (this.db) {
      try {
        const ret = this.db.getStubRetentionConfig();
        if (ret.autoArchiveOnShutdown) {
          const snap = this.buildTelemetrySnapshot(this.maxTelemetryPoints);
          if (snap.totalReceived > 0) {
            this.archiveSnapshot({
              name: `自动归档（停机前 ${new Date().toLocaleString('zh-CN', { hour12: false })}）`,
              trigger: 'auto_shutdown',
              note: '服务优雅停机前自动留存挡板统计快照',
            });
          }
        }
      } catch {
        // ignore archive error during shutdown
      }
      this.flushPersistenceBuffers();
    }
    for (const srv of this.servers.values()) {
      await srv.stop().catch(() => {});
      if (srv instanceof WorkerStubProxy) {
        await srv.dispose();
      }
    }
  }

  async startProtocol(idOrProtocol: string): Promise<MockGatewayConfig> {
    return this.startInstance(idOrProtocol);
  }

  async stopProtocol(idOrProtocol: string): Promise<MockGatewayConfig> {
    return this.stopInstance(idOrProtocol);
  }

  async updateConfig(
    idOrProtocol: string,
    patch: Partial<MockGatewayConfig>
  ): Promise<MockGatewayConfig> {
    return this.updateInstance(idOrProtocol, patch);
  }

  async startInstance(idOrProtocol: string): Promise<MockGatewayConfig> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    srv.updateConfig({ enabled: true });
    await srv.start();
    const cfg = srv.getConfig();
    if (this.db && !this.hasPortOffset) this.db.upsertStubInstance(cfg);
    return publicStub(cfg);
  }

  async stopInstance(idOrProtocol: string): Promise<MockGatewayConfig> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    srv.updateConfig({ enabled: false });
    await srv.stop();
    const cfg = srv.getConfig();
    if (this.db && !this.hasPortOffset) this.db.upsertStubInstance(cfg);
    return publicStub(cfg);
  }

  async updateInstance(
    idOrProtocol: string,
    patch: Partial<MockGatewayConfig>
  ): Promise<MockGatewayConfig> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    const prev = srv.getConfig();
    const portChanged = patch.port !== undefined && patch.port !== prev.port;
    const hostChanged = patch.host !== undefined && patch.host !== prev.host;

    if (portChanged) {
      for (const other of this.servers.values()) {
        const oc = other.getConfig();
        if (oc.id !== prev.id && oc.running && oc.port === patch.port) {
          throw new Error(`端口 ${patch.port} 已被挡板「${oc.name}」占用`);
        }
      }
    }

    if (prev.protocol === 'http_plain' && prev.httpPlainPushPassword &&
        patch.httpPlainPushPassword === undefined &&
        (['httpReportCallbackUrl', 'httpMoCallbackUrl'] as const).some(key =>
          patch[key] !== undefined && patch[key] !== (prev[key] ?? ''))) {
      throw Error('推送地址已修改，请重新填写或清除 Plain 推送密码');
    }
    if(patch.httpReliablePush && (!this.db || this.db.dbFilePath===':memory:')) throw Error('可靠推送需要文件数据库');
    const updated = srv.updateConfig(patch);
    if ((portChanged || hostChanged) && prev.running) {
      await srv.stop();
      if (updated.enabled) await srv.start();
    }
    const finalCfg = srv.getConfig();
    if (this.db && !this.hasPortOffset) {
      this.db.upsertStubInstance(finalCfg);
    }
    return publicStub(finalCfg);
  }

  async createInstance(input: {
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
    wireProfile?:MockGatewayConfig['wireProfile'];
    httpReliablePush?:boolean;
    httpSmsPushMethod?: MockGatewayConfig['httpSmsPushMethod'];
    httpPlainBatchSize?: number;
    httpPlainPushUser?: string;
    httpPlainPushPassword?: string;
    httpReportCallbackUrl?: string;
    httpMoCallbackUrl?: string;
    httpV3SignFormat?: MockGatewayConfig['httpV3SignFormat'];
    httpV3StrictTimestamp?: boolean;
    maxWriteBufferBytes?: number;
  }): Promise<MockGatewayConfig> {
    for (const existing of this.servers.values()) {
      const ec = existing.getConfig();
      if (ec.port === input.port && ec.running) {
        throw new Error(`端口 ${input.port} 已被挡板「${ec.name}」占用`);
      }
    }
    if(input.httpReliablePush && (!this.db || this.db.dbFilePath===':memory:')) throw Error('可靠推送需要文件数据库');
    const id = input.id ?? `stub-${crypto.randomBytes(4).toString('hex')}`;
    if (this.servers.has(id)) {
      throw new Error(`挡板实例 ID "${id}" 已存在`);
    }
    const cfg: MockGatewayConfig = {
      id,
      isBuiltin: false,
      protocol: input.protocol,
      name: input.name,
      host: input.host || '0.0.0.0',
      port: input.port,
      enabled: input.enabled ?? true,
      running: false,
      authMode: input.authMode ?? 'permissive',
      defaultSecret: input.defaultSecret ?? 'mock-secret',
      performanceMode: input.performanceMode ?? false,
      submitDelayMs: input.submitDelayMs ?? 5,
      submitDelayJitterMs: input.submitDelayJitterMs ?? 0,
      slowResponseRate: input.slowResponseRate ?? 0,
      slowResponseDelayMs: input.slowResponseDelayMs ?? 0,
      submitFailRate: input.submitFailRate ?? 0,
      submitErrorCode: input.submitErrorCode ?? (input.protocol === 'http_techown' ? 9702 : input.protocol === 'http_plain' ? 100 : input.protocol === 'sgip12' ? 11 : input.protocol === 'smgp3' ? 1 : 8),
      reportDelayMs: input.reportDelayMs ?? 60,
      reportFailRate: input.reportFailRate ?? 0,
      reportErrorStat: input.reportErrorStat ?? 'UNDELIV',
      maxTps: input.maxTps ?? 0,
      sgipCallbackHost: input.sgipCallbackHost ?? (input.protocol === 'sgip12' ? 'auto' : undefined),
      sgipCallbackPort: input.sgipCallbackPort ?? (input.protocol === 'sgip12' ? 8802 : undefined),
      sgipCallbackPoolSize: input.sgipCallbackPoolSize,
      wireProfile:input.wireProfile,
      httpReliablePush:input.httpReliablePush,
      httpSmsPushMethod: input.httpSmsPushMethod,
      httpPlainBatchSize: input.httpPlainBatchSize,
      httpPlainPushUser: input.httpPlainPushUser,
      httpPlainPushPassword: input.httpPlainPushPassword,
      httpReportCallbackUrl: input.httpReportCallbackUrl,
      httpMoCallbackUrl: input.httpMoCallbackUrl,
      httpV3SignFormat: input.httpV3SignFormat,
      httpV3StrictTimestamp: input.httpV3StrictTimestamp,
      maxWriteBufferBytes: input.maxWriteBufferBytes,
      activeSessions: 0,
      totalReceived: 0,
      totalFailed: 0,
      totalReportsSent: 0,
    };

    const srv = this.registerServer(cfg);
    this.prevInstanceCounters.set(id, { received: 0, reports: 0 });
    if (cfg.enabled) {
      try {
        await srv.start();
      } catch (err) {
        this.servers.delete(id);
        if (srv instanceof WorkerStubProxy) {
          await srv.dispose();
        }
        throw err;
      }
    }
    const finalCfg = srv.getConfig();
    if (this.db && !this.hasPortOffset) {
      this.db.upsertStubInstance(finalCfg);
    }
    return publicStub(finalCfg);
  }

  async deleteInstance(id: string): Promise<boolean> {
    const srv = this.servers.get(id);
    if (!srv) return false;
    if (srv.getConfig().isBuiltin) {
      throw new Error('内置协议挡板不可删除，可点击「停止网关」禁用');
    }
    if(this.db?.hasPushJobs(id)) throw Error('仍有可靠推送或待拉取任务，处理完毕后再删除挡板');
    const running=srv.getConfig().running;
    await srv.stop();
    if(this.db?.hasPushJobs(id)) {
      if(running) await srv.start();
      throw Error('停止前收到新任务，请处理后重试');
    }
    if (srv instanceof WorkerStubProxy) {
      await srv.dispose();
    }
    this.stubEngine.clearExternalRuleHits(id);
    this.servers.delete(id);
    this.prevInstanceCounters.delete(id);
    this.latestInstanceRates.delete(id);
    if (this.db && !this.hasPortOffset) {
      this.db.deleteStubInstance(id);
    }
    return true;
  }

  async setAllBindHost(host: string): Promise<MockGatewayConfig[]> {
    const results: MockGatewayConfig[] = [];
    for (const srv of this.servers.values()) {
      const cfg = srv.getConfig();
      results.push(await this.updateInstance(cfg.id!, { host }));
    }
    return results;
  }

  setAllPerformanceMode(enabled: boolean): MockGatewayConfig[] {
    const results: MockGatewayConfig[] = [];
    for (const srv of this.servers.values()) {
      const updated = srv.updateConfig({ performanceMode: enabled });
      if (this.db && !this.hasPortOffset) {
        this.db.upsertStubInstance(updated);
      }
      results.push(publicStub(updated));
    }
    return results;
  }

  resetStats(idOrProtocol?: string, options?: { skipAutoArchive?: boolean }): void {
    if (idOrProtocol) {
      const srv = this.resolveServer(idOrProtocol);
      const id = srv?.getConfig().id;
      const proto = srv?.getConfig().protocol ?? '';
      srv?.resetStats();
      if (id) {
        this.prevInstanceCounters.set(id, { received: 0, reports: 0 });
        this.latestInstanceRates.set(id, { inboundTps: 0, reportTps: 0 });
      }
      this.enqueueStubEvent({
        eventType: 'stats_reset',
        instanceId: id ?? idOrProtocol,
        protocol: proto,
        account: '',
        sessionId: '',
        remoteIp: '',
        summary: `重置单实例统计计数 (${id ?? idOrProtocol})`,
        detail: { scope: 'instance' },
        createdAt: new Date().toISOString(),
      });
      return;
    }
    if (this.db && !options?.skipAutoArchive) {
      try {
        const ret = this.db.getStubRetentionConfig();
        if (ret.autoArchiveOnReset) {
          const snap = this.buildTelemetrySnapshot(this.maxTelemetryPoints);
          if (snap.totalReceived > 0) {
            this.archiveSnapshot({
              name: `自动归档（清零前 ${new Date().toLocaleString('zh-CN', { hour12: false })}）`,
              trigger: 'auto_reset',
              note: '统计清零前自动留存挡板数据快照',
            });
          }
        }
      } catch {
        // ignore auto-archive failure
      }
    }
    for (const srv of this.servers.values()) {
      srv.resetStats();
    }
    this.stubEngine.resetHits();
    this.stubEngine.resetAccountQuotas();
    this.prevInstanceCounters.clear();
    this.latestInstanceRates.clear();
    this.prevRollupTotals = null;
    this.peakInboundTps = 0;
    this.carrierPeakInboundTps = { cmcc: 0, cucc: 0, ctcc: 0, intl: 0, http: 0 };
    this.telemetryRing.fill(undefined);
    this.telemetryWriteIdx = 0;
    this.telemetryCount = 0;
    this.periodStartAt = new Date().toISOString();
    this.enqueueStubEvent({
      eventType: 'stats_reset',
      instanceId: '*',
      protocol: '',
      account: '',
      sessionId: '',
      remoteIp: '',
      summary: '清空全部挡板实时统计计数',
      detail: { scope: 'all' },
      createdAt: new Date().toISOString(),
    });
    this.sampleTelemetryTick(true);
  }

  listAccounts(): StubAccount[] {
    return this.stubEngine.getAccounts();
  }

  upsertAccount(acc: StubAccount): StubAccount {
    const saved = this.db ? this.db.upsertStubAccount(acc) : acc;
    const all = this.db
      ? this.db.listStubAccounts()
      : [...this.stubEngine.getAccounts().filter((a) => a.id !== saved.id), saved];
    this.stubEngine.setAccounts(all);
    this.syncWorkerAccounts();
    return saved;
  }

  deleteAccount(id: string): boolean {
    const ok = this.db ? this.db.deleteStubAccount(id) : true;
    const all = this.db
      ? this.db.listStubAccounts()
      : this.stubEngine.getAccounts().filter((a) => a.id !== id);
    this.stubEngine.setAccounts(all);
    this.syncWorkerAccounts();
    return ok;
  }

  listRules(): StubRule[] {
    return this.stubEngine.getRulesWithHits();
  }

  upsertRule(rule: StubRule): StubRule {
    const saved = this.db ? this.db.upsertStubRule(rule) : rule;
    const all = this.db
      ? this.db.listStubRules()
      : [...this.stubEngine.getRulesWithHits().filter((r) => r.id !== saved.id), saved];
    this.stubEngine.setRules(all);
    this.syncWorkerRules();
    return this.stubEngine.getRulesWithHits().find((r) => r.id === saved.id) ?? saved;
  }

  deleteRule(id: string): boolean {
    const ok = this.db ? this.db.deleteStubRule(id) : true;
    const all = this.db
      ? this.db.listStubRules()
      : this.stubEngine.getRulesWithHits().filter((r) => r.id !== id);
    this.stubEngine.setRules(all);
    this.syncWorkerRules();
    return ok;
  }

  resetRuleHits(): void {
    this.stubEngine.resetHits();
    if (this.stubWorkers) {
      for (const srv of this.servers.values()) {
        if (srv instanceof WorkerStubProxy) {
          srv.resetHits();
        }
      }
    }
  }

  workerLoad(){
    return Array.from(this.servers.values()).flatMap(s=>s instanceof WorkerStubProxy ?
      [{name:s.getConfig().name,util:s.workerLoad()}]:[]);
  }

  getStatuses(): MockGatewayConfig[] {
    return Array.from(this.servers.values()).map((s) => publicStub(s.getConfig()));
  }

  private sampleTelemetryTick(broadcast: boolean): void {
    const instances = this.getStatuses();
    const now = new Date();
    const timestamp = now.toISOString();
    const timeLabel = now.toLocaleTimeString('zh-CN', { hour12: false });

    const perProtocol: StubTelemetryPoint['perProtocol'] = {
      cmpp2: { inboundTps: 0, reportTps: 0, sessions: 0 },
      cmpp3: { inboundTps: 0, reportTps: 0, sessions: 0 },
      sgip12: { inboundTps: 0, reportTps: 0, sessions: 0 },
      smgp3: { inboundTps: 0, reportTps: 0, sessions: 0 },
      smpp34: { inboundTps: 0, reportTps: 0, sessions: 0 },
      http_plain: { inboundTps: 0, reportTps: 0, sessions: 0 },
      http_techown: { inboundTps: 0, reportTps: 0, sessions: 0 },
      http_gw: { inboundTps: 0, reportTps: 0, sessions: 0 },
      http_v3: { inboundTps: 0, reportTps: 0, sessions: 0 },
    };
    const perInstance: StubTelemetryPoint['perInstance'] = {};

    let totalInboundTps = 0;
    let totalOutboundReportTps = 0;
    let totalSessions = 0;
    let cmccInboundTps = 0;
    let cuccInboundTps = 0;
    let ctccInboundTps = 0;
    let intlInboundTps = 0;
    let httpInboundTps = 0;
    let cmccReportTps = 0;
    let cuccReportTps = 0;
    let ctccReportTps = 0;
    let intlReportTps = 0;
    let httpReportTps = 0;
    const allRespLatencies: Array<StubReportRespLatency | undefined> = [];
    const carrierRespLatencies: Record<CarrierKey, Array<StubReportRespLatency | undefined>> = {
      cmcc: [],
      cucc: [],
      ctcc: [],
      intl: [],
      http: [],
    };

    for (const inst of instances) {
      const id = inst.id ?? inst.protocol;
      const prev = this.prevInstanceCounters.get(id);
      const inTps = prev
        ? Math.max(0, inst.totalReceived - prev.received)
        : (inst.inboundSubmitTps ?? inst.totalReceived);
      const rptTps = prev
        ? Math.max(0, inst.totalReportsSent - prev.reports)
        : (inst.outboundReportTps ?? inst.totalReportsSent);
      this.prevInstanceCounters.set(id, {
        received: inst.totalReceived,
        reports: inst.totalReportsSent,
      });
      this.latestInstanceRates.set(id, { inboundTps: inTps, reportTps: rptTps });

      const sess = inst.activeSessions ?? 0;

      totalInboundTps += inTps;
      totalOutboundReportTps += rptTps;
      totalSessions += sess;

      perProtocol[inst.protocol].inboundTps += inTps;
      perProtocol[inst.protocol].reportTps += rptTps;
      perProtocol[inst.protocol].sessions += sess;
      perInstance[id] = { inboundTps: inTps, reportTps: rptTps, sessions: sess };

      const carrier = protocolToCarrier(inst.protocol);
      allRespLatencies.push(inst.reportRespLatency);
      carrierRespLatencies[carrier].push(inst.reportRespLatency);
      if (carrier === 'cmcc') {
        cmccInboundTps += inTps;
        cmccReportTps += rptTps;
      } else if (carrier === 'cucc') {
        cuccInboundTps += inTps;
        cuccReportTps += rptTps;
      } else if (carrier === 'ctcc') {
        ctccInboundTps += inTps;
        ctccReportTps += rptTps;
      } else if (carrier === 'intl') {
        intlInboundTps += inTps;
        intlReportTps += rptTps;
      } else {
        httpInboundTps += inTps;
        httpReportTps += rptTps;
      }
    }

    const totalRespLat = aggregateReportRespLatency(allRespLatencies);
    const cmccRespLat = aggregateReportRespLatency(carrierRespLatencies.cmcc);
    const cuccRespLat = aggregateReportRespLatency(carrierRespLatencies.cucc);
    const ctccRespLat = aggregateReportRespLatency(carrierRespLatencies.ctcc);
    const intlRespLat = aggregateReportRespLatency(carrierRespLatencies.intl);
    const httpRespLat = aggregateReportRespLatency(carrierRespLatencies.http);

    if (totalInboundTps > this.peakInboundTps) this.peakInboundTps = totalInboundTps;
    if (cmccInboundTps > this.carrierPeakInboundTps.cmcc) this.carrierPeakInboundTps.cmcc = cmccInboundTps;
    if (cuccInboundTps > this.carrierPeakInboundTps.cucc) this.carrierPeakInboundTps.cucc = cuccInboundTps;
    if (ctccInboundTps > this.carrierPeakInboundTps.ctcc) this.carrierPeakInboundTps.ctcc = ctccInboundTps;
    if (intlInboundTps > this.carrierPeakInboundTps.intl) this.carrierPeakInboundTps.intl = intlInboundTps;
    if (httpInboundTps > this.carrierPeakInboundTps.http) this.carrierPeakInboundTps.http = httpInboundTps;

    const pt: StubTelemetryPoint = {
      timestamp,
      timeLabel,
      totalInboundTps,
      totalOutboundReportTps,
      totalSessions,
      reportRespAvgMs: totalRespLat.avgMs,
      reportRespP95Ms: totalRespLat.p95Ms,
      reportRespP99Ms: totalRespLat.p99Ms,
      reportRespMaxMs: totalRespLat.maxMs,
      cmccReportRespAvgMs: cmccRespLat.avgMs,
      cuccReportRespAvgMs: cuccRespLat.avgMs,
      ctccReportRespAvgMs: ctccRespLat.avgMs,
      intlReportRespAvgMs: intlRespLat.avgMs,
      httpReportRespAvgMs: httpRespLat.avgMs,
      cmccReportRespP95Ms: cmccRespLat.p95Ms,
      cuccReportRespP95Ms: cuccRespLat.p95Ms,
      ctccReportRespP95Ms: ctccRespLat.p95Ms,
      intlReportRespP95Ms: intlRespLat.p95Ms,
      httpReportRespP95Ms: httpRespLat.p95Ms,
      cmccInboundTps,
      cuccInboundTps,
      ctccInboundTps,
      intlInboundTps,
      httpInboundTps,
      cmccReportTps,
      cuccReportTps,
      ctccReportTps,
      intlReportTps,
      httpReportTps,
      perProtocol,
      perInstance,
    };

    this.telemetryRing[this.telemetryWriteIdx] = pt;
    this.telemetryWriteIdx = (this.telemetryWriteIdx + 1) % this.maxTelemetryPoints;
    if (this.telemetryCount < this.maxTelemetryPoints) {
      this.telemetryCount++;
    }

    const snap = this.buildTelemetrySnapshot(1);
    this.trackSessionLifecycle(instances);
    this.updateMinuteRollup(now, snap, totalRespLat);
    this.evaluateStubAlerts(snap);
    this.flushPersistenceBuffers();

    if (broadcast && this.onStubTelemetry) {
      this.onStubTelemetry(snap);
    }
  }

  private trackSessionLifecycle(instances: MockGatewayConfig[]): void {
    if (!this.db) return;
    const seenKeys = new Set<string>();
    const nowIso = new Date().toISOString();
    for (const inst of instances) {
      const instanceId = inst.id ?? inst.protocol;
      for (const s of inst.sessions ?? []) {
        const key = `${instanceId}\0${s.sessionId}`;
        seenKeys.add(key);
        const prev = this.knownSessions.get(key);
        if (!prev) {
          this.knownSessions.set(key, {
            instanceId,
            protocol: inst.protocol,
            account: s.account,
            remoteIp: s.remoteIp,
            remotePort: s.remotePort,
            connectedAt: s.connectedAt,
            authenticated: s.authenticated,
            receivedCount: s.receivedCount,
            failedCount: s.failedCount,
          });
          this.enqueueStubEvent({
            eventType: 'session_connect',
            instanceId,
            protocol: inst.protocol,
            account: s.account,
            sessionId: s.sessionId,
            remoteIp: s.remoteIp,
            summary: `客户端上线 (${s.account || '未鉴权'} @ ${s.remoteIp}:${s.remotePort})`,
            detail: {
              remotePort: s.remotePort,
              authenticated: s.authenticated,
              connectedAt: s.connectedAt,
            },
            createdAt: nowIso,
          });
        } else {
          if (!prev.authenticated && s.authenticated) {
            prev.authenticated = true;
            prev.account = s.account;
          }
          prev.receivedCount = s.receivedCount;
          prev.failedCount = s.failedCount;
          if (s.account) prev.account = s.account;
        }
      }
    }
    for (const [key, prev] of this.knownSessions) {
      if (!seenKeys.has(key)) {
        this.knownSessions.delete(key);
        const durationSec = Math.max(
          0,
          Math.round((Date.now() - (Date.parse(prev.connectedAt) || Date.now())) / 1000)
        );
        this.enqueueStubEvent({
          eventType: 'session_disconnect',
          instanceId: prev.instanceId,
          protocol: prev.protocol,
          account: prev.account,
          sessionId: key.split('\0')[1] ?? '',
          remoteIp: prev.remoteIp,
          summary: `客户端断开 (${prev.account || 'anonymous'} @ ${prev.remoteIp}, 在线 ${durationSec}s, 收 ${prev.receivedCount} 条)`,
          detail: {
            remotePort: prev.remotePort,
            durationSec,
            receivedCount: prev.receivedCount,
            failedCount: prev.failedCount,
          },
          createdAt: nowIso,
        });
      }
    }
  }

  private updateMinuteRollup(
    now: Date,
    snap: StubTelemetrySnapshot,
    respLat1s?: StubReportRespLatency
  ): void {
    if (!this.db) return;
    const tsMinute = Math.floor(now.getTime() / 60_000);
    if (this.currentRollupMinute !== tsMinute) {
      this.currentRollupMinute = tsMinute;
      this.rollupTicks = 0;
      this.rollupInboundSum = 0;
      this.rollupReportSum = 0;
      this.rollupPeakInbound = 0;
      this.rollupRespAvgSum = 0;
      this.rollupRespAvgTicks = 0;
      this.rollupRespP95Max = 0;
      this.rollupRespMax = 0;
      this.rollupDeltaReceived = 0;
      this.rollupDeltaFailed = 0;
      this.rollupDeltaThrottled = 0;
      this.rollupDeltaDropped = 0;
      this.rollupDeltaReports = 0;
    }
    if (respLat1s && respLat1s.count > 0) {
      this.rollupRespAvgSum += respLat1s.avgMs;
      this.rollupRespAvgTicks++;
      if (respLat1s.p95Ms > this.rollupRespP95Max) this.rollupRespP95Max = respLat1s.p95Ms;
      if (respLat1s.maxMs > this.rollupRespMax) this.rollupRespMax = respLat1s.maxMs;
    }
    if (this.prevRollupTotals) {
      this.rollupDeltaReceived += Math.max(0, snap.totalReceived - this.prevRollupTotals.received);
      this.rollupDeltaFailed += Math.max(0, snap.totalFailed - this.prevRollupTotals.failed);
      this.rollupDeltaThrottled += Math.max(0, snap.totalThrottled - this.prevRollupTotals.throttled);
      this.rollupDeltaDropped += Math.max(0, snap.totalDropped - this.prevRollupTotals.dropped);
      this.rollupDeltaReports += Math.max(0, snap.totalReportsSent - this.prevRollupTotals.reports);
    } else if (snap.totalReceived > 0) {
      this.rollupDeltaReceived += snap.totalReceived;
      this.rollupDeltaFailed += snap.totalFailed;
      this.rollupDeltaThrottled += snap.totalThrottled;
      this.rollupDeltaDropped += snap.totalDropped;
      this.rollupDeltaReports += snap.totalReportsSent;
    }
    this.prevRollupTotals = {
      received: snap.totalReceived,
      failed: snap.totalFailed,
      throttled: snap.totalThrottled,
      dropped: snap.totalDropped,
      reports: snap.totalReportsSent,
    };
    this.rollupTicks++;
    this.rollupInboundSum += snap.totalInboundTps;
    this.rollupReportSum += snap.totalOutboundReportTps;
    if (snap.totalInboundTps > this.rollupPeakInbound) {
      this.rollupPeakInbound = snap.totalInboundTps;
    }
    // Persist once per minute (at tick 1 and every 15s thereafter for freshness without write amplification)
    if (this.rollupTicks === 1 || this.rollupTicks % 15 === 0) {
      const totalBp = snap.instances.reduce(
        (sum, i) => sum + (i.totalBackpressureDropped ?? 0),
        0
      );
      const byCarrier: StubTelemetryRollupPoint['byCarrier'] = {};
      for (const c of snap.carriers) {
        byCarrier[c.carrier] = {
          inboundTps: c.inboundSubmitTps,
          reportTps: c.outboundReportTps,
          sessions: c.activeSessions,
        };
      }
      const byAccount: StubTelemetryRollupPoint['byAccount'] = {};
      for (const a of snap.byAccount ?? []) {
        byAccount[a.account] = {
          received: a.received,
          failed: a.failed,
          throttled: a.throttled,
          inboundTps: a.inboundTps,
        };
      }
      try {
        this.db.upsertStubTelemetryRollup({
          tsMinute,
          timestamp: new Date(tsMinute * 60_000).toISOString(),
          timeLabel: now.toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5),
          totalReceived: snap.totalReceived,
          totalFailed: snap.totalFailed,
          totalThrottled: snap.totalThrottled,
          totalDropped: snap.totalDropped,
          totalBackpressure: totalBp,
          deltaReceived: this.rollupDeltaReceived,
          deltaFailed: this.rollupDeltaFailed,
          deltaThrottled: this.rollupDeltaThrottled,
          deltaDropped: this.rollupDeltaDropped,
          deltaReports: this.rollupDeltaReports,
          peakInboundTps: this.rollupPeakInbound,
          avgInboundTps: Number((this.rollupInboundSum / this.rollupTicks).toFixed(2)),
          avgReportTps: Number((this.rollupReportSum / this.rollupTicks).toFixed(2)),
          avgReportRespMs:
            this.rollupRespAvgTicks > 0
              ? Number((this.rollupRespAvgSum / this.rollupRespAvgTicks).toFixed(2))
              : 0,
          p95ReportRespMs: Number(this.rollupRespP95Max.toFixed(2)),
          maxReportRespMs: Number(this.rollupRespMax.toFixed(2)),
          activeSessions: snap.totalSessions,
          byCarrier,
          byAccount,
        });
      } catch {
        // ignore transient sqlite write errors during shutdown
      }
    }
  }

  private evaluateStubAlerts(snap: StubTelemetrySnapshot): void {
    if (!this.db) return;
    const cfg = this.db.getStubAlertConfig();
    if (!cfg.enabled || !cfg.webhookUrl.trim()) {
      this.lastAlertSessions = snap.totalSessions;
      return;
    }
    const now = Date.now();
    const cooldownMs = Math.max(10, cfg.cooldownSec || 60) * 1000;
    const canFire = (key: string) => {
      const last = this.alertCooldowns.get(key) ?? 0;
      if (now - last < cooldownMs) return false;
      this.alertCooldowns.set(key, now);
      return true;
    };

    const totalBp = snap.instances.reduce(
      (sum, i) => sum + (i.totalBackpressureDropped ?? 0),
      0
    );
    const bpDelta = Math.max(0, totalBp - this.lastAlertBackpressure);
    this.lastAlertBackpressure = totalBp;

    const throttleDelta = Math.max(0, snap.totalThrottled - this.lastAlertThrottled);
    this.lastAlertThrottled = snap.totalThrottled;

    if (cfg.alertOnSessionDrop && this.lastAlertSessions > 0 && snap.totalSessions === 0) {
      if (canFire('session_drop')) {
        const title = '所有外部客户端连接已断开';
        this.enqueueStubEvent({
          eventType: 'alert_triggered',
          instanceId: '*',
          protocol: '',
          account: '',
          sessionId: '',
          remoteIp: '',
          summary: `触发告警: ${title}`,
          detail: { key: 'session_drop', prevSessions: this.lastAlertSessions },
          createdAt: snap.timestamp,
        });
        void sendStubAlertWebhook(cfg.webhookUrl, title, [
          `上一秒在线会话: ${this.lastAlertSessions} → 当前在线: 0`,
          `时间: ${snap.timestamp}`,
        ]);
      }
    }
    this.lastAlertSessions = snap.totalSessions;

    const errRate = snap.totalReceived >= 20 ? 100 - snap.acceptRatePct : 0;
    if (cfg.maxErrorRatePct > 0 && errRate >= cfg.maxErrorRatePct) {
      if (canFire('error_rate')) {
        const title = `拒收/失败率超限 (${errRate.toFixed(1)}%)`;
        this.enqueueStubEvent({
          eventType: 'alert_triggered',
          instanceId: '*',
          protocol: '',
          account: '',
          sessionId: '',
          remoteIp: '',
          summary: `触发告警: ${title}`,
          detail: { key: 'error_rate', errRate, threshold: cfg.maxErrorRatePct },
          createdAt: snap.timestamp,
        });
        void sendStubAlertWebhook(cfg.webhookUrl, title, [
          `累计接收: ${snap.totalReceived} | 失败: ${snap.totalFailed} | 受理率: ${snap.acceptRatePct}%`,
          `阈值: >= ${cfg.maxErrorRatePct}%`,
        ]);
      }
    }

    if (cfg.maxBackpressureDrops > 0 && bpDelta >= cfg.maxBackpressureDrops) {
      if (canFire('backpressure')) {
        const title = `TCP 写缓冲背压丢包突增 (+${bpDelta})`;
        this.enqueueStubEvent({
          eventType: 'alert_triggered',
          instanceId: '*',
          protocol: '',
          account: '',
          sessionId: '',
          remoteIp: '',
          summary: `触发告警: ${title}`,
          detail: { key: 'backpressure', bpDelta, totalBp },
          createdAt: snap.timestamp,
        });
        void sendStubAlertWebhook(cfg.webhookUrl, title, [
          `累计背压丢包: ${totalBp} | 在线会话: ${snap.totalSessions}`,
        ]);
      }
    }

    if (cfg.maxThrottlePerMin > 0 && throttleDelta * 60 >= cfg.maxThrottlePerMin) {
      if (canFire('throttle')) {
        const title = `流控拒收速率突增 (+${throttleDelta}/s)`;
        this.enqueueStubEvent({
          eventType: 'alert_triggered',
          instanceId: '*',
          protocol: '',
          account: '',
          sessionId: '',
          remoteIp: '',
          summary: `触发告警: ${title}`,
          detail: { key: 'throttle', throttleDelta, totalThrottled: snap.totalThrottled },
          createdAt: snap.timestamp,
        });
        void sendStubAlertWebhook(cfg.webhookUrl, title, [
          `累计流控: ${snap.totalThrottled} | 实时入站 TPS: ${snap.totalInboundTps}`,
        ]);
      }
    }
  }

  private readTelemetryTail(limit: number): StubTelemetryPoint[] {
    const count = Math.min(this.telemetryCount, Math.max(0, limit));
    if (count === 0) return [];
    const out = new Array<StubTelemetryPoint>(count);
    const startIdx =
      (this.telemetryWriteIdx - count + this.maxTelemetryPoints) % this.maxTelemetryPoints;
    for (let i = 0; i < count; i++) {
      out[i] = this.telemetryRing[(startIdx + i) % this.maxTelemetryPoints]!;
    }
    return out;
  }

  private buildTelemetrySnapshot(historyLimit: number): StubTelemetrySnapshot {
    const rawInstances = this.getStatuses();
    const instances = rawInstances.map((inst) => {
      const rate = this.latestInstanceRates.get(inst.id ?? inst.protocol);
      if (!rate) return inst;
      return {
        ...inst,
        inboundSubmitTps: rate.inboundTps,
        outboundReportTps: rate.reportTps,
      };
    });
    const errorCodeCounts: Record<string, number> = {};
    const carrierBuckets: Record<CarrierKey, MockGatewayConfig[]> = {
      cmcc: [],
      cucc: [],
      ctcc: [],
      intl: [],
      http: [],
    };

    let runningInstances = 0;
    let totalSessions = 0;
    let totalTcpConnections = 0;
    let totalInFlightRequests = 0;
    let totalInboundTps = 0;
    let totalOutboundReportTps = 0;
    let totalReceived = 0;
    let totalFailed = 0;
    let totalReportsSent = 0;
    let totalThrottled = 0;
    let totalDropped = 0;
    let totalReportRespPending = 0;

    for (const inst of instances) {
      if (inst.running) runningInstances++;
      totalSessions += inst.activeSessions;
      totalTcpConnections += inst.activeTcpConnections ?? inst.activeSessions;
      totalInFlightRequests += inst.inFlightRequests ?? 0;
      totalInboundTps += inst.inboundSubmitTps ?? 0;
      totalOutboundReportTps += inst.outboundReportTps ?? 0;
      totalReceived += inst.totalReceived;
      totalFailed += inst.totalFailed;
      totalReportsSent += inst.totalReportsSent;
      totalThrottled += inst.totalThrottled ?? 0;
      totalDropped += inst.totalDropped ?? 0;
      totalReportRespPending += inst.reportRespPending ?? 0;
      for (const [code, cnt] of Object.entries(inst.errorCodeCounts ?? {})) {
        errorCodeCounts[code] = (errorCodeCounts[code] ?? 0) + cnt;
      }
      carrierBuckets[protocolToCarrier(inst.protocol)].push(inst);
    }

    if (totalInboundTps > this.peakInboundTps) this.peakInboundTps = totalInboundTps;
    const totalAccepted = Math.max(0, totalReceived - totalFailed);
    const acceptRatePct =
      totalReceived > 0 ? Number(((totalAccepted / totalReceived) * 100).toFixed(2)) : 100;

    const carriers: StubCarrierSummary[] = CARRIER_META.filter(
      (meta) => meta.alwaysShow || carrierBuckets[meta.carrier].length > 0
    ).map((meta) => {
      const list = carrierBuckets[meta.carrier];
      const errMap: Record<string, number> = {};
      let running = 0;
      let sessions = 0;
      let tcpConns = 0;
      let inFlightReqs = 0;
      let cbActive = 0;
      let inTps = 0;
      let rptTps = 0;
      let rx = 0;
      let fail = 0;
      let throttled = 0;
      let dropped = 0;
      let reportsSent = 0;
      for (const inst of list) {
        if (inst.running) running++;
        sessions += inst.activeSessions;
        tcpConns += inst.activeTcpConnections ?? inst.activeSessions;
        inFlightReqs += inst.inFlightRequests ?? 0;
        cbActive += inst.callbackActiveSockets ?? 0;
        inTps += inst.inboundSubmitTps ?? 0;
        rptTps += inst.outboundReportTps ?? 0;
        rx += inst.totalReceived;
        fail += inst.totalFailed;
        throttled += inst.totalThrottled ?? 0;
        dropped += inst.totalDropped ?? 0;
        reportsSent += inst.totalReportsSent;
        for (const [code, cnt] of Object.entries(inst.errorCodeCounts ?? {})) {
          errMap[code] = (errMap[code] ?? 0) + cnt;
        }
      }
      if (inTps > this.carrierPeakInboundTps[meta.carrier]) {
        this.carrierPeakInboundTps[meta.carrier] = inTps;
      }
      const cResp1s = aggregateReportRespLatency(list.map((i) => i.reportRespLatency));
      const cRespOverall = aggregateReportRespLatency(list.map((i) => i.reportRespLatencyOverall));
      const cResp = cResp1s.count > 0 ? cResp1s : cRespOverall;
      const accepted = Math.max(0, rx - fail);
      return {
        carrier: meta.carrier,
        label: meta.label,
        protocols: meta.protocols,
        runningInstances: running,
        totalInstances: list.length,
        activeSessions: sessions,
        activeTcpConnections: tcpConns,
        inFlightRequests: inFlightReqs,
        callbackActiveSockets: cbActive,
        inboundSubmitTps: inTps,
        outboundReportTps: rptTps,
        peakInboundTps: this.carrierPeakInboundTps[meta.carrier],
        totalReceived: rx,
        totalAccepted: accepted,
        totalFailed: fail,
        totalThrottled: throttled,
        totalDropped: dropped,
        totalReportsSent: reportsSent,
        acceptRatePct: rx > 0 ? Number(((accepted / rx) * 100).toFixed(2)) : 100,
        reportRespAvgMs: cResp.avgMs,
        reportRespP95Ms: cResp.p95Ms,
        reportRespP99Ms: cResp.p99Ms,
        reportRespMaxMs: cResp.maxMs,
        reportRespCount: cRespOverall.count,
        errorCodeCounts: errMap,
      };
    });

    const rules = this.stubEngine.getRulesWithHits();
    const totalRuleHits = rules.reduce((sum, r) => sum + (r.hitCount ?? 0), 0);
    const configuredAccounts = this.stubEngine.getAccounts();
    const accountCfgMap = new Map<string, StubAccount>();
    for (const a of configuredAccounts) {
      if (!accountCfgMap.has(a.account)) accountCfgMap.set(a.account, a);
    }
    const accAgg = new Map<string, StubAccountTelemetry>();
    for (const inst of instances) {
      const instLabel = `${inst.name} (${inst.port})`;
      for (const [accName, st] of Object.entries(inst.accountStats ?? {})) {
        const cfg = accountCfgMap.get(accName);
        let entry = accAgg.get(accName);
        if (!entry) {
          entry = {
            account: accName,
            received: 0,
            accepted: 0,
            failed: 0,
            throttled: 0,
            reportsSent: 0,
            activeSessions: 0,
            inboundTps: 0,
            dailyUsed: 0,
            maxTps: cfg?.maxTps ?? 0,
            dailyQuota: cfg?.dailyQuota ?? 0,
            acceptRatePct: 100,
            errorCodeCounts: {},
            instances: [],
          };
          accAgg.set(accName, entry);
        }
        entry.received += st.received;
        entry.accepted += st.accepted;
        entry.failed += st.failed;
        entry.throttled += st.throttled;
        entry.reportsSent += st.reportsSent;
        entry.activeSessions += st.activeSessions;
        entry.inboundTps += st.inboundTps;
        entry.dailyUsed += st.dailyUsed;
        if (!entry.instances.includes(instLabel)) entry.instances.push(instLabel);
        for (const [code, cnt] of Object.entries(st.errorCodeCounts ?? {})) {
          entry.errorCodeCounts[code] = (entry.errorCodeCounts[code] ?? 0) + cnt;
        }
      }
    }
    const byAccount: StubAccountTelemetry[] = Array.from(accAgg.values())
      .map((a) => ({
        ...a,
        acceptRatePct:
          a.received > 0 ? Number(((a.accepted / a.received) * 100).toFixed(2)) : 100,
      }))
      .sort((a, b) => b.inboundTps - a.inboundTps || b.received - a.received);

    const totalResp1s = aggregateReportRespLatency(instances.map((i) => i.reportRespLatency));
    const totalRespOverall = aggregateReportRespLatency(
      instances.map((i) => i.reportRespLatencyOverall)
    );
    const totalRespDisp = totalResp1s.count > 0 ? totalResp1s : totalRespOverall;

    return {
      timestamp: new Date().toISOString(),
      totalSessions,
      totalTcpConnections,
      totalInFlightRequests,
      runningInstances,
      totalInstances: instances.length,
      totalInboundTps,
      totalOutboundReportTps,
      peakInboundTps: this.peakInboundTps,
      totalReceived,
      totalAccepted,
      totalFailed,
      totalReportsSent,
      totalThrottled,
      totalDropped,
      acceptRatePct,
      reportRespAvgMs: totalRespDisp.avgMs,
      reportRespP95Ms: totalRespDisp.p95Ms,
      reportRespP99Ms: totalRespDisp.p99Ms,
      reportRespMaxMs: totalRespDisp.maxMs,
      reportRespCount: totalRespOverall.count,
      reportRespPending: totalReportRespPending,
      rulesCount: rules.filter((r) => r.enabled).length,
      totalRuleHits,
      accountsCount: configuredAccounts.filter((a) => a.enabled).length,
      errorCodeCounts,
      carriers,
      byAccount,
      instances,
      history: this.readTelemetryTail(historyLimit),
    };
  }

  getTelemetry(windowSec?: number): StubTelemetrySnapshot {
    const defaultCap = Math.min(this.maxTelemetryPoints, 3600);
    const lim =
      windowSec && Number.isFinite(windowSec) && windowSec > 0
        ? Math.max(10, Math.min(this.maxTelemetryPoints, Math.floor(windowSec)))
        : defaultCap;
    return this.buildTelemetrySnapshot(lim);
  }

  searchInbox(params?: {
    protocol?: ProtocolType;
    phone?: string;
    keyword?: string;
    limit?: number;
  }): MockInboxItem[] {
    let items = params?.protocol
      ? this.inbox.filter((i) => i.protocol === params.protocol)
      : [...this.inbox];
    if (params?.phone) {
      const p = params.phone.trim();
      items = items.filter((i) => i.phone.includes(p));
    }
    if (params?.keyword) {
      const kw = params.keyword.trim().toLowerCase();
      items = items.filter(
        (i) =>
          i.text.toLowerCase().includes(kw) ||
          i.spId.toLowerCase().includes(kw) ||
          i.msgId.toLowerCase().includes(kw)
      );
    }
    const lim = Math.max(1, Math.min(500, params?.limit ?? 100));
    return items.slice(0, lim);
  }

  getInbox(protocol?: ProtocolType): MockInboxItem[] {
    if (!protocol) return [...this.inbox];
    return this.inbox.filter((i) => i.protocol === protocol);
  }

  clearInbox(includePersisted = false): void {
    this.inbox.length = 0;
    if (includePersisted && this.db) {
      this.pendingInboxWrites.clear();
      this.db.deleteStubInboxRecords();
    }
  }

  hasActiveSession(idOrProtocol: string): boolean {
    const srv = this.resolveServer(idOrProtocol);
    return srv ? srv.hasActiveSession() : false;
  }

  async pushMockMo(
    idOrProtocol: string,
    params: {
      srcPhone: string;
      destId: string;
      content: string;
      encodingMode?: EncodingMode;
      udhMode?: UdhMode;
      account?: string;
      targetAccount?: string;
      targetSessionId?: string;
      callbackHost?: string;
      callbackPort?: number;
    }
  ): Promise<number> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    const segments = await srv.pushMo(params);
    const cfg = srv.getConfig();
    const nowIso = new Date().toISOString();
    if (this.db) {
      const moRec: StubMoRecord = {
        id: `mopush:${cfg.protocol}:${Date.now()}:${crypto.randomBytes(3).toString('hex')}`,
        direction: 'stub_push',
        protocol: cfg.protocol,
        instanceId: cfg.id,
        account: params.targetAccount ?? params.account ?? '',
        srcPhone: params.srcPhone,
        destId: params.destId,
        msgId: '',
        msgFmt: 8,
        isLongSms: segments > 1,
        text: params.content,
        receivedAt: nowIso,
      };
      this.pendingMoWrites.set(moRec.id, moRec);
      this.enqueueStubEvent({
        eventType: 'mo_push',
        instanceId: cfg.id ?? cfg.protocol,
        protocol: cfg.protocol,
        account: params.targetAccount ?? params.account ?? '',
        sessionId: params.targetSessionId ?? '',
        remoteIp: '',
        summary: `推送上行 MO (${params.srcPhone} → ${params.destId}, ${segments} 分片)`,
        detail: {
          srcPhone: params.srcPhone,
          destId: params.destId,
          segments,
          preview: params.content.slice(0, 80),
        },
        createdAt: nowIso,
      });
    }
    return segments;
  }

  async kickSession(
    idOrProtocol: string,
    sessionId: string,
    mode: 'graceful' | 'rst' = 'graceful'
  ): Promise<boolean> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    const ok = await srv.kickSession(sessionId, mode);
    if (ok) {
      const cfg = srv.getConfig();
      this.enqueueStubEvent({
        eventType: 'session_kick',
        instanceId: cfg.id ?? cfg.protocol,
        protocol: cfg.protocol,
        account: '',
        sessionId,
        remoteIp: '',
        summary: `${mode === 'rst' ? 'TCP RST 强制闪断' : '优雅踢断'}会话 ${sessionId}`,
        detail: { mode },
        createdAt: new Date().toISOString(),
      });
    }
    return ok;
  }

  async kickAccount(
    idOrProtocol: string,
    account: string,
    mode: 'graceful' | 'rst' = 'graceful'
  ): Promise<number> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    const count = await srv.kickAccount(account, mode);
    if (count > 0) {
      const cfg = srv.getConfig();
      this.enqueueStubEvent({
        eventType: 'session_kick',
        instanceId: cfg.id ?? cfg.protocol,
        protocol: cfg.protocol,
        account,
        sessionId: '',
        remoteIp: '',
        summary: `按账号踢断 ${account} (${count} 条会话, ${mode})`,
        detail: { mode, kickedCount: count },
        createdAt: new Date().toISOString(),
      });
    }
    return count;
  }

  async setSessionBlackhole(
    idOrProtocol: string,
    sessionId: string,
    enabled: boolean
  ): Promise<boolean> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    const ok = await srv.setSessionBlackhole(sessionId, enabled);
    if (ok) {
      const cfg = srv.getConfig();
      this.enqueueStubEvent({
        eventType: 'session_blackhole',
        instanceId: cfg.id ?? cfg.protocol,
        protocol: cfg.protocol,
        account: '',
        sessionId,
        remoteIp: '',
        summary: enabled ? `会话 ${sessionId} 开启黑洞静音` : `会话 ${sessionId} 解除黑洞静音`,
        detail: { enabled },
        createdAt: new Date().toISOString(),
      });
    }
    return ok;
  }

  getTelemetryHistory(
    rangeHours: number,
    options?: { from?: string; to?: string }
  ): StubTelemetryRollupPoint[] {
    if (!this.db) return [];
    return this.db.queryStubTelemetryRollups(rangeHours, options);
  }

  queryInboxHistory(params?: {
    protocol?: string;
    phone?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): PaginatedResult<MockInboxItem> {
    if (!this.db) {
      const items = this.searchInbox({
        protocol: params?.protocol && params.protocol !== 'all' ? (params.protocol as ProtocolType) : undefined,
        phone: params?.phone,
        keyword: params?.keyword,
        limit: params?.limit,
      });
      return { items, total: items.length, limit: params?.limit ?? 100, offset: 0 };
    }
    this.flushPersistenceBuffers();
    return this.db.queryStubInbox(params);
  }

  queryMoHistory(params?: {
    protocol?: string;
    direction?: string;
    phone?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): PaginatedResult<StubMoRecord> {
    if (!this.db) {
      const items: StubMoRecord[] = this.moInbox.map((m) => ({
        ...m,
        direction: 'client_recv',
      }));
      return { items, total: items.length, limit: params?.limit ?? 100, offset: 0 };
    }
    this.flushPersistenceBuffers();
    return this.db.queryStubMo(params);
  }

  queryEvents(params?: {
    eventType?: string;
    protocol?: string;
    account?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): PaginatedResult<StubEventRecord> {
    if (!this.db) {
      return { items: [], total: 0, limit: params?.limit ?? 100, offset: 0 };
    }
    this.flushPersistenceBuffers();
    return this.db.queryStubEvents(params);
  }

  archiveSnapshot(options?: {
    name?: string;
    note?: string;
    trigger?: 'manual' | 'auto_reset' | 'auto_shutdown';
  }): StubArchiveRecord | null {
    if (!this.db) return null;
    this.flushPersistenceBuffers();
    const nowIso = new Date().toISOString();
    const snapshot = this.buildTelemetrySnapshot(Math.min(this.maxTelemetryPoints, 600));
    const trigger = options?.trigger ?? 'manual';
    const name =
      options?.name?.trim() ||
      `挡板数据归档 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
    const detail: StubArchiveDetail = {
      id: `stub-arch-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      name,
      trigger,
      note: options?.note?.trim() ?? '',
      periodStart: this.periodStartAt,
      periodEnd: nowIso,
      totalReceived: snapshot.totalReceived,
      totalAccepted: snapshot.totalAccepted,
      totalFailed: snapshot.totalFailed,
      totalReportsSent: snapshot.totalReportsSent,
      totalThrottled: snapshot.totalThrottled,
      totalDropped: snapshot.totalDropped,
      peakInboundTps: snapshot.peakInboundTps,
      acceptRatePct: snapshot.acceptRatePct,
      activeSessions: snapshot.totalSessions,
      createdAt: nowIso,
      snapshot,
    };
    const rec = this.db.insertStubArchive(detail);
    this.enqueueStubEvent({
      eventType: 'snapshot_archived',
      instanceId: '*',
      protocol: '',
      account: '',
      sessionId: '',
      remoteIp: '',
      summary: `归档挡板快照「${rec.name}」(接收 ${rec.totalReceived} / 受理率 ${rec.acceptRatePct}%)`,
      detail: { archiveId: rec.id, trigger },
      createdAt: nowIso,
    });
    this.flushPersistenceBuffers();
    return rec;
  }

  listArchives(limit = 100): StubArchiveRecord[] {
    if (!this.db) return [];
    return this.db.listStubArchives(limit);
  }

  getArchiveDetail(id: string): StubArchiveDetail | null {
    if (!this.db) return null;
    return this.db.getStubArchiveDetail(id);
  }

  deleteArchive(id: string): boolean {
    if (!this.db) return false;
    return this.db.deleteStubArchive(id);
  }

  getRetentionConfig(): StubRetentionConfig {
    if (!this.db) {
      return {
        rollupRetentionDays: 30,
        inboxRetentionDays: 14,
        inboxMaxRows: 50000,
        moRetentionDays: 14,
        moMaxRows: 20000,
        eventRetentionDays: 30,
        eventMaxRows: 50000,
        archiveRetentionDays: 90,
        autoArchiveOnReset: true,
        autoArchiveOnShutdown: true,
      };
    }
    return this.db.getStubRetentionConfig();
  }

  saveRetentionConfig(cfg: StubRetentionConfig): StubRetentionConfig {
    if (!this.db) return cfg;
    return this.db.saveStubRetentionConfig(cfg);
  }

  getStorageStats(): StubStorageStats {
    if (!this.db) {
      return {
        inboxCount: this.inbox.length,
        moCount: this.moInbox.length,
        eventCount: 0,
        rollupCount: 0,
        archiveCount: 0,
        dbSizeBytes: 0,
      };
    }
    this.flushPersistenceBuffers();
    return this.db.getStubStorageStats();
  }

  pruneData() {
    if (!this.db) {
      return {
        inboxDeleted: 0,
        moDeleted: 0,
        eventsDeleted: 0,
        rollupsDeleted: 0,
        archivesDeleted: 0,
      };
    }
    this.flushPersistenceBuffers();
    return this.db.pruneStubData();
  }

  getAlertConfig(): StubAlertConfig {
    if (!this.db) {
      return {
        enabled: false,
        webhookUrl: '',
        cooldownSec: 60,
        maxErrorRatePct: 20,
        maxBackpressureDrops: 100,
        maxThrottlePerMin: 500,
        alertOnSessionDrop: true,
      };
    }
    return this.db.getStubAlertConfig();
  }

  saveAlertConfig(cfg: StubAlertConfig): StubAlertConfig {
    if (!this.db) return cfg;
    return this.db.saveStubAlertConfig(cfg);
  }

  async testAlertWebhook(webhookUrl?: string): Promise<{ ok: boolean; error?: string }> {
    const url = webhookUrl?.trim() || this.getAlertConfig().webhookUrl;
    return sendStubAlertWebhook(url, '告警通道自检测试', [
      '这是一条来自 SMS-Lab 运营商挡板工作台的测试告警消息。',
      `当前时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    ]);
  }

  getMoBatchStatus(): MoBatchJobStatus {
    return { ...this.moBatchStatus };
  }

  stopMoBatch(): MoBatchJobStatus {
    if (this.moBatchTimer) {
      clearInterval(this.moBatchTimer);
      this.moBatchTimer = null;
    }
    if (this.moBatchStatus.running) {
      this.moBatchStatus.running = false;
      this.moBatchStatus.finishedAt = new Date().toISOString();
    }
    return this.getMoBatchStatus();
  }

  startMoBatch(params: {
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
  }): MoBatchJobStatus {
    this.stopMoBatch();
    const srv = this.resolveServer(params.idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${params.idOrProtocol}`);
    const cfg = srv.getConfig();
    const total = Math.max(1, Math.min(50000, Math.floor(params.count || 10)));
    const rate = Math.max(1, Math.min(2000, Math.floor(params.ratePerSec || 10)));
    const prefix = (params.srcPhonePrefix || '1380013').replace(/\D/g, '').slice(0, 7) || '1380013';

    this.moBatchStatus = {
      running: true,
      id: `mobatch-${crypto.randomBytes(4).toString('hex')}`,
      protocol: cfg.protocol,
      instanceId: cfg.id,
      targetAccount: params.targetAccount,
      total,
      sent: 0,
      failed: 0,
      ratePerSec: rate,
      startedAt: new Date().toISOString(),
    };

    const tickMs = 100;
    let carry = 0;
    let seq = 0;
    this.moBatchTimer = setInterval(() => {
      if (!this.moBatchStatus.running) return;
      carry += rate / (1000 / tickMs);
      const batch = Math.floor(carry);
      carry -= batch;
      for (let i = 0; i < batch; i++) {
        if (seq >= total) {
          this.stopMoBatch();
          return;
        }
        seq++;
        const suffix = String(seq % 10000).padStart(4, '0');
        const phone = `${prefix}${suffix}`;
        const content = params.content
          .replace(/\{seq\}/g, String(seq))
          .replace(/\{phone\}/g, phone);
        void Promise.resolve().then(() =>
          srv.pushMo({
            srcPhone: phone,
            destId: params.destId,
            content,
            encodingMode: params.encodingMode,
            udhMode: params.udhMode,
            targetAccount: params.targetAccount,
            targetSessionId: params.targetSessionId,
          })
        )
          .then(() => {
            this.moBatchStatus.sent++;
          })
          .catch((err: unknown) => {
            this.moBatchStatus.failed++;
            this.moBatchStatus.lastError = err instanceof Error ? err.message : String(err);
          });
      }
      if (seq >= total) {
        this.stopMoBatch();
      }
    }, tickMs);
    this.moBatchTimer.unref?.();
    return this.getMoBatchStatus();
  }

  recordMoMessage(event: MoDeliverEvent): void | Promise<void> {
    const parsedUdh = event.tpUdhi === 1 ? parseUdh(event.rawPayload) : null;
    let item: MoMessageItem;
    if (parsedUdh && parsedUdh.total > 1) {
      const res = this.moReassembler.push({
        protocol: event.protocol,
        phone: event.srcPhone,
        refNum: parsedUdh.refNum,
        total: parsedUdh.total,
        seq: parsedUdh.seq,
        bodyBytes: parsedUdh.bodyBytes,
        msgFmt: event.msgFmt,
        msgId: event.msgId,
        spId: event.destId,
      });
      item = {
        id: `mo:${event.protocol}:${event.srcPhone}:${parsedUdh.refNum}:${parsedUdh.total}:${res.createdAt}`,
        protocol: event.protocol,
        channelId: event.channelId,
        srcPhone: event.srcPhone,
        destId: event.destId,
        msgId: event.msgId,
        msgFmt: event.msgFmt,
        isLongSms: true,
        text: decodeSmsBody(res.combinedBytes, event.msgFmt),
        receivedAt: res.updatedAt,
      };
      const existingIdx = this.moInbox.findIndex((x) => x.id === item.id);
      if (existingIdx !== -1) this.moInbox.splice(existingIdx, 1);
    } else {
      item = {
        id: `mo:${event.protocol}:${event.msgId}:${Date.now()}`,
        protocol: event.protocol,
        channelId: event.channelId,
        srcPhone: event.srcPhone,
        destId: event.destId,
        msgId: event.msgId,
        msgFmt: event.msgFmt,
        isLongSms: false,
        text: event.text,
        receivedAt: new Date().toISOString(),
      };
    }
    const publish=()=>{
      this.moInbox.unshift(item);
      if(this.moInbox.length>this.maxInbox) this.moInbox.length=this.maxInbox;
    };
    if(this.db && (event.protocol==='http_plain' || event.protocol==='http_techown')){
      return this.db.storage.adapter.call('upsertStubMoBatch',[{...item,direction:'client_recv'}]).then(()=>{
        publish();
        this.onMoMessage?.(item);
      });
    }
    publish();
    if (this.db) {
      this.pendingMoWrites.set(item.id, {
        ...item,
        direction: 'client_recv',
      });
      if (this.pendingMoWrites.size >= 200) {
        this.flushPersistenceBuffers();
      }
    }
    this.onMoMessage?.(item);
  }

  getMoInbox(protocol?: ProtocolType): MoMessageItem[] {
    if (!protocol) return [...this.moInbox];
    return this.moInbox.filter((i) => i.protocol === protocol);
  }

  clearMoInbox(includePersisted = false): void {
    this.moInbox.length = 0;
    this.moReassembler.clear();
    if (includePersisted && this.db) {
      this.pendingMoWrites.clear();
      this.db.deleteStubMoRecords();
    }
  }
}
