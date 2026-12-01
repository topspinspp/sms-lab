import { parentPort, workerData } from 'node:worker_threads';
import type {
  MockGatewayConfig,
  MockInboxItem,
  StubAccount,
  StubRule,
} from '@sms-lab/shared';
import { CmppMockServer } from '../protocols/cmpp/mock-server.js';
import { SgipMockServer } from '../protocols/sgip/mock-server.js';
import { SmgpMockServer } from '../protocols/smgp/mock-server.js';
import { StubEngine } from './stub-engine.js';

interface WorkerInitData {
  config: MockGatewayConfig;
  accounts: StubAccount[];
  rules: StubRule[];
}

interface ParentRpcMsg {
  type: 'rpc';
  reqId: number;
  action: 'start' | 'stop' | 'updateConfig' | 'resetStats' | 'pushMo';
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

const initialCfg: MockGatewayConfig = {
  ...init.config,
  workerIsolated: true,
};

const handler = {
  onInboxItem: (item: MockInboxItem) => {
    port.postMessage({ type: 'inbox', item });
  },
  onPacket: (direction: 'inbound' | 'outbound', frame: Buffer) => {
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

const statsTimer = setInterval(pushStats, 250);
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
            epoch++;
            result = server.getConfig();
            break;
          case 'pushMo':
            result = await server.pushMo(msg.payload as never);
            break;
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
