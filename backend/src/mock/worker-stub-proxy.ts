import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  EncodingMode,
  MockGatewayConfig,
  MockInboxItem,
  StubAccount,
  StubRule,
  UdhMode,
} from '@sms-lab/shared';

import type { StubAuthFailedEvent } from './stub-engine.js';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface WorkerOutboundMsg {
  type: 'ready' | 'stats' | 'rpcResult' | 'inbox' | 'packet' | 'authFailed';
  reqId?: number;
  epoch?: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  config?: MockGatewayConfig;
  ruleHits?: Record<string, number>;
  item?: MockInboxItem;
  direction?: 'inbound' | 'outbound';
  frame?: Uint8Array;
  authFailed?: StubAuthFailedEvent;
}

export interface WorkerStubProxyOptions {
  dbPath?: string;
  initialConfig: MockGatewayConfig;
  accounts: StubAccount[];
  rules: StubRule[];
  onInboxItem: (item: MockInboxItem) => void;
  onPacket?: (direction: 'inbound' | 'outbound', frame: Buffer) => void;
  onRuleHits?: (instanceId: string, hits: Record<string, number>) => void;
  onAuthFailed?: (evt: StubAuthFailedEvent) => void;
}

/**
 * Main-thread proxy wrapping a dedicated Worker thread that runs a single protocol
 * stub server (CMPP/SGIP/SMGP) on its own event loop and libuv TCP poller.
 */
export class WorkerStubProxy {
  private readonly worker: Worker;
  private latestConfig: MockGatewayConfig;
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private disposed = false;
  private exited = false;
  private lastAcceptedEpoch = 0;
  private pendingMutations = 0;

  constructor(options: WorkerStubProxyOptions) {
    this.latestConfig = {
      ...options.initialConfig,
      workerIsolated: true,
    };

    const thisFile = fileURLToPath(import.meta.url);
    const isTs = thisFile.endsWith('.ts');
    const workerUrl = new URL(isTs ? './stub-worker.ts' : './stub-worker.js', import.meta.url);

    if (isTs) {
      const bootstrap = `
        const { workerData } = require('node:worker_threads');
        import('tsx/esm/api').then((m) => {
          m.register();
          return import(workerData.__workerEntry);
        }).catch((err) => {
          console.error('[stub-worker bootstrap]', err);
          process.exit(1);
        });
      `;
      this.worker = new Worker(bootstrap, {
        eval: true,
        execArgv: [],
        workerData: {
          __workerEntry: workerUrl.href,
          dbPath:options.dbPath,
          config: this.latestConfig,
          accounts: options.accounts,
          rules: options.rules,
        },
      });
    } else {
      this.worker = new Worker(workerUrl, {
        workerData: {
          dbPath:options.dbPath,
          config: this.latestConfig,
          accounts: options.accounts,
          rules: options.rules,
        },
      });
    }

    this.worker.on('message', (msg: WorkerOutboundMsg) => {
      const msgEpoch = msg.epoch ?? 0;
      const isStaleStats =
        msg.type === 'stats' &&
        (this.pendingMutations > 0 || msgEpoch < this.lastAcceptedEpoch);

      if (!isStaleStats) {
        if (msgEpoch > this.lastAcceptedEpoch) {
          this.lastAcceptedEpoch = msgEpoch;
        }
        if (msg.config) {
          this.latestConfig = { ...msg.config, workerIsolated: true };
        }
        if (msg.ruleHits && options.onRuleHits) {
          options.onRuleHits(this.latestConfig.id ?? this.latestConfig.protocol, msg.ruleHits);
        }
      }
      if (msg.type === 'inbox' && msg.item) {
        options.onInboxItem(msg.item);
        return;
      }
      if (msg.type === 'packet' && msg.direction && msg.frame && options.onPacket) {
        options.onPacket(msg.direction, Buffer.from(msg.frame));
        return;
      }
      if (msg.type === 'authFailed' && msg.authFailed && options.onAuthFailed) {
        options.onAuthFailed(msg.authFailed);
        return;
      }
      if (msg.type === 'rpcResult' && msg.reqId !== undefined) {
        const p = this.pending.get(msg.reqId);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.reqId);
        if (msg.ok) {
          p.resolve(msg.result);
        } else {
          p.reject(new Error(msg.error || 'Worker RPC failed'));
        }
      }
    });

