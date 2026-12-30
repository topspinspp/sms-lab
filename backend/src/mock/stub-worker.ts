import { parentPort, workerData } from 'node:worker_threads';
import type {
  MockGatewayConfig,
  MockInboxItem,
  StubAccount,
  StubRule,
} from '@sms-lab/shared';
import { CmppMockServer } from '../protocols/cmpp/mock-server.js';
import { HttpGwMockServer } from '../protocols/http-gw/mock-server.js';
import { HttpV3MockServer } from '../protocols/http-v3/mock-server.js';
import { SgipMockServer } from '../protocols/sgip/mock-server.js';
import { SmgpMockServer } from '../protocols/smgp/mock-server.js';
import { SmppMockServer } from '../protocols/smpp/mock-server.js';
import { StubEngine } from './stub-engine.js';

interface WorkerInitData {
  dbPath?:string;
  config: MockGatewayConfig;
  accounts: StubAccount[];
  rules: StubRule[];
}

interface ParentRpcMsg {
  type: 'rpc';
  reqId: number;
  action:
    | 'start'
    | 'stop'
    | 'updateConfig'
    | 'resetStats'
    | 'pushMo'
    | 'kickSession'
    | 'kickAccount'
    | 'setSessionBlackhole';
  payload?: unknown;
}

interface ParentSyncMsg {
  type: 'syncRules' | 'syncAccounts' | 'resetHits';
  rules?: StubRule[];
  accounts?: StubAccount[];
}

type ParentMsg = ParentRpcMsg | ParentSyncMsg;

if (!parentPort) {
  throw new Error('stub-worker must run inside worker_threads');
}

const port = parentPort;
const init = workerData as WorkerInitData;
const stubEngine = new StubEngine();
stubEngine.setAccounts(init.accounts ?? []);
stubEngine.setRules(init.rules ?? []);
stubEngine.setAuthFailedListener((evt) => {
  port.postMessage({ type: 'authFailed', authFailed: evt });
});

const initialCfg: MockGatewayConfig = {
  ...init.config,
  workerIsolated: true,
};

let inboxIpcSec = 0;
let inboxIpcCount = 0;
let pktIpcSec = 0;
let pktIpcCount = 0;
const STUB_INBOX_IPC_MAX_PER_SEC = 300;
const STUB_PKT_IPC_MAX_PER_SEC = 250;

const handler = {
  onInboxItem: (item: MockInboxItem) => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec !== inboxIpcSec) {
      inboxIpcSec = nowSec;
      inboxIpcCount = 0;
    }
    if (inboxIpcCount >= STUB_INBOX_IPC_MAX_PER_SEC) return;
    inboxIpcCount++;
    port.postMessage({ type: 'inbox', item });
  },
  onPacket: (direction: 'inbound' | 'outbound', frame: Buffer) => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec !== pktIpcSec) {
      pktIpcSec = nowSec;
      pktIpcCount = 0;
    }
    if (pktIpcCount >= STUB_PKT_IPC_MAX_PER_SEC) return;
    pktIpcCount++;
    const copy = new Uint8Array(frame);
    port.postMessage({ type: 'packet', direction, frame: copy }, [copy.buffer]);
  },
};

function createServer(cfg: MockGatewayConfig) {
  if (cfg.protocol === 'cmpp2' || cfg.protocol === 'cmpp3') {
    return new CmppMockServer(cfg.protocol, cfg, handler, stubEngine);
  }
  if (cfg.protocol === 'sgip12') {
    return new SgipMockServer(cfg, handler, stubEngine);
  }
  if (cfg.protocol === 'smpp34') {
    return new SmppMockServer({
      initialConfig: cfg,
      stubEngine,
      onInboxItem: handler.onInboxItem,
      onPacket: handler.onPacket,
    });
  }
  if (cfg.protocol === 'http_gw' || cfg.protocol === 'http_plain' || cfg.protocol === 'http_techown') {
    return new HttpGwMockServer({
      dbPath:init.dbPath,
      initialConfig: cfg,
      stubEngine,
      onInboxItem: handler.onInboxItem,
      onPacket: handler.onPacket,
    });
  }
  if (cfg.protocol === 'http_v3') {
    return new HttpV3MockServer({
      initialConfig: cfg,
      stubEngine,
      onInboxItem: handler.onInboxItem,
      onPacket: handler.onPacket,
    });
  }
  return new SmgpMockServer(cfg, handler, stubEngine);
}

const server = createServer(initialCfg);
let epoch = 0;

const pushStats = () => {
  port.postMessage({
    type: 'stats',
    epoch,
    config: server.getConfig(),
    ruleHits: stubEngine.getRuleHitsRecord(),
  });
};

const statsTimer = setInterval(pushStats, 150);
statsTimer.unref();

// Serialize async RPC operations so start/stop/updateConfig never interleave
let rpcChain: Promise<void> = Promise.resolve();

port.on('message', (msg: ParentMsg) => {
  if (msg.type === 'syncRules') {
    stubEngine.setRules(msg.rules ?? []);
    return;
  }
  if (msg.type === 'syncAccounts') {
    stubEngine.setAccounts(msg.accounts ?? []);
    return;
  }
  if (msg.type === 'resetHits') {
    epoch++;
    stubEngine.resetHits();
    pushStats();
    return;
  }

  if (msg.type === 'rpc') {
    rpcChain = rpcChain.then(async () => {
      try {
        let result: unknown;
        switch (msg.action) {
          case 'start':
            await server.start();
            epoch++;
            result = server.getConfig();
            break;
          case 'stop':
            await server.stop();
            epoch++;
            result = server.getConfig();
            break;
          case 'updateConfig':
            result = server.updateConfig(msg.payload as Partial<MockGatewayConfig>);
            epoch++;
            break;
          case 'resetStats':
            server.resetStats();
            stubEngine.resetHits();
            stubEngine.resetAccountQuotas();
            epoch++;
            result = server.getConfig();
            break;
          case 'pushMo':
            result = await server.pushMo(msg.payload as never);
            break;
          case 'kickSession': {
            const p = msg.payload as { sessionId: string; mode?: 'graceful' | 'rst' };
            result = server.kickSession(p.sessionId, p.mode ?? 'graceful');
            epoch++;
            break;
          }
          case 'kickAccount': {
            const p = msg.payload as { account: string; mode?: 'graceful' | 'rst' };
            result = server.kickAccount(p.account, p.mode ?? 'graceful');
            epoch++;
            break;
          }
          case 'setSessionBlackhole': {
            const p = msg.payload as { sessionId: string; enabled: boolean };
            result = server.setSessionBlackhole(p.sessionId, p.enabled);
            epoch++;
            break;
          }
        }
        port.postMessage({
          type: 'rpcResult',
          reqId: msg.reqId,
          epoch,
          ok: true,
          result,
          config: server.getConfig(),
          ruleHits: stubEngine.getRuleHitsRecord(),
        });
      } catch (err) {
        port.postMessage({
          type: 'rpcResult',
          reqId: msg.reqId,
          epoch,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          config: server.getConfig(),
          ruleHits: stubEngine.getRuleHitsRecord(),
        });
      }
    });
  }
});

port.postMessage({
  type: 'ready',
  epoch,
  config: server.getConfig(),
});
