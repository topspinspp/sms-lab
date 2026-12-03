import crypto from 'node:crypto';
import {
  LongSmsReassembler,
  parseUdh,
  type CarrierKey,
  type EncodingMode,
  type MoMessageItem,
  type MockGatewayConfig,
  type MockInboxItem,
  type ProtocolType,
  type StubAccount,
  type StubCarrierSummary,
  type StubRule,
  type StubTelemetryPoint,
  type StubTelemetrySnapshot,
  type UdhMode,
} from '@sms-lab/shared';
import type { SmsLabDatabase } from '../db/database.js';
import { CmppMockServer } from '../protocols/cmpp/mock-server.js';
import { decodeSmsBody } from '../protocols/codec-helper.js';
import type { MoDeliverEvent, RawPacketEvent } from '../protocols/common.js';
import { SgipMockServer } from '../protocols/sgip/mock-server.js';
import { SmgpMockServer } from '../protocols/smgp/mock-server.js';
import { StubEngine } from './stub-engine.js';
import { WorkerStubProxy } from './worker-stub-proxy.js';

export type MockServerInstance =
  | CmppMockServer
  | SgipMockServer
  | SmgpMockServer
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

const BUILTIN_IDS: Record<ProtocolType, string> = {
  cmpp2: 'mock-cmpp2',
  cmpp3: 'mock-cmpp3',
  sgip12: 'mock-sgip12',
  smgp3: 'mock-smgp3',
};

const CARRIER_META: Array<{
  carrier: CarrierKey;
  label: string;
  protocols: ProtocolType[];
}> = [
  { carrier: 'cmcc', label: '中国移动 (CMPP)', protocols: ['cmpp2', 'cmpp3'] },
  { carrier: 'cucc', label: '中国联通 (SGIP)', protocols: ['sgip12'] },
  { carrier: 'ctcc', label: '中国电信 (SMGP)', protocols: ['smgp3'] },
];