    this.worker.on('error', (err) => {
      this.latestConfig = {
        ...this.latestConfig,
        running: false,
        lastError: err.message,
      };
      this.rejectAll(err);
    });

    this.worker.on('exit', (code) => {
      this.exited = true;
      if (!this.disposed) {
        const err = new Error(`Stub worker exited unexpectedly with code ${code}`);
        this.latestConfig = {
          ...this.latestConfig,
          running: false,
          lastError: err.message,
        };
        this.rejectAll(err);
      }
    });
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private callRpc<T>(
    action:
      | 'start'
      | 'stop'
      | 'updateConfig'
      | 'resetStats'
      | 'pushMo'
      | 'kickSession'
      | 'kickAccount'
      | 'setSessionBlackhole',
    payload?: unknown,
    isMutation = false
  ): Promise<T> {
    if (this.disposed || this.exited) {
      return Promise.reject(new Error('Stub worker proxy is not active'));
    }
    const reqId = this.nextReqId++;
    if (isMutation) this.pendingMutations++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(reqId)) {
          reject(new Error(`Stub worker RPC timeout (${action})`));
        }
      }, 15_000);
      timer.unref();
      this.pending.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.worker.postMessage({ type: 'rpc', reqId, action, payload });
    }).finally(() => {
      if (isMutation) {
        this.pendingMutations = Math.max(0, this.pendingMutations - 1);
      }
    });
  }

  workerLoad(){return this.worker.performance.eventLoopUtilization().utilization;}
  getConfig(): MockGatewayConfig {
    return { ...this.latestConfig };
  }

  async start(): Promise<void> {
    const cfg = await this.callRpc<MockGatewayConfig>('start', undefined, true);
    this.latestConfig = { ...cfg, workerIsolated: true };
  }

  async stop(): Promise<void> {
    const cfg = await this.callRpc<MockGatewayConfig>('stop', undefined, true);
    this.latestConfig = { ...cfg, workerIsolated: true };
  }

  updateConfig(patch: Partial<MockGatewayConfig>): MockGatewayConfig {
    // Apply optimistic local update synchronously, fenced by pendingMutations until worker acks
    this.latestConfig = { ...this.latestConfig, ...patch, workerIsolated: true };
    void this.callRpc<MockGatewayConfig>('updateConfig', patch, true).catch(() => {});
    return this.getConfig();
  }

  resetStats(): void {
    this.latestConfig = {
      ...this.latestConfig,
      totalReceived: 0,
      totalFailed: 0,
      totalReportsSent: 0,
      totalThrottled: 0,
      totalDropped: 0,
      totalBackpressureDropped: 0,
      inboundSubmitTps: 0,
      outboundReportTps: 0,
      errorCodeCounts: {},
      sessions: (this.latestConfig.sessions ?? []).map((s) => ({
        ...s,
        receivedCount: 0,
        failedCount: 0,
      })),
    };
    void this.callRpc<MockGatewayConfig>('resetStats', undefined, true).catch(() => {});
  }

  syncRules(rules: StubRule[]): void {
    if (!this.disposed && !this.exited) {
      this.worker.postMessage({ type: 'syncRules', rules });
    }
  }

  syncAccounts(accounts: StubAccount[]): void {
    if (!this.disposed && !this.exited) {
      this.worker.postMessage({ type: 'syncAccounts', accounts });
    }
  }

  resetHits(): void {
    if (!this.disposed && !this.exited) {
      this.worker.postMessage({ type: 'resetHits' });
    }
  }

  hasActiveSession(): boolean {
    return this.latestConfig.activeSessions > 0;
  }

  async pushMo(params: {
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
  }): Promise<number> {
    return await this.callRpc<number>('pushMo', params);
  }

  async kickSession(sessionId: string, mode: 'graceful' | 'rst' = 'graceful'): Promise<boolean> {
    return await this.callRpc<boolean>('kickSession', { sessionId, mode }, true);
  }

  async kickAccount(account: string, mode: 'graceful' | 'rst' = 'graceful'): Promise<number> {
    return await this.callRpc<number>('kickAccount', { account, mode }, true);
  }

  async setSessionBlackhole(sessionId: string, enabled: boolean): Promise<boolean> {
    return await this.callRpc<boolean>('setSessionBlackhole', { sessionId, enabled }, true);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAll(new Error('Stub worker proxy disposed'));
    await this.worker.terminate().catch(() => {});
  }
}
