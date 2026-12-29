import type { ChannelConfig, ChannelPoolState, ChannelPoolStatus } from '@sms-lab/shared';
import type { SmsLabDatabase } from '../db/database.js';
import type { MockManager } from '../mock/mock-manager.js';
import type { ISmsClient } from '../protocols/common.js';
import { observeReceipts } from './receipt-events.js';
import { createSmsClient } from '../protocols/inspector.js';
import type { PacketCaptureBuffer } from './packet-capture.js';

const CONNECT_BATCH_SIZE = 20;
const HEALTH_POLL_INTERVAL_MS = 2000;
const RETRY_BASE_DELAY_MS = 3000;
const RETRY_MAX_DELAY_MS = 30000;

interface ManagedPool {
  config: ChannelConfig;
  signature: string;
  clients: ISmsClient[];
  state: ChannelPoolState;
  suspended: boolean;
  epoch: number;
  lastError?: string;
  updatedAt: string;
  nextRetryAtMs: number;
  retryAttempt: number;
  retrying: boolean;
}

export interface ChannelPoolManagerDeps {
  db: SmsLabDatabase;
  mockManager: MockManager;
  packetCapture: PacketCaptureBuffer;
  onStatusChange?: (statuses: ChannelPoolStatus[]) => void;
}

function buildConfigSignature(ch: ChannelConfig): string {
  return JSON.stringify([
    ch.protocol,
    ch.host,
    ch.port,
    ch.account,
    ch.password,
    ch.spId,
    ch.serviceId,
    ch.nodeId,
    ch.sgipCallbackHost,
    ch.sgipCallbackPort,
    ch.windowSize,
    ch.protocol === 'http_v3'
      ? Math.max(1, Math.min(2000, Number(ch.connections ?? 2) || 2))
      : Math.max(1, Math.min(200, Number(ch.connections ?? 2) || 2)),
    ch.heartbeatIntervalMs,
    Boolean(ch.reconnectEnabled),
    Boolean(ch.autoPrefix86),
    ch.extCode ?? '',
    Boolean(ch.httpTechownMoHex),
    ch.httpSendPath ?? '',
    ch.httpCallbackUrl ?? '',
    ch.httpMoCallbackUrl ?? '',
    ch.httpCallbackHost ?? '',
    ch.httpCallbackPort ?? 0,
    ch.httpV3SendMode ?? '',
    ch.httpV3TemplateCode ?? '',
    ch.httpV3SignName ?? '',
    ch.httpV3TemplateParamKey ?? '',
    ch.httpV3SignFormat ?? '',
    ch.httpBasePath ?? '',
    Boolean(ch.httpAllowInsecureTls),
    Boolean(ch.httpV3StrictHeaders),
    Boolean(ch.httpV3NoSplitLongSms),
    ch.httpV3TimestampFormat ?? '',
    ch.httpV3BizProperties ?? '',
  ]);
}

function resolveTargetConns(ch: ChannelConfig): number {
  if (ch.protocol === 'http_v3') return 1;
  return Math.max(1, Math.min(200, Number(ch.connections ?? 2) || 2));
}

/**
 * Maintains persistent idle TCP connections (+ protocol heartbeats + MO receive)
 * for channels configured with `keepConnected: true`.
 * Coordinates cleanly with LoadRunner via suspend/resume so active load tests
 * never collide with remote gateway maxConnections limits.
 */
export class ChannelPoolManager {
  private readonly deps: ChannelPoolManagerDeps;
  private readonly borrowedFrom = new WeakMap<ISmsClient, ManagedPool>();
  private readonly pools = new Map<string, ManagedPool>();
  private healthTimer: NodeJS.Timeout | null = null;
  private emitTimer: NodeJS.Timeout | null = null;
  private lastEmittedJson = '';
  private shuttingDown = false;

  constructor(deps: ChannelPoolManagerDeps) {
    this.deps = deps;
  }