function protocolToCarrier(proto: ProtocolType): CarrierKey {
  if (proto === 'sgip12') return 'cucc';
  if (proto === 'smgp3') return 'ctcc';
  return 'cmcc';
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
  };
  private telemetryTimer: NodeJS.Timeout | null = null;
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

    const baseDefaults = (proto: ProtocolType): MockGatewayConfig => {
      const defaults: Record<ProtocolType, Partial<MockGatewayConfig>> = {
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
      const id = BUILTIN_IDS[proto];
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

    for (const proto of ['cmpp2', 'cmpp3', 'sgip12', 'smgp3'] as ProtocolType[]) {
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
        initialConfig: cfg,
        accounts: this.stubEngine.getAccounts(),
        rules: this.stubEngine.getRulesWithHits(),
        onInboxItem: handler.onInboxItem,
        onPacket: handler.onPacket,
        onRuleHits: (instanceId, hits) => {
          this.stubEngine.setExternalRuleHits(instanceId, hits);
        },
      });
    }
    if (cfg.protocol === 'cmpp2' || cfg.protocol === 'cmpp3') {
      return new CmppMockServer(cfg.protocol, cfg, handler, this.stubEngine);
    }
    if (cfg.protocol === 'sgip12') {
      return new SgipMockServer(cfg, handler, this.stubEngine);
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
    const id = cfg.id ?? BUILTIN_IDS[cfg.protocol];
    const srv = this.createServerInstance({ ...cfg, id });
    this.servers.set(id, srv);
    return srv;
  }

  private resolveServer(idOrProtocol: string): MockServerInstance | undefined {
    const direct = this.servers.get(idOrProtocol);
    if (direct) return direct;
    if (idOrProtocol in BUILTIN_IDS) {
      return this.servers.get(BUILTIN_IDS[idOrProtocol as ProtocolType]);
    }
    for (const srv of this.servers.values()) {
      if (srv.getConfig().protocol === idOrProtocol) return srv;
    }
    return undefined;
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
  }

  async stopAll(): Promise<void> {
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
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
    return cfg;
  }

  async stopInstance(idOrProtocol: string): Promise<MockGatewayConfig> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    srv.updateConfig({ enabled: false });
    await srv.stop();
    const cfg = srv.getConfig();
    if (this.db && !this.hasPortOffset) this.db.upsertStubInstance(cfg);
    return cfg;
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

    const updated = srv.updateConfig(patch);
    if ((portChanged || hostChanged) && prev.running) {
      await srv.stop();
      if (updated.enabled) await srv.start();
    }
    const finalCfg = srv.getConfig();
    if (this.db && !this.hasPortOffset) {
      this.db.upsertStubInstance(finalCfg);
    }
    return finalCfg;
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
    maxWriteBufferBytes?: number;
  }): Promise<MockGatewayConfig> {
    for (const existing of this.servers.values()) {
      const ec = existing.getConfig();
      if (ec.port === input.port && ec.running) {
        throw new Error(`端口 ${input.port} 已被挡板「${ec.name}」占用`);
      }
    }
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
      submitErrorCode: input.submitErrorCode ?? (input.protocol === 'sgip12' ? 11 : input.protocol === 'smgp3' ? 1 : 8),
      reportDelayMs: input.reportDelayMs ?? 60,
      reportFailRate: input.reportFailRate ?? 0,
      reportErrorStat: input.reportErrorStat ?? 'UNDELIV',
      maxTps: input.maxTps ?? 0,
      sgipCallbackHost: input.sgipCallbackHost ?? (input.protocol === 'sgip12' ? 'auto' : undefined),
      sgipCallbackPort: input.sgipCallbackPort ?? (input.protocol === 'sgip12' ? 8802 : undefined),
      sgipCallbackPoolSize: input.sgipCallbackPoolSize,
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
    return finalCfg;
  }

  async deleteInstance(id: string): Promise<boolean> {
    const srv = this.servers.get(id);
    if (!srv) return false;
    if (srv.getConfig().isBuiltin) {
      throw new Error('内置协议挡板不可删除，可点击「停止网关」禁用');
    }
    await srv.stop();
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
      results.push(updated);
    }
    return results;
  }

  resetStats(idOrProtocol?: string): void {
    if (idOrProtocol) {
      const srv = this.resolveServer(idOrProtocol);
      const id = srv?.getConfig().id;
      srv?.resetStats();
      if (id) {
        this.prevInstanceCounters.set(id, { received: 0, reports: 0 });
        this.latestInstanceRates.set(id, { inboundTps: 0, reportTps: 0 });
      }
      return;
    }
    for (const srv of this.servers.values()) {
      srv.resetStats();
    }
    this.stubEngine.resetHits();
    this.prevInstanceCounters.clear();
    this.latestInstanceRates.clear();
    this.peakInboundTps = 0;
    this.carrierPeakInboundTps = { cmcc: 0, cucc: 0, ctcc: 0 };
    this.telemetryRing.fill(undefined);
    this.telemetryWriteIdx = 0;
    this.telemetryCount = 0;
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

  getStatuses(): MockGatewayConfig[] {
    return Array.from(this.servers.values()).map((s) => s.getConfig());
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
    };
    const perInstance: StubTelemetryPoint['perInstance'] = {};

    let totalInboundTps = 0;
    let totalOutboundReportTps = 0;
    let totalSessions = 0;
    let cmccInboundTps = 0;
    let cuccInboundTps = 0;
    let ctccInboundTps = 0;
    let cmccReportTps = 0;
    let cuccReportTps = 0;
    let ctccReportTps = 0;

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
      if (carrier === 'cmcc') {
        cmccInboundTps += inTps;
        cmccReportTps += rptTps;
      } else if (carrier === 'cucc') {
        cuccInboundTps += inTps;
        cuccReportTps += rptTps;
      } else {
        ctccInboundTps += inTps;
        ctccReportTps += rptTps;
      }
    }

    if (totalInboundTps > this.peakInboundTps) this.peakInboundTps = totalInboundTps;
    if (cmccInboundTps > this.carrierPeakInboundTps.cmcc) {
      this.carrierPeakInboundTps.cmcc = cmccInboundTps;
    }
    if (cuccInboundTps > this.carrierPeakInboundTps.cucc) {
      this.carrierPeakInboundTps.cucc = cuccInboundTps;
    }
    if (ctccInboundTps > this.carrierPeakInboundTps.ctcc) {
      this.carrierPeakInboundTps.ctcc = ctccInboundTps;
    }

    const pt: StubTelemetryPoint = {
      timestamp,
      timeLabel,
      totalInboundTps,
      totalOutboundReportTps,
      totalSessions,
      cmccInboundTps,
      cuccInboundTps,
      ctccInboundTps,
      cmccReportTps,
      cuccReportTps,
      ctccReportTps,
      perProtocol,
      perInstance,
    };

    this.telemetryRing[this.telemetryWriteIdx] = pt;
    this.telemetryWriteIdx = (this.telemetryWriteIdx + 1) % this.maxTelemetryPoints;
    if (this.telemetryCount < this.maxTelemetryPoints) {
      this.telemetryCount++;
    }

    if (broadcast && this.onStubTelemetry) {
      this.onStubTelemetry(this.buildTelemetrySnapshot(1));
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
    };

    let runningInstances = 0;
    let totalSessions = 0;
    let totalInboundTps = 0;
    let totalOutboundReportTps = 0;
    let totalReceived = 0;
    let totalFailed = 0;
    let totalReportsSent = 0;
    let totalThrottled = 0;
    let totalDropped = 0;

    for (const inst of instances) {
      if (inst.running) runningInstances++;
      totalSessions += inst.activeSessions;
      totalInboundTps += inst.inboundSubmitTps ?? 0;
      totalOutboundReportTps += inst.outboundReportTps ?? 0;
      totalReceived += inst.totalReceived;
      totalFailed += inst.totalFailed;
      totalReportsSent += inst.totalReportsSent;
      totalThrottled += inst.totalThrottled ?? 0;
      totalDropped += inst.totalDropped ?? 0;
      for (const [code, cnt] of Object.entries(inst.errorCodeCounts ?? {})) {
        errorCodeCounts[code] = (errorCodeCounts[code] ?? 0) + cnt;
      }
      carrierBuckets[protocolToCarrier(inst.protocol)].push(inst);
    }

    if (totalInboundTps > this.peakInboundTps) this.peakInboundTps = totalInboundTps;
    const totalAccepted = Math.max(0, totalReceived - totalFailed);
    const acceptRatePct =
      totalReceived > 0 ? Number(((totalAccepted / totalReceived) * 100).toFixed(2)) : 100;

    const carriers: StubCarrierSummary[] = CARRIER_META.map((meta) => {
      const list = carrierBuckets[meta.carrier];
      const errMap: Record<string, number> = {};
      let running = 0;
      let sessions = 0;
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
      const accepted = Math.max(0, rx - fail);
      return {
        carrier: meta.carrier,
        label: meta.label,
        protocols: meta.protocols,
        runningInstances: running,
        totalInstances: list.length,
        activeSessions: sessions,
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
        errorCodeCounts: errMap,
      };
    });

    const rules = this.stubEngine.getRulesWithHits();
    const totalRuleHits = rules.reduce((sum, r) => sum + (r.hitCount ?? 0), 0);

    return {
      timestamp: new Date().toISOString(),
      totalSessions,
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
      rulesCount: rules.filter((r) => r.enabled).length,
      totalRuleHits,
      accountsCount: this.stubEngine.getAccounts().filter((a) => a.enabled).length,
      errorCodeCounts,
      carriers,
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

  clearInbox(): void {
    this.inbox.length = 0;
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
      callbackHost?: string;
      callbackPort?: number;
    }
  ): Promise<number> {
    const srv = this.resolveServer(idOrProtocol);
    if (!srv) throw new Error(`Unknown stub instance: ${idOrProtocol}`);
    return await srv.pushMo(params);
  }

  recordMoMessage(event: MoDeliverEvent): void {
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
    this.moInbox.unshift(item);
    if (this.moInbox.length > this.maxInbox) {
      this.moInbox.length = this.maxInbox;
    }
    this.onMoMessage?.(item);
  }

  getMoInbox(protocol?: ProtocolType): MoMessageItem[] {
    if (!protocol) return [...this.moInbox];
    return this.moInbox.filter((i) => i.protocol === protocol);
  }

  clearMoInbox(): void {
    this.moInbox.length = 0;
    this.moReassembler.clear();
  }
}
