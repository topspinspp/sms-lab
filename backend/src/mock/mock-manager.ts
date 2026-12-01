import {
  LongSmsReassembler,
  parseUdh,
  type EncodingMode,
  type MoMessageItem,
  type MockGatewayConfig,
  type MockInboxItem,
  type ProtocolType,
  type UdhMode,
} from '@sms-lab/shared';
import { CmppMockServer } from '../protocols/cmpp/mock-server.js';
import { decodeSmsBody } from '../protocols/codec-helper.js';
import type { MoDeliverEvent, RawPacketEvent } from '../protocols/common.js';
import { SgipMockServer } from '../protocols/sgip/mock-server.js';
import { SmgpMockServer } from '../protocols/smgp/mock-server.js';

export type MockServerInstance = CmppMockServer | SgipMockServer | SmgpMockServer;

export interface MockManagerOptions {
  basePortOffset?: number;
  sgipCallbackPort?: number;
  onPacket?: (event: RawPacketEvent) => void;
  onInboxUpdate?: (item: MockInboxItem) => void;
  onMoMessage?: (item: MoMessageItem) => void;
}

export class MockManager {
  private readonly servers = new Map<ProtocolType, MockServerInstance>();
  private readonly inbox: MockInboxItem[] = [];
  private readonly moInbox: MoMessageItem[] = [];
  private readonly moReassembler = new LongSmsReassembler();
  private readonly maxInbox = 200;
  private readonly onPacket?: (event: RawPacketEvent) => void;
  private readonly onInboxUpdate?: (item: MockInboxItem) => void;
  private readonly onMoMessage?: (item: MoMessageItem) => void;

  constructor(options: MockManagerOptions = {}) {
    this.onPacket = options.onPacket;
    this.onInboxUpdate = options.onInboxUpdate;
    this.onMoMessage = options.onMoMessage;

    const off = options.basePortOffset ?? 0;
    const cbPort = options.sgipCallbackPort ?? 8802 + off;

    const makeHandler = (protocol: ProtocolType, name: string) => ({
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
    });

    const cmpp2Cfg: MockGatewayConfig = {
      protocol: 'cmpp2',
      name: '中国移动 CMPP 2.0 Mock ISMG',
      host: '127.0.0.1',
      port: 7890 + off,
      enabled: true,
      running: false,
      submitDelayMs: 5,
      submitFailRate: 0,
      submitErrorCode: 8,
      reportDelayMs: 60,
      reportFailRate: 0,
      reportErrorStat: 'UNDELIV',
      maxTps: 0,
      activeSessions: 0,
      totalReceived: 0,
      totalFailed: 0,
      totalReportsSent: 0,
    };

    const cmpp3Cfg: MockGatewayConfig = {
      ...cmpp2Cfg,
      protocol: 'cmpp3',
      name: '中国移动 CMPP 3.0 Mock ISMG',
      port: 7891 + off,
    };

    const sgip12Cfg: MockGatewayConfig = {
      ...cmpp2Cfg,
      protocol: 'sgip12',
      name: '中国联通 SGIP 1.2 Mock SMG',
      port: 8801 + off,
      submitErrorCode: 11,
      sgipCallbackHost: '127.0.0.1',
      sgipCallbackPort: cbPort,
    };

    const smgp3Cfg: MockGatewayConfig = {
      ...cmpp2Cfg,
      protocol: 'smgp3',
      name: '中国电信 SMGP 3.0 Mock SMGW',
      port: 8890 + off,
      submitErrorCode: 1,
    };

    this.servers.set(
      'cmpp2',
      new CmppMockServer('cmpp2', cmpp2Cfg, makeHandler('cmpp2', cmpp2Cfg.name))
    );
    this.servers.set(
      'cmpp3',
      new CmppMockServer('cmpp3', cmpp3Cfg, makeHandler('cmpp3', cmpp3Cfg.name))
    );
    this.servers.set(
      'sgip12',
      new SgipMockServer(sgip12Cfg, makeHandler('sgip12', sgip12Cfg.name))
    );
    this.servers.set(
      'smgp3',
      new SmgpMockServer(smgp3Cfg, makeHandler('smgp3', smgp3Cfg.name))
    );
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
  }

  async stopAll(): Promise<void> {
    for (const srv of this.servers.values()) {
      await srv.stop();
    }
  }

  async startProtocol(protocol: ProtocolType): Promise<MockGatewayConfig> {
    const srv = this.servers.get(protocol);
    if (!srv) throw new Error(`Unknown protocol: ${protocol}`);
    srv.updateConfig({ enabled: true });
    await srv.start();
    return srv.getConfig();
  }

  async stopProtocol(protocol: ProtocolType): Promise<MockGatewayConfig> {
    const srv = this.servers.get(protocol);
    if (!srv) throw new Error(`Unknown protocol: ${protocol}`);
    srv.updateConfig({ enabled: false });
    await srv.stop();
    return srv.getConfig();
  }

  async updateConfig(
    protocol: ProtocolType,
    patch: Partial<MockGatewayConfig>
  ): Promise<MockGatewayConfig> {
    const srv = this.servers.get(protocol);
    if (!srv) throw new Error(`Unknown protocol: ${protocol}`);
    const prev = srv.getConfig();
    const portChanged = patch.port !== undefined && patch.port !== prev.port;
    const hostChanged = patch.host !== undefined && patch.host !== prev.host;

    const updated = srv.updateConfig(patch);
    if ((portChanged || hostChanged) && prev.running) {
      await srv.stop();
      if (updated.enabled) await srv.start();
    }
    return srv.getConfig();
  }

  getStatuses(): MockGatewayConfig[] {
    return Array.from(this.servers.values()).map((s) => s.getConfig());
  }

  getInbox(protocol?: ProtocolType): MockInboxItem[] {
    if (!protocol) return [...this.inbox];
    return this.inbox.filter((i) => i.protocol === protocol);
  }

  clearInbox(): void {
    this.inbox.length = 0;
  }

  hasActiveSession(protocol: ProtocolType): boolean {
    const srv = this.servers.get(protocol);
    return srv ? srv.hasActiveSession() : false;
  }

  async pushMockMo(
    protocol: ProtocolType,
    params: {
      srcPhone: string;
      destId: string;
      content: string;
      encodingMode?: EncodingMode;
      udhMode?: UdhMode;
    }
  ): Promise<number> {
    const srv = this.servers.get(protocol);
    if (!srv) throw new Error(`Unknown protocol: ${protocol}`);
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
