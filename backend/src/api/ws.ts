import crypto from 'node:crypto';
import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  CapturedPacket,
  ChannelPoolStatus,
  MetricsSnapshot,
  MoMessageItem,
  MockInboxItem,
  StubTelemetrySnapshot,
  TestRunRecord,
} from '@sms-lab/shared';

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly authenticatedClients = new Set<WebSocket>();
  private packetBuffer: CapturedPacket[] = [];
  private packetFlushTimer: NodeJS.Timeout | null = null;
  private lastInboxEmitMs = 0;
  private pendingInboxItem: MockInboxItem | null = null;
  private inboxFlushTimer: NodeJS.Timeout | null = null;

  constructor(server: http.Server, authToken?: string) {
    const expectedToken = (authToken ?? '').trim();
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8192 });
    this.wss.on('connection', (ws, req) => {
      ws.on('error', () => {
        // Prevent unhandled error crashes on abrupt client disconnects
      });
      const reject = () => {
        ws.close(4401, 'Unauthorized');
        const killTimer = setTimeout(() => {
          if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
        }, 1000);
        killTimer.unref();
      };
      const accept = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        this.authenticatedClients.add(ws);
        ws.on('close', () => this.authenticatedClients.delete(ws));
        ws.send(JSON.stringify({ type: 'hello', timestamp: new Date().toISOString() }));
      };
      // Browsers cannot set an Authorization header on WebSocket handshakes.
      // Gate all broadcasts until the first frame, keeping the credential out of URLs.
      if (expectedToken && ws.protocol === 'sms-lab.auth.v1') {
        const timer = setTimeout(reject, 5000);
        timer.unref();
        ws.once('close', () => clearTimeout(timer));
        ws.once('message', (data, binary) => {
          clearTimeout(timer);
          if (binary || !safeTokenEqual(data.toString(), expectedToken)) return reject();
          accept();
        });
        return;
      }
      if (expectedToken) {
        let provided = '';
        try {
          const parsedUrl = new URL(req.url ?? '/ws', 'http://localhost');
          provided = (parsedUrl.searchParams.get('token') ?? '').trim();
        } catch {
          provided = '';
        }
        if (!provided) {
          const authHeader = String(req.headers.authorization ?? '');
          if (authHeader.toLowerCase().startsWith('bearer ')) {
            provided = authHeader.slice(7).trim();
          } else if (typeof req.headers['x-sms-lab-token'] === 'string') {
            provided = req.headers['x-sms-lab-token'].trim();
          }
        }
        if (!provided || !safeTokenEqual(provided, expectedToken)) return reject();
      }
      accept();
    });
  }

  private broadcast(type: string, payload: unknown): void {
    if (this.authenticatedClients.size === 0) return;
    const msg = JSON.stringify({ type, payload });
    for (const client of this.authenticatedClients) {
      if (
        client.readyState === WebSocket.OPEN &&
        client.bufferedAmount < 4 * 1024 * 1024
      ) {
        try {
          client.send(msg);
        } catch {
          // ignore transient send error on closing client
        }
      }
    }
  }

  emitMetrics(snapshot: MetricsSnapshot): void {
    this.broadcast('metrics_tick', snapshot);
  }

  emitRunState(run: TestRunRecord): void {
    this.broadcast('run_state', run);
  }

  emitMockInbox(item: MockInboxItem): void {
    if (this.authenticatedClients.size === 0) return;
    const now = Date.now();
    if (!this.inboxFlushTimer && now - this.lastInboxEmitMs >= 100) {
      this.lastInboxEmitMs = now;
      this.broadcast('mock_inbox', item);
      return;
    }
    this.pendingInboxItem = item;
    if (!this.inboxFlushTimer) {
      this.inboxFlushTimer = setTimeout(() => {
        this.inboxFlushTimer = null;
        if (this.pendingInboxItem) {
          const latest = this.pendingInboxItem;
          this.pendingInboxItem = null;
          this.lastInboxEmitMs = Date.now();
          this.broadcast('mock_inbox', latest);
        }
      }, 100);
      this.inboxFlushTimer.unref?.();
    }
  }

  emitMoMessage(item: MoMessageItem): void {
    this.broadcast('mo_message', item);
  }

  emitStubTelemetry(snapshot: StubTelemetrySnapshot): void {
    this.broadcast('stub_telemetry', snapshot);
  }

  emitChannelPoolStatus(statuses: ChannelPoolStatus[]): void {
    this.broadcast('channel_pool_status', statuses);
  }

  /**
   * Throttle packet broadcasts to at most ~10 batches/sec so high-QPS load tests
   * never flood the browser UI.
   */
  emitPacket(pkt: CapturedPacket): void {
    if (this.authenticatedClients.size === 0) return;
    if (this.packetBuffer.length < 40) {
      this.packetBuffer.push(pkt);
    }
    if (!this.packetFlushTimer) {
      this.packetFlushTimer = setTimeout(() => {
        this.packetFlushTimer = null;
        if (this.packetBuffer.length > 0) {
          const batch = this.packetBuffer.splice(0, 40);
          this.broadcast('packet_batch', batch);
        }
      }, 150);
    }
  }

  close(): void {
    if (this.packetFlushTimer) {
      clearTimeout(this.packetFlushTimer);
      this.packetFlushTimer = null;
    }
    if (this.inboxFlushTimer) {
      clearTimeout(this.inboxFlushTimer);
      this.inboxFlushTimer = null;
    }
    this.pendingInboxItem = null;
    for (const client of this.wss.clients) {
      client.terminate();
    }
    this.authenticatedClients.clear();
    this.wss.close();
  }
}