  private ensureHealthTimer(): void {
    if (this.healthTimer || this.shuttingDown) return;
    if (this.pools.size === 0) return;
    this.healthTimer = setInterval(() => {
      void this.runHealthCheck();
    }, HEALTH_POLL_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  private stopHealthTimerIfIdle(): void {
    if (this.pools.size === 0 && this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  private scheduleEmit(immediate = false): void {
    if (this.shuttingDown) return;
    if (immediate) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.emitNow();
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emitNow();
    }, 150);
    this.emitTimer.unref?.();
  }

  private emitNow(): void {
    const statuses = this.getStatuses();
    // Compare state/counts without updatedAt noise
    const fingerprint = JSON.stringify(
      statuses.map((s) => [
        s.channelId,
        s.keepConnected,
        s.state,
        s.targetConnections,
        s.connectedConnections,
        s.httpActiveSockets ?? 0,
        s.httpFreeSockets ?? 0,
        s.httpMaxSockets ?? 0,
        s.lastError ?? '',
      ])
    );
    if (fingerprint === this.lastEmittedJson) return;
    this.lastEmittedJson = fingerprint;
    this.deps.onStatusChange?.(statuses);
  }

  private computeStatus(channel: ChannelConfig, pool?: ManagedPool): ChannelPoolStatus {
    const target = resolveTargetConns(channel);
    if (!pool) {
      return {
        channelId: channel.id,
        keepConnected: Boolean(channel.keepConnected),
        state: 'disconnected',
        targetConnections: target,
        connectedConnections: 0,
        updatedAt: new Date().toISOString(),
      };
    }
    if (pool.suspended) {
      return {
        channelId: channel.id,
        keepConnected: true,
        state: 'suspended_for_load',
        targetConnections: target,
        connectedConnections: 0,
        updatedAt: pool.updatedAt,
      };
    }
    const connected = pool.clients.reduce((acc, c) => acc + (c.isConnected() ? 1 : 0), 0);
    let state: ChannelPoolState = pool.state;
    if (state !== 'connecting') {
      if (connected >= target) {
        state = 'connected';
      } else if (connected > 0) {
        state = 'degraded';
      } else if (pool.lastError) {
        state = 'error';
      } else {
        state = 'connecting';
      }
    }
    let httpSockStats:
      | { activeSockets: number; freeSockets: number; maxSockets: number }
      | undefined;
    if (channel.protocol === 'http_v3') {
      const st = pool.clients[0]?.getSocketStats?.();
      if (st) {
        httpSockStats = {
          activeSockets: st.activeSockets,
          freeSockets: st.freeSockets,
          maxSockets: st.maxSockets,
        };
      }
    }
    return {
      channelId: channel.id,
      keepConnected: true,
      state,
      targetConnections: target,
      connectedConnections: connected,
      ...(httpSockStats
        ? {
            httpActiveSockets: httpSockStats.activeSockets,
            httpFreeSockets: httpSockStats.freeSockets,
            httpMaxSockets: httpSockStats.maxSockets,
          }
        : {}),
      lastError: state === 'connected' ? undefined : pool.lastError,
      updatedAt: pool.updatedAt,
    };
  }

  getStatuses(): ChannelPoolStatus[] {
    const channels = this.deps.db.listChannels();
    return channels.map((ch) => this.computeStatus(ch, this.pools.get(ch.id)));
  }

  getChannelStatus(channelId: string): ChannelPoolStatus {
    const ch = this.deps.db.getChannel(channelId);
    if (!ch) {
      return {
        channelId,
        keepConnected: false,
        state: 'disconnected',
        targetConnections: 0,
        connectedConnections: 0,
        updatedAt: new Date().toISOString(),
      };
    }
    return this.computeStatus(ch, this.pools.get(channelId));
  }

  /**
   * Non-blocking startup auto-connect for all enabled channels with keepConnected=true.
   */
  startAutoConnect(): void {
    if (this.shuttingDown) return;
    const channels = this.deps.db.listChannels();
    for (const ch of channels) {
      if (ch.enabled !== false && ch.keepConnected) {
        void this.connectChannel(ch).catch(() => {});
      }
    }
  }

  private createWiredClient(ch: ChannelConfig, pool: ManagedPool): ISmsClient {
    const client = createSmsClient(ch);
    observeReceipts(client, event => this.deps.db.receipts.write([event]));
    client.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
    client.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);
    client.onClose = (err) => {
      if (err?.message) {
        pool.lastError = err.message;
      }
      pool.updatedAt = new Date().toISOString();
      this.scheduleEmit();
    };
    return client;
  }

  private async connectClientsInBatches(
    pool: ManagedPool,
    clientsToConnect: ISmsClient[],
    expectedEpoch: number
  ): Promise<void> {
    let firstError: string | undefined;
    for (let offset = 0; offset < clientsToConnect.length; offset += CONNECT_BATCH_SIZE) {
      if (this.shuttingDown || pool.epoch !== expectedEpoch || pool.suspended) {
        return;
      }
      const batch = clientsToConnect.slice(offset, offset + CONNECT_BATCH_SIZE);
      const results = await Promise.allSettled(batch.map((c) => c.connect()));
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        const client = batch[i];
        if (res.status === 'fulfilled') {
          if (this.shuttingDown || pool.epoch !== expectedEpoch || pool.suspended) {
            void client.disconnect().catch(() => {});
          } else {
            pool.clients.push(client);
          }
        } else {
          const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          if (!firstError) firstError = msg;
          void client.disconnect().catch(() => {});
        }
      }
      pool.updatedAt = new Date().toISOString();
      this.scheduleEmit();
    }

    if (this.shuttingDown || pool.epoch !== expectedEpoch || pool.suspended) {
      return;
    }

    const target = resolveTargetConns(pool.config);
    const connected = pool.clients.reduce((acc, c) => acc + (c.isConnected() ? 1 : 0), 0);
    if (connected >= target) {
      pool.state = 'connected';
      pool.lastError = undefined;
      pool.retryAttempt = 0;
      pool.nextRetryAtMs = 0;
    } else if (connected > 0) {
      pool.state = 'degraded';
      pool.lastError = firstError ?? `仅建立 ${connected}/${target} 条连接`;
      pool.retryAttempt++;
      pool.nextRetryAtMs =
        Date.now() + Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * pool.retryAttempt);
    } else {
      pool.state = 'error';
      pool.lastError = firstError ?? '无法连接到远端网关';
      pool.retryAttempt++;
      pool.nextRetryAtMs =
        Date.now() + Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * pool.retryAttempt);
    }
    pool.updatedAt = new Date().toISOString();
    this.scheduleEmit(true);
  }

  /**
   * Establishes (or rebuilds) persistent TCP connections for a channel.
   */
  async connectChannel(channel: ChannelConfig): Promise<ChannelPoolStatus> {
    if (this.shuttingDown) {
      return this.getChannelStatus(channel.id);
    }
    if (channel.enabled === false) {
      await this.disconnectChannel(channel.id);
      throw new Error(`通道「${channel.name}」已停用，请先启用后再建立常驻连接`);
    }

    const existing = this.pools.get(channel.id);
    const nextSig = buildConfigSignature(channel);
    if (
      existing &&
      !existing.suspended &&
      existing.signature === nextSig &&
      (existing.state === 'connected' || existing.state === 'connecting')
    ) {
      existing.config = { ...channel, keepConnected: true };
      const connected = existing.clients.reduce((acc, c) => acc + (c.isConnected() ? 1 : 0), 0);
      if (connected >= resolveTargetConns(channel) || existing.state === 'connecting') {
        return this.computeStatus(channel, existing);
      }
    }

    // Tear down any existing pool for this channel before rebuilding
    const nextEpoch = (existing?.epoch ?? 0) + 1;
    if (existing) {
      existing.epoch = nextEpoch;
      const oldClients = existing.clients.splice(0, existing.clients.length);
      if (oldClients.length > 0) {
        await Promise.allSettled(oldClients.map((c) => c.disconnect()));
      }
    }

    const pool: ManagedPool = {
      config: { ...channel, keepConnected: true },
      signature: nextSig,
      clients: [],
      state: 'connecting',
      suspended: false,
      epoch: nextEpoch,
      updatedAt: new Date().toISOString(),
      nextRetryAtMs: 0,
      retryAttempt: 0,
      retrying: false,
    };
    this.pools.set(channel.id, pool);
    this.ensureHealthTimer();
    this.scheduleEmit(true);

    const target = resolveTargetConns(channel);
    const batchClients: ISmsClient[] = [];
    for (let i = 0; i < target; i++) {
      batchClients.push(this.createWiredClient(pool.config, pool));
    }

    await this.connectClientsInBatches(pool, batchClients, nextEpoch);
    return this.getChannelStatus(channel.id);
  }

  /**
   * Disconnects and removes a channel's persistent idle connection pool.
   */
  async disconnectChannel(channelId: string): Promise<{
    disconnectedCount: number;
    poolStatus: ChannelPoolStatus;
  }> {
    const existing = this.pools.get(channelId);
    if (!existing) {
      return { disconnectedCount: 0, poolStatus: this.getChannelStatus(channelId) };
    }
    existing.epoch++;
    this.pools.delete(channelId);
    const oldClients = existing.clients.splice(0, existing.clients.length);
    if (oldClients.length > 0) {
      await Promise.allSettled(oldClients.map((c) => c.disconnect()));
    }
    this.stopHealthTimerIfIdle();
    this.scheduleEmit(true);
    return {
      disconnectedCount: oldClients.length,
      poolStatus: this.getChannelStatus(channelId),
    };
  }

  /**
   * Reconciles a channel's persistent pool after create/update/enable/disable.
   */
  async syncChannel(channel: ChannelConfig): Promise<ChannelPoolStatus> {
    if (channel.enabled === false || !channel.keepConnected) {
      const res = await this.disconnectChannel(channel.id);
      return res.poolStatus;
    }
    const existing = this.pools.get(channel.id);
    if (existing?.suspended) {
      // Keep the identity of the live sockets until the loan is returned.
      // returnClients/resumeChannels re-read the desired configuration from storage.
      return this.computeStatus(channel, existing);
    }
    return this.connectChannel(channel);
  }

  /**
   * Zero-disconnect borrow: hands live authenticated persistent clients directly to a
   * single-thread LoadRunner when windowSize is compatible so remote stub sees zero drop.
   */
  borrowClients(
    channelId: string,
    maxCount: number,
    expectedWindowSize: number
  ): ISmsClient[] {
    const pool = this.pools.get(channelId);
    if (!pool || pool.suspended || pool.config.protocol === 'http_v3') return [];
    const poolWin = pool.config.windowSize || 32;
    if (expectedWindowSize > 0 && expectedWindowSize !== poolWin) {
      return [];
    }
    const borrowed: ISmsClient[] = [];
    const remaining: ISmsClient[] = [];
    for (const c of pool.clients) {
      if (borrowed.length < maxCount && c.isConnected()) {
        this.borrowedFrom.set(c, pool);
        borrowed.push(c);
      } else {
        remaining.push(c);
      }
    }
    if (borrowed.length === 0) return [];
    pool.clients = remaining;
    pool.suspended = true;
    pool.state = 'suspended_for_load';
    pool.updatedAt = new Date().toISOString();
    this.scheduleEmit(true);
    return borrowed;
  }

  /**
   * Returns borrowed live clients back into the persistent pool after a load test completes,
   * restoring default heartbeat/MO/packet handlers with zero TCP reconnection.
   */
  async returnClients(channelId: string, clients: ISmsClient[]): Promise<void> {
    if (this.shuttingDown) {
      await Promise.allSettled(clients.map((c) => c.disconnect()));
      return;
    }
    const fresh = this.deps.db.getChannel(channelId);
    const pool = this.pools.get(channelId);
    if (!fresh || fresh.enabled === false || !fresh.keepConnected || !pool) {
      if (pool) this.pools.delete(channelId);
      await Promise.allSettled(clients.map((c) => c.disconnect()));
      this.stopHealthTimerIfIdle();
      this.scheduleEmit(true);
      return;
    }

    // A reconnect during the run may have installed an entirely different pool.
    if (!pool.suspended || clients.some((c) => this.borrowedFrom.get(c) !== pool)) {
      await Promise.allSettled(clients.map((c) => c.disconnect()));
      return;
    }
    for (const client of clients) this.borrowedFrom.delete(client);
    if (pool.signature !== buildConfigSignature(fresh)) {
      // Retire both borrowed and idle sockets from the old endpoint.
      await Promise.allSettled(clients.map((c) => c.disconnect()));
      if (this.pools.get(channelId) === pool) await this.resumeChannels([channelId]);
      return;
    }

    const target = resolveTargetConns(fresh);
    const kept: ISmsClient[] = [];
    const excess: ISmsClient[] = [];
    for (const c of clients) {
      if (c.isConnected() && pool.clients.length + kept.length < target) {
        c.onReport = undefined;
        observeReceipts(c, event => this.deps.db.receipts.write([event]));
        c.onPacket = (pkt) => this.deps.packetCapture.record(pkt);
        c.onDeliver = (mo) => this.deps.mockManager.recordMoMessage(mo);
        c.onClose = (err) => {
          if (err?.message) pool.lastError = err.message;
          pool.updatedAt = new Date().toISOString();
          this.scheduleEmit();
        };
        kept.push(c);
      } else {
        excess.push(c);
      }
    }
    if (excess.length > 0) {
      await Promise.allSettled(excess.map((c) => c.disconnect()));
    }
    pool.clients.push(...kept);
    pool.config = { ...fresh, keepConnected: true };
    pool.signature = buildConfigSignature(fresh);
    pool.suspended = false;
    const connected = pool.clients.reduce((acc, c) => acc + (c.isConnected() ? 1 : 0), 0);
    pool.state = connected >= target ? 'connected' : connected > 0 ? 'degraded' : 'connecting';
    pool.updatedAt = new Date().toISOString();
    this.ensureHealthTimer();
    this.scheduleEmit(true);

    // Top up any missing slots asynchronously if some sockets closed during load test
    if (pool.clients.length < target) {
      const missing = target - pool.clients.length;
      const expectedEpoch = pool.epoch;
      const extra: ISmsClient[] = [];
      for (let i = 0; i < missing; i++) {
        extra.push(this.createWiredClient(pool.config, pool));
      }
      void this.connectClientsInBatches(pool, extra, expectedEpoch);
    }
  }

  /**
   * Temporarily releases idle persistent connections for channels entering a load test
   * so the load runner owns 100% of gateway connection slots cleanly.
   */
  async suspendChannels(channelIds: string[]): Promise<void> {
    const toDisconnect: ISmsClient[] = [];
    for (const id of channelIds) {
      const pool = this.pools.get(id);
      if (!pool || pool.suspended) continue;
      pool.epoch++;
      pool.suspended = true;
      pool.state = 'suspended_for_load';
      pool.updatedAt = new Date().toISOString();
      toDisconnect.push(...pool.clients.splice(0, pool.clients.length));
    }
    if (toDisconnect.length > 0) {
      await Promise.allSettled(toDisconnect.map((c) => c.disconnect()));
    }
    this.scheduleEmit(true);
  }

  /**
   * Restores suspended persistent connections after a load test finishes,
   * re-reading fresh DB state so disabled / turned-off channels stay disconnected.
   */
  async resumeChannels(channelIds: string[]): Promise<void> {
    if (this.shuttingDown) return;
    const toResume: ChannelConfig[] = [];
    for (const id of channelIds) {
      const pool = this.pools.get(id);
      if (!pool || !pool.suspended) continue;
      const fresh = this.deps.db.getChannel(id);
      if (!fresh || fresh.enabled === false || !fresh.keepConnected) {
        this.pools.delete(id);
        continue;
      }
      pool.suspended = false;
      toResume.push(fresh);
    }
    this.stopHealthTimerIfIdle();
    if (toResume.length > 0) {
      await Promise.allSettled(toResume.map((ch) => this.connectChannel(ch)));
    } else {
      this.scheduleEmit(true);
    }
  }

  private async runHealthCheck(): Promise<void> {
    if (this.shuttingDown) return;
    const now = Date.now();
    for (const pool of this.pools.values()) {
      if (pool.suspended || pool.state === 'connecting' || pool.retrying) continue;
      const target = resolveTargetConns(pool.config);
      const connected = pool.clients.reduce((acc, c) => acc + (c.isConnected() ? 1 : 0), 0);
      if (connected >= target) {
        if (pool.state !== 'connected') {
          pool.state = 'connected';
          pool.lastError = undefined;
          pool.retryAttempt = 0;
          pool.updatedAt = new Date().toISOString();
        }
        continue;
      }

      // If reconnectEnabled and we are short of total client slots (failed initial connect), retry missing slots
      const missingSlots = target - pool.clients.length;
      if (
        pool.config.reconnectEnabled &&
        missingSlots > 0 &&
        now >= pool.nextRetryAtMs
      ) {
        pool.retrying = true;
        const expectedEpoch = pool.epoch;
        const freshClients: ISmsClient[] = [];
        for (let i = 0; i < missingSlots; i++) {
          freshClients.push(this.createWiredClient(pool.config, pool));
        }
        void this.connectClientsInBatches(pool, freshClients, expectedEpoch).finally(() => {
          pool.retrying = false;
        });
      }
    }
    this.emitNow();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    const allClients: ISmsClient[] = [];
    for (const pool of this.pools.values()) {
      pool.epoch++;
      allClients.push(...pool.clients.splice(0, pool.clients.length));
    }
    this.pools.clear();
    if (allClients.length > 0) {
      await Promise.allSettled(allClients.map((c) => c.disconnect()));
    }
  }
}
