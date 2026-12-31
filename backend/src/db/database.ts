import { initJournal, retryPush, controlPush, pushOverview } from '../protocols/http-sms/journal.js';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { SqliteAdapter, StoragePipeline } from './storage.js';
import fs from 'node:fs';
import path from 'node:path';
import { ReceiptStore } from './receipts.js';
import { DatabaseSync } from 'node:sqlite';
import {
  BUILTIN_TEMPLATES,
  type AuditLogEntry,
  type ChannelConfig,
  type FailedSample,
  type LoadTestConfig,
  type LoadTestPlan,
  type MetricsSnapshot,
  type MockGatewayConfig,
  type MockInboxItem,
  type PaginatedResult,
  type ProtocolType,
  type SmsTemplate,
  type StubAccount,
  type StubAlertConfig,
  type StubArchiveDetail,
  type StubArchiveRecord,
  type StubEventRecord,
  type StubEventType,
  type StubMoRecord,
  type StubRetentionConfig,
  type StubRule,
  type StubStorageStats,
  type StubTelemetryRollupPoint,
  type StubTelemetrySnapshot,
  type TestRunRecord,
  type TestRunStatus,
} from '@sms-lab/shared';

const decodeSnapshot = (v: string | Uint8Array): MetricsSnapshot =>
  JSON.parse(typeof v === 'string' ? v : inflateRawSync(v).toString('utf8'));

import {review} from '../studio/review.js'
export class SmsLabDatabase {
  studioReview(id:string,query='',diff=false,offset=0){return review(this.db,id,query,diff,offset)}
  reportSnapshot(id:string){
    this.db.exec('BEGIN')
    try{
      const detail=this.getTestRunDetail(id)
      if(!detail)return
      const audit=this.studioReview(id)
      return {detail,audit}
    }finally{this.db.exec('ROLLBACK')}
  }
  private pipeline?: StoragePipeline;
  get storage() { return this.pipeline ??= new StoragePipeline(new SqliteAdapter(this)); }
  async drainStorage() { await this.pipeline?.close(); }
  saveTick(id:string,snapshot:MetricsSnapshot,tracked:boolean,persist:boolean) {
    if(tracked) this.receipts.reconcile(snapshot);
    if(persist) this.appendRunSnapshot(id,snapshot);
    return snapshot;
  }

  private readonly db: DatabaseSync;
  get studioConnection(){ return this.db; }
  readonly shutdownHooks = new Set<()=>void>();
  readonly receipts: ReceiptStore;
  readonly dbFilePath: string;

  constructor(dbFilePath?: string, role?: 'reader'|'writer') {
    const targetPath =
      dbFilePath ??
      process.env.SMS_LAB_DB_PATH ??
      path.resolve(process.cwd(), 'backend/data/sms-lab.db');
    this.dbFilePath = targetPath;

    if (targetPath !== ':memory:') {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    }

    this.db = new DatabaseSync(targetPath,{readOnly:role==='reader'});
    if(role) {
      this.db.exec('PRAGMA busy_timeout=5000');
      if(role==='writer') this.db.exec('PRAGMA synchronous=FULL');
      this.receipts = new ReceiptStore(this.db,true);
      return;
    }
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.initSchema();
    initJournal(this.db);
    this.receipts = new ReceiptStore(this.db);
    this.seedDefaults();
  }

  hasPushJobs(instanceId:string) {
    return !!this.db.prepare('SELECT 1 FROM sms_push_jobs WHERE instance=? LIMIT 1').get(instanceId);
  }
  pushOverview(instance?:string){return pushOverview(this.db,instance);}
  controlPush(op:'dr'|'mo',paused:boolean,tps:number,instance?:string,inherit?:boolean){return controlPush(this.db,op,paused,tps,instance,inherit);}
  retryPush(ids:number[]){return retryPush(this.db,ids);}

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        account TEXT NOT NULL,
        password TEXT NOT NULL,
        sp_id TEXT NOT NULL,
        service_id TEXT NOT NULL,
        node_id INTEGER NOT NULL DEFAULT 3000000001,
        sgip_callback_host TEXT NOT NULL DEFAULT '127.0.0.1',
        sgip_callback_port INTEGER NOT NULL DEFAULT 8802,
        window_size INTEGER NOT NULL DEFAULT 32,
        heartbeat_interval_ms INTEGER NOT NULL DEFAULT 15000,
        reconnect_enabled INTEGER NOT NULL DEFAULT 1,
        is_builtin_mock INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        encoding_mode TEXT NOT NULL,
        udh_mode TEXT NOT NULL,
        description TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS test_runs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        config_json TEXT NOT NULL,
        summary_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS run_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        elapsed_ms INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS test_plans (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_instances (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_accounts (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        account TEXT NOT NULL,
        password TEXT NOT NULL,
        sp_id TEXT NOT NULL DEFAULT '',
        max_connections INTEGER NOT NULL DEFAULT 0,
        allowed_ips_json TEXT NOT NULL DEFAULT '[]',
        sgip_callback_host TEXT NOT NULL DEFAULT '',
        sgip_callback_port INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        enabled INTEGER NOT NULL DEFAULT 1,
        rule_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        actor_ip TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_telemetry_rollups (
        ts_minute INTEGER PRIMARY KEY,
        timestamp TEXT NOT NULL,
        total_received INTEGER NOT NULL DEFAULT 0,
        total_failed INTEGER NOT NULL DEFAULT 0,
        total_throttled INTEGER NOT NULL DEFAULT 0,
        total_dropped INTEGER NOT NULL DEFAULT 0,
        total_backpressure INTEGER NOT NULL DEFAULT 0,
        peak_inbound_tps REAL NOT NULL DEFAULT 0,
        avg_inbound_tps REAL NOT NULL DEFAULT 0,
        avg_report_tps REAL NOT NULL DEFAULT 0,
        active_sessions INTEGER NOT NULL DEFAULT 0,
        by_carrier_json TEXT NOT NULL DEFAULT '{}',
        by_account_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_inbox_records (
        id TEXT PRIMARY KEY,
        protocol TEXT NOT NULL,
        phone TEXT NOT NULL,
        sp_id TEXT NOT NULL DEFAULT '',
        msg_id TEXT NOT NULL DEFAULT '',
        is_long_sms INTEGER NOT NULL DEFAULT 0,
        ref_num INTEGER NOT NULL DEFAULT 0,
        total_parts INTEGER NOT NULL DEFAULT 1,
        received_parts INTEGER NOT NULL DEFAULT 1,
        completed INTEGER NOT NULL DEFAULT 1,
        msg_fmt INTEGER NOT NULL DEFAULT 0,
        encoding_name TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        segments_json TEXT NOT NULL DEFAULT '[]',
        received_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_mo_records (
        id TEXT PRIMARY KEY,
        direction TEXT NOT NULL DEFAULT 'client_recv',
        protocol TEXT NOT NULL,
        instance_id TEXT NOT NULL DEFAULT '',
        channel_id TEXT NOT NULL DEFAULT '',
        account TEXT NOT NULL DEFAULT '',
        src_phone TEXT NOT NULL,
        dest_id TEXT NOT NULL DEFAULT '',
        msg_id TEXT NOT NULL DEFAULT '',
        msg_fmt INTEGER NOT NULL DEFAULT 0,
        is_long_sms INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL DEFAULT '',
        received_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        instance_id TEXT NOT NULL DEFAULT '',
        protocol TEXT NOT NULL DEFAULT '',
        account TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        remote_ip TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stub_archives (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        trigger TEXT NOT NULL DEFAULT 'manual',
        note TEXT NOT NULL DEFAULT '',
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        total_received INTEGER NOT NULL DEFAULT 0,
        total_accepted INTEGER NOT NULL DEFAULT 0,
        total_failed INTEGER NOT NULL DEFAULT 0,
        total_reports_sent INTEGER NOT NULL DEFAULT 0,
        total_throttled INTEGER NOT NULL DEFAULT 0,
        total_dropped INTEGER NOT NULL DEFAULT 0,
        peak_inbound_tps REAL NOT NULL DEFAULT 0,
        accept_rate_pct REAL NOT NULL DEFAULT 100,
        active_sessions INTEGER NOT NULL DEFAULT 0,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_run_snapshots_run_id ON run_snapshots(run_id, elapsed_ms);
      CREATE INDEX IF NOT EXISTS idx_stub_inbox_updated ON stub_inbox_records(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_stub_inbox_phone ON stub_inbox_records(phone);
      CREATE INDEX IF NOT EXISTS idx_stub_inbox_proto ON stub_inbox_records(protocol, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_stub_mo_received ON stub_mo_records(received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_stub_mo_phone ON stub_mo_records(src_phone);
      CREATE INDEX IF NOT EXISTS idx_stub_events_created ON stub_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_stub_events_type ON stub_events(event_type, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_stub_events_account ON stub_events(account, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_stub_archives_created ON stub_archives(created_at DESC);
    `);

    this.ensureColumn('channels', 'auto_prefix_86', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channels', 'ext_code', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('channels', 'connections', 'INTEGER NOT NULL DEFAULT 2');
    this.ensureColumn('channels', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('channels', 'keep_connected', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channels', 'extra_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('stub_accounts', 'max_tps', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('stub_accounts', 'daily_quota', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('test_runs', 'failed_samples_json', 'TEXT');
    this.ensureColumn('stub_telemetry_rollups', 'delta_received', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'delta_failed', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'delta_throttled', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'delta_dropped', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'delta_reports', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'avg_report_resp_ms', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'p95_report_resp_ms', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('stub_telemetry_rollups', 'max_report_resp_ms', 'REAL NOT NULL DEFAULT 0');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private seedDefaults(): void {
    const now = new Date().toISOString();
    const channelCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM channels').get() as { cnt: number }
    ).cnt;

    if (channelCount === 0) {
      const defaults: ChannelConfig[] = [
        {
          id: 'ch-mock-cmpp2',
          name: '内置移动 CMPP 2.0 通道',
          protocol: 'cmpp2',
          host: '127.0.0.1',
          port: 7890,
          account: '100001',
          password: 'mock-secret',
          spId: '10690001',
          serviceId: 'SMSLAB',
          nodeId: 3000000001,
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: 8802,
          windowSize: 64,
          heartbeatIntervalMs: 15000,
          reconnectEnabled: true,
          isBuiltinMock: true,
        },
        {
          id: 'ch-mock-cmpp3',
          name: '内置移动 CMPP 3.0 通道',
          protocol: 'cmpp3',
          host: '127.0.0.1',
          port: 7891,
          account: '100002',
          password: 'mock-secret',
          spId: '10690002',
          serviceId: 'SMSLAB',
          nodeId: 3000000001,
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: 8802,
          windowSize: 64,
          heartbeatIntervalMs: 15000,
          reconnectEnabled: true,
          isBuiltinMock: true,
        },
        {
          id: 'ch-mock-sgip12',
          name: '内置联通 SGIP 1.2 通道',
          protocol: 'sgip12',
          host: '127.0.0.1',
          port: 8801,
          account: '10003',
          password: 'mock-secret',
          spId: '10690003',
          serviceId: 'SMSLAB',
          nodeId: 3000010003,
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: 8802,
          windowSize: 64,
          heartbeatIntervalMs: 15000,
          reconnectEnabled: true,
          isBuiltinMock: true,
        },
        {
          id: 'ch-mock-smgp3',
          name: '内置电信 SMGP 3.0 通道',
          protocol: 'smgp3',
          host: '127.0.0.1',
          port: 8890,
          account: '100004',
          password: 'mock-secret',
          spId: '10690004',
          serviceId: 'SMSLAB',
          nodeId: 3000000001,
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: 8802,
          windowSize: 64,
          heartbeatIntervalMs: 15000,
          reconnectEnabled: true,
          isBuiltinMock: true,
        },
      ];

      for (const ch of defaults) {
        this.upsertChannel({ ...ch, createdAt: now, updatedAt: now });
      }
    }

    for (const tpl of BUILTIN_TEMPLATES) {
      const existing = this.db
        .prepare('SELECT id FROM templates WHERE id = ?')
        .get(tpl.id);
      if (!existing) {
        this.upsertTemplate({ ...tpl, createdAt: now, updatedAt: now });
      }
    }

    const stubAccountCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM stub_accounts').get() as { cnt: number }
    ).cnt;
    if (stubAccountCount === 0) {
      const defaultAccounts: StubAccount[] = [
        {
          id: 'acc-builtin-cmpp2',
          instanceId: 'mock-cmpp2',
          account: '100001',
          password: 'mock-secret',
          spId: '10690001',
          maxConnections: 0,
          allowedIps: [],
          enabled: true,
          description: '默认 CMPP 2.0 挡板 SP 账号',
        },
        {
          id: 'acc-builtin-cmpp3',
          instanceId: 'mock-cmpp3',
          account: '100002',
          password: 'mock-secret',
          spId: '10690002',
          maxConnections: 0,
          allowedIps: [],
          enabled: true,
          description: '默认 CMPP 3.0 挡板 SP 账号',
        },
        {
          id: 'acc-builtin-sgip12',
          instanceId: 'mock-sgip12',
          account: '10003',
          password: 'mock-secret',
          spId: '10690003',
          maxConnections: 0,
          allowedIps: [],
          sgipCallbackHost: 'auto',
          enabled: true,
          description: '默认 SGIP 1.2 挡板 SP 账号',
        },
        {
          id: 'acc-builtin-smgp3',
          instanceId: 'mock-smgp3',
          account: '100004',
          password: 'mock-secret',
          spId: '10690004',
          maxConnections: 0,
          allowedIps: [],
          enabled: true,
          description: '默认 SMGP 3.0 挡板 SP 账号',
        },
      ];
      for (const acc of defaultAccounts) {
        this.upsertStubAccount({ ...acc, createdAt: now, updatedAt: now });
      }
    }
  }

  private mapChannelRow(row: Record<string, unknown>): ChannelConfig {
    let extra: {
      smppSystemType?: string;
      receiptPolicy?: ChannelConfig['receiptPolicy'];
      receiptTimeOrder?: boolean;
      wireProfile?: ChannelConfig['wireProfile'];
      httpTechownMoHex?: boolean;
      httpSendPath?: string;
      httpCallbackUrl?: string;
      httpMoCallbackUrl?: string;
      httpCallbackHost?: string;
      httpCallbackPort?: number;
      httpV3SendMode?: ChannelConfig['httpV3SendMode'];
      httpV3TemplateCode?: string;
      httpV3SignName?: string;
      httpV3TemplateParamKey?: string;
      httpV3SignFormat?: ChannelConfig['httpV3SignFormat'];
      httpBasePath?: string;
      httpAllowInsecureTls?: boolean;
      httpV3StrictHeaders?: boolean;
      httpV3NoSplitLongSms?: boolean;
      httpV3TimestampFormat?: ChannelConfig['httpV3TimestampFormat'];
      httpV3BizProperties?: string;
    } = {};
    try {
      const parsed = JSON.parse(String(row.extra_json ?? '{}'));
      if (parsed && typeof parsed === 'object') extra = parsed;
    } catch {
      extra = {};
    }
    return {
      id: String(row.id),
      name: String(row.name),
      protocol: row.protocol as ChannelConfig['protocol'],
      host: String(row.host),
      port: Number(row.port),
      account: String(row.account),
      password: String(row.password),
      spId: String(row.sp_id),
      serviceId: String(row.service_id),
      nodeId: Number(row.node_id),
      sgipCallbackHost: String(row.sgip_callback_host),
      sgipCallbackPort: Number(row.sgip_callback_port),
      windowSize: Number(row.window_size),
      connections: Math.max(
        1,
        Math.min(row.protocol === 'http_v3' ? 2000 : 200, Number(row.connections ?? 2) || 2)
      ),
      enabled: row.enabled === undefined || row.enabled === null ? true : Number(row.enabled) !== 0,
      keepConnected: Number(row.keep_connected ?? 0) === 1,
      heartbeatIntervalMs: Number(row.heartbeat_interval_ms),
      reconnectEnabled: Number(row.reconnect_enabled) === 1,
      isBuiltinMock: Number(row.is_builtin_mock) === 1,
      autoPrefix86: Number(row.auto_prefix_86) === 1,
      extCode: String(row.ext_code ?? ''),
      smppSystemType: extra.smppSystemType || undefined,
      receiptPolicy: extra.receiptPolicy ?? 'latest',
      receiptTimeOrder: extra.receiptTimeOrder ?? true,
      wireProfile:extra.wireProfile,
      httpTechownMoHex: extra.httpTechownMoHex === true || undefined,
      httpSendPath: extra.httpSendPath || undefined,
      httpCallbackUrl: extra.httpCallbackUrl || undefined,
      httpMoCallbackUrl: extra.httpMoCallbackUrl || undefined,
      httpCallbackHost: extra.httpCallbackHost || undefined,
      httpCallbackPort:
        typeof extra.httpCallbackPort === 'number' && extra.httpCallbackPort >= 0
          ? extra.httpCallbackPort
          : undefined,
      httpV3SendMode: extra.httpV3SendMode || undefined,
      httpV3TemplateCode: extra.httpV3TemplateCode || undefined,
      httpV3SignName: extra.httpV3SignName || undefined,
      httpV3TemplateParamKey: extra.httpV3TemplateParamKey || undefined,
      httpV3SignFormat: extra.httpV3SignFormat || undefined,
      httpBasePath: extra.httpBasePath || undefined,
      httpAllowInsecureTls: extra.httpAllowInsecureTls === true ? true : undefined,
      httpV3StrictHeaders: extra.httpV3StrictHeaders === true ? true : undefined,
      httpV3NoSplitLongSms: extra.httpV3NoSplitLongSms === true ? true : undefined,
      httpV3TimestampFormat: extra.httpV3TimestampFormat || undefined,
      httpV3BizProperties: extra.httpV3BizProperties || undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listChannels(): ChannelConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM channels ORDER BY is_builtin_mock DESC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapChannelRow(r));
  }

  getChannel(id: string): ChannelConfig | undefined {
    const row = this.db
      .prepare('SELECT * FROM channels WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapChannelRow(row) : undefined;
  }

  upsertChannel(ch: ChannelConfig): ChannelConfig {
    const now = new Date().toISOString();
    const createdAt = ch.createdAt ?? now;
    const updatedAt = now;
    this.db
      .prepare(
        `INSERT INTO channels (
          id, name, protocol, host, port, account, password, sp_id, service_id,
          node_id, sgip_callback_host, sgip_callback_port, window_size, connections, enabled, keep_connected,
          heartbeat_interval_ms, reconnect_enabled, is_builtin_mock, auto_prefix_86, ext_code, extra_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name,
          protocol=excluded.protocol,
          host=excluded.host,
          port=excluded.port,
          account=excluded.account,
          password=excluded.password,
          sp_id=excluded.sp_id,
          service_id=excluded.service_id,
          node_id=excluded.node_id,
          sgip_callback_host=excluded.sgip_callback_host,
          sgip_callback_port=excluded.sgip_callback_port,
          window_size=excluded.window_size,
          connections=excluded.connections,
          enabled=excluded.enabled,
          keep_connected=excluded.keep_connected,
          heartbeat_interval_ms=excluded.heartbeat_interval_ms,
          reconnect_enabled=excluded.reconnect_enabled,
          is_builtin_mock=excluded.is_builtin_mock,
          auto_prefix_86=excluded.auto_prefix_86,
          ext_code=excluded.ext_code,
          extra_json=excluded.extra_json,
          updated_at=excluded.updated_at`
      )
      .run(
        ch.id,
        ch.name,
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
        Math.max(
          1,
          Math.min(ch.protocol === 'http_v3' ? 2000 : 200, Number(ch.connections ?? 2) || 2)
        ),
        ch.enabled === false ? 0 : 1,
        ch.keepConnected ? 1 : 0,
        ch.heartbeatIntervalMs,
        ch.reconnectEnabled ? 1 : 0,
        ch.isBuiltinMock ? 1 : 0,
        ch.autoPrefix86 ? 1 : 0,
        ch.extCode ?? '',
        JSON.stringify({
          smppSystemType: ch.smppSystemType || undefined,
          receiptPolicy: ch.receiptPolicy ?? 'latest',
          receiptTimeOrder: ch.receiptTimeOrder ?? true,
          wireProfile:ch.wireProfile,
        httpTechownMoHex: ch.httpTechownMoHex || undefined,
          httpSendPath: ch.httpSendPath || undefined,
          httpCallbackUrl: ch.httpCallbackUrl || undefined,
          httpMoCallbackUrl: ch.httpMoCallbackUrl || undefined,
          httpCallbackHost: ch.httpCallbackHost || undefined,
          httpCallbackPort: ch.httpCallbackPort ?? undefined,
          httpV3SendMode: ch.httpV3SendMode || undefined,
          httpV3TemplateCode: ch.httpV3TemplateCode || undefined,
          httpV3SignName: ch.httpV3SignName || undefined,
          httpV3TemplateParamKey: ch.httpV3TemplateParamKey || undefined,
          httpV3SignFormat: ch.httpV3SignFormat || undefined,
          httpBasePath: ch.httpBasePath || undefined,
          httpAllowInsecureTls: ch.httpAllowInsecureTls ? true : undefined,
          httpV3StrictHeaders: ch.httpV3StrictHeaders ? true : undefined,
          httpV3NoSplitLongSms: ch.httpV3NoSplitLongSms ? true : undefined,
          httpV3TimestampFormat: ch.httpV3TimestampFormat || undefined,
          httpV3BizProperties: ch.httpV3BizProperties || undefined,
        }),
        createdAt,
        updatedAt
      );
    return this.getChannel(ch.id)!;
  }

  deleteChannel(id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM channels WHERE id = ? AND is_builtin_mock = 0')
      .run(id);
    return Number(res.changes) > 0;
  }

  listTemplates(): SmsTemplate[] {
    const rows = this.db
      .prepare('SELECT * FROM templates ORDER BY is_builtin DESC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      category: r.category as SmsTemplate['category'],
      content: String(r.content),
      encodingMode: r.encoding_mode as SmsTemplate['encodingMode'],
      udhMode: r.udh_mode as SmsTemplate['udhMode'],
      description: String(r.description),
      isBuiltin: Number(r.is_builtin) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertTemplate(tpl: SmsTemplate): SmsTemplate {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO templates (
          id, name, category, content, encoding_mode, udh_mode, description, is_builtin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name,
          category=excluded.category,
          content=excluded.content,
          encoding_mode=excluded.encoding_mode,
          udh_mode=excluded.udh_mode,
          description=excluded.description,
          updated_at=excluded.updated_at`
      )
      .run(
        tpl.id,
        tpl.name,
        tpl.category,
        tpl.content,
        tpl.encodingMode,
        tpl.udhMode,
        tpl.description,
        tpl.isBuiltin ? 1 : 0,
        tpl.createdAt ?? now,
        now
      );
    return this.listTemplates().find((t) => t.id === tpl.id)!;
  }

  deleteTemplate(id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM templates WHERE id = ? AND is_builtin = 0')
      .run(id);
    return Number(res.changes) > 0;
  }

  insertTestRun(run: TestRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO test_runs (id, name, status, config_json, summary_json, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.name,
        run.status,
        JSON.stringify(run.config),
        run.summary ? JSON.stringify(run.summary) : null,
        run.startedAt,
        run.finishedAt ?? null
      );
  }

  updateTestRun(
    id: string,
    status: TestRunStatus,
    summary?: MetricsSnapshot,
    finishedAt?: string,
    failedSamples?: FailedSample[],
    prune = true
  ): void {
    this.db
      .prepare(
        `UPDATE test_runs SET status = ?, summary_json = ?, finished_at = ?, failed_samples_json = ? WHERE id = ?`
      )
      .run(
        status,
        summary ? JSON.stringify(summary) : null,
        finishedAt ?? null,
        failedSamples ? JSON.stringify(failedSamples) : null,
        id
      );

    if (prune && (status === 'completed' || status === 'stopped' || status === 'failed')) {
      const envMax = Number(process.env.SMS_LAB_MAX_RUNS);
      const maxRuns = Number.isFinite(envMax) && envMax >= 1 ? Math.floor(envMax) : 200;
      this.pruneOldTestRuns(maxRuns);
    }
  }

  /**
   * Keeps only the latest `maxRuns` historical test runs and removes older runs +
   * their per-second snapshots to prevent unbounded SQLite growth in long-lived deployments.
   */
  pruneOldTestRuns(maxRuns = 200): number {
    const keep = Math.max(1, Math.floor(maxRuns));
    const staleRows = this.db
      .prepare(
        `SELECT id FROM test_runs
         WHERE status NOT IN ('running', 'draining')
         ORDER BY started_at DESC, rowid DESC
         LIMIT -1 OFFSET ?`
      )
      .all(keep) as Array<{ id: string }>;

    if (staleRows.length === 0) return 0;

    let removed=0;
    const delSnaps = this.db.prepare('DELETE FROM run_snapshots WHERE run_id = ?');
    const delRun = this.db.prepare('DELETE FROM test_runs WHERE id = ?');
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const review=this.db.prepare('SELECT 1 FROM delivery_receipts WHERE runId=? AND pendingId IS NOT NULL AND hits>0 LIMIT 1');
      for (const row of staleRows) {
        if(review.get(row.id)) continue;
        removed++;
        delSnaps.run(row.id);
        delRun.run(row.id);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // Ignore checkpoint error on :memory: databases
    }
    return removed;
  }

  appendAuditLog(entry: {
    action: string;
    target: string;
    actorIp?: string;
    detail?: Record<string, unknown>;
  }): AuditLogEntry {
    const now = new Date().toISOString();
    const detail = entry.detail ?? {};
    const actorIp = entry.actorIp ?? '';
    const res = this.db
      .prepare(
        `INSERT INTO audit_logs (action, target, actor_ip, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(entry.action, entry.target, actorIp, JSON.stringify(detail), now);
    const insertedId = Number(res.lastInsertRowid);
    if (insertedId > 500) {
      this.db.prepare('DELETE FROM audit_logs WHERE id <= ?').run(insertedId - 500);
    }
    return {
      id: insertedId,
      action: entry.action,
      target: entry.target,
      actorIp,
      detail,
      createdAt: now,
    };
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?')
      .all(cap) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      action: String(r.action),
      target: String(r.target),
      actorIp: String(r.actor_ip ?? ''),
      detail: (() => {
        try {
          return JSON.parse(String(r.detail_json || '{}')) as Record<string, unknown>;
        } catch {
          return {};
        }
      })(),
      createdAt: String(r.created_at),
    }));
  }

  markStorageFailure(id:string,snap:MetricsSnapshot,at:string) {
    this.db.prepare("UPDATE test_runs SET status='failed',summary_json=?,finished_at=? WHERE id=? AND status IN ('running','draining')")
      .run(JSON.stringify(snap),at,id);
  }
  finishRun(run: TestRunRecord) {
    const snap = run.summary!;
    snap.runId=run.id;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (run.config.enableReportTracking && run.config.executionMode !== 'performance') {
        this.receipts.reconcile(snap,true);
      }
      this.appendRunSnapshot(run.id,snap);
      this.updateTestRun(run.id,run.status,snap,run.finishedAt,run.failedSamples,false);
      this.db.exec('COMMIT');
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
    const max = Number(process.env.SMS_LAB_MAX_RUNS);
    try { this.pruneOldTestRuns(Number.isFinite(max) && max>=1 ? Math.floor(max) : 200); }
    catch (err) { console.error('历史清理失败',err); }
    return snap;
  }

  // Optional age tiers. Keep terminal samples and the receipt ledger even when
  // compacting old traces, so resends cannot create new billing entries.
  compactHistory(waveDays:number,traceDays:number,now=Date.now()) {
    const cutoff=(days:number)=>new Date(now-days*86400000).toISOString();
    const valid=(v:number)=>Number.isInteger(v)&&v>=1&&v<=3650;
    const wave=valid(waveDays)?this.db.prepare(`DELETE FROM run_snapshots WHERE id IN (
      SELECT a.id FROM run_snapshots a JOIN test_runs r ON r.id=a.run_id
      WHERE r.finished_at<? AND EXISTS (SELECT 1 FROM run_snapshots b WHERE b.run_id=a.run_id
      AND b.elapsed_ms>a.elapsed_ms AND b.elapsed_ms<(a.elapsed_ms/60000+1)*60000) LIMIT 2000)`).run(cutoff(waveDays)).changes:0;
    const trace=valid(traceDays)?this.db.prepare(`DELETE FROM receipt_changes WHERE eventId IN (
      SELECT c.eventId FROM receipt_changes c JOIN delivery_receipts d USING(channelId,protocol,messageId,phone)
      JOIN test_runs r ON r.id=d.runId WHERE r.finished_at<? AND d.lastAt<?
      AND d.pendingId IS NULL AND c.action='duplicate' LIMIT 2000)`).run(cutoff(traceDays),cutoff(traceDays)).changes:0;
    return {wave:Number(wave),trace:Number(trace)};
  }

  appendRunSnapshot(runId: string, snapshot: MetricsSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO run_snapshots (run_id, elapsed_ms, snapshot_json) VALUES (?, ?, ?)`
      )
      .run(runId, Math.round(snapshot.elapsedMs), deflateRawSync(JSON.stringify(snapshot),{level:1}));
  }

  /**
   * Marks load-test runs left in `running` / `draining` state by a previous process
   * (crash, power loss, forced kill) as `failed`, so they never stay stuck forever.
   * The last persisted per-second snapshot is promoted to the run summary when available.
   * Returns the number of recovered runs.
   */
  recoverInterruptedRuns(): number {
    const stale = this.db
      .prepare("SELECT id FROM test_runs WHERE status IN ('running', 'draining')")
      .all() as Array<{ id: string }>;
    if (stale.length === 0) return 0;

    const now = new Date().toISOString();
    for (const { id } of stale) {
      const last = this.db
        .prepare(
          'SELECT snapshot_json FROM run_snapshots WHERE run_id = ? ORDER BY elapsed_ms DESC LIMIT 1'
        )
        .get(id) as { snapshot_json: string } | undefined;

      let summaryJson: string | null = null;
      if (last) {
        try {
          const snap = decodeSnapshot(last.snapshot_json);
          if(snap.channelMetrics && snap.errorCodes) this.receipts.reconcile(snap,true);
          snap.status = 'failed';
          summaryJson = JSON.stringify(snap);
        } catch {
          summaryJson = null;
        }
      }

      this.db
        .prepare(
          "UPDATE test_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?), summary_json = COALESCE(summary_json, ?) WHERE id = ?"
        )
        .run(now, summaryJson, id);
    }
    return stale.length;
  }

  listTestRuns(limit=50,query:{offset?:number;search?:string;channel?:string;protocol?:string;mode?:string;since?:string;until?:string;id?:string}={}):TestRunRecord[]{
    const where=['1=1'];const args:string[]=[];
    const filter=(s:string,v?:string)=>{if(v){where.push(s);args.push(v)}};
    filter("instr(lower(name||' '||id),lower(?))>0",query.search);
    filter("id=?",query.id);
    filter("coalesce(json_extract(config_json,'$.executionMode'),'standard')=?",query.mode);
    filter("started_at>=?",query.since);
    filter("started_at<?",query.until);
    filter("EXISTS(SELECT 1 FROM json_each(config_json,'$.channelIds') WHERE value=?)",query.channel);
    filter("EXISTS(SELECT 1 FROM json_each(summary_json,'$.channelMetrics') WHERE json_extract(value,'$.protocol')=?)",query.protocol);
    const rows=this.db.prepare('SELECT * FROM test_runs WHERE '+where.join(' AND ')+' ORDER BY started_at DESC,id DESC LIMIT ? OFFSET ?')
      .all(...args,limit,query.offset??0) as Array<Record<string,unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      status: r.status as TestRunStatus,
      config: JSON.parse(String(r.config_json)) as LoadTestConfig,
      summary: r.summary_json
        ? (JSON.parse(String(r.summary_json)) as MetricsSnapshot)
        : undefined,
      failedSamples: r.failed_samples_json
        ? (JSON.parse(String(r.failed_samples_json)) as FailedSample[])
        : undefined,
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : undefined,
    }));
  }

  getTestRunDetail(
    id: string,
    snapshotLimit?: number
  ): { run: TestRunRecord; snapshots: MetricsSnapshot[] } | undefined {
    const row = this.db
      .prepare('SELECT * FROM test_runs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;

    const snapRows =
      snapshotLimit && snapshotLimit > 0
        ? (
            this.db
              .prepare(
                'SELECT snapshot_json FROM run_snapshots WHERE run_id = ? ORDER BY elapsed_ms DESC LIMIT ?'
              )
              .all(id, Math.floor(snapshotLimit)) as Array<{ snapshot_json: string }>
          ).reverse()
        : (this.db
            .prepare('SELECT snapshot_json FROM run_snapshots WHERE run_id = ? ORDER BY elapsed_ms ASC')
            .all(id) as Array<{ snapshot_json: string }>);

    return {
      run: {
        id: String(row.id),
        name: String(row.name),
        status: row.status as TestRunStatus,
        config: JSON.parse(String(row.config_json)) as LoadTestConfig,
        summary: row.summary_json
          ? (JSON.parse(String(row.summary_json)) as MetricsSnapshot)
          : undefined,
        failedSamples: row.failed_samples_json
          ? (JSON.parse(String(row.failed_samples_json)) as FailedSample[])
          : undefined,
        startedAt: String(row.started_at),
        finishedAt: row.finished_at ? String(row.finished_at) : undefined,
      },
      snapshots: snapRows.map((s) => decodeSnapshot(s.snapshot_json)),
    };
  }

  deleteTestRun(id: string): boolean | 'active' {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db.prepare('SELECT status FROM test_runs WHERE id = ?').get(id);
      const active = row?.status === 'running' || row?.status === 'draining';
      if (row && !active) {
        this.db.prepare('DELETE FROM run_snapshots WHERE run_id = ?').run(id);
        this.db.prepare('DELETE FROM test_runs WHERE id = ?').run(id);
      }
      this.db.exec('COMMIT;');
      return active ? 'active' : Boolean(row);
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  listPlans(): LoadTestPlan[] {
    const rows = this.db
      .prepare('SELECT * FROM test_plans ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      config: JSON.parse(String(r.config_json)) as LoadTestConfig,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getPlan(id: string): LoadTestPlan | undefined {
    const r = this.db
      .prepare('SELECT * FROM test_plans WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      config: JSON.parse(String(r.config_json)) as LoadTestConfig,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  upsertPlan(plan: LoadTestPlan): LoadTestPlan {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO test_plans (id, name, description, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           description=excluded.description,
           config_json=excluded.config_json,
           updated_at=excluded.updated_at`
      )
      .run(
        plan.id,
        plan.name,
        plan.description ?? '',
        JSON.stringify(plan.config),
        plan.createdAt ?? now,
        now
      );
    return this.getPlan(plan.id)!;
  }

  deletePlan(id: string): boolean {
    const res = this.db.prepare('DELETE FROM test_plans WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // Carrier Stub Instances / Accounts / Rules
  listStubInstances(): MockGatewayConfig[] {
    const rows = this.db
      .prepare('SELECT id, config_json FROM stub_instances ORDER BY created_at ASC')
      .all() as Array<{ id: string; config_json: string }>;
    const list: MockGatewayConfig[] = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.config_json) as MockGatewayConfig;
        list.push({ ...parsed, id: parsed.id ?? r.id });
      } catch {
        // skip corrupted row
      }
    }
    return list;
  }

  upsertStubInstance(cfg: MockGatewayConfig): void {
    const id = cfg.id ?? `mock-${cfg.protocol}`;
    const now = new Date().toISOString();
    const persisted: MockGatewayConfig = {
      ...cfg,
      id,
      running: false,
      activeSessions: 0,
      totalReceived: 0,
      totalFailed: 0,
      totalReportsSent: 0,
      totalThrottled: 0,
      totalDropped: 0,
      totalBackpressureDropped: 0,
      inboundSubmitTps: 0,
      outboundReportTps: 0,
      workerIsolated: undefined,
      errorCodeCounts: undefined,
      sessions: undefined,
      lastError: undefined,
    };
    this.db
      .prepare(
        `INSERT INTO stub_instances (id, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           config_json=excluded.config_json,
           updated_at=excluded.updated_at`
      )
      .run(id, JSON.stringify(persisted), now, now);
  }

  deleteStubInstance(id: string): boolean {
    const res = this.db.prepare('DELETE FROM stub_instances WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapStubAccountRow(r: Record<string, unknown>): StubAccount {
    let allowedIps: string[] = [];
    try {
      const parsed = JSON.parse(String(r.allowed_ips_json ?? '[]'));
      if (Array.isArray(parsed)) allowedIps = parsed.map(String).filter(Boolean);
    } catch {
      allowedIps = [];
    }
    const cbPort = Number(r.sgip_callback_port ?? 0);
    return {
      id: String(r.id),
      instanceId: String(r.instance_id),
      account: String(r.account),
      password: String(r.password),
      spId: String(r.sp_id ?? '') || undefined,
      maxConnections: Number(r.max_connections ?? 0),
      maxTps: Number(r.max_tps ?? 0),
      dailyQuota: Number(r.daily_quota ?? 0),
      allowedIps,
      sgipCallbackHost: String(r.sgip_callback_host ?? '') || undefined,
      sgipCallbackPort: cbPort > 0 ? cbPort : undefined,
      enabled: Number(r.enabled) === 1,
      description: String(r.description ?? '') || undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listStubAccounts(): StubAccount[] {
    const rows = this.db
      .prepare('SELECT * FROM stub_accounts ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStubAccountRow(r));
  }

  getStubAccount(id: string): StubAccount | undefined {
    const row = this.db
      .prepare('SELECT * FROM stub_accounts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapStubAccountRow(row) : undefined;
  }

  upsertStubAccount(acc: StubAccount): StubAccount {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO stub_accounts (
          id, instance_id, account, password, sp_id, max_connections, max_tps, daily_quota,
          allowed_ips_json, sgip_callback_host, sgip_callback_port,
          enabled, description, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          instance_id=excluded.instance_id,
          account=excluded.account,
          password=excluded.password,
          sp_id=excluded.sp_id,
          max_connections=excluded.max_connections,
          max_tps=excluded.max_tps,
          daily_quota=excluded.daily_quota,
          allowed_ips_json=excluded.allowed_ips_json,
          sgip_callback_host=excluded.sgip_callback_host,
          sgip_callback_port=excluded.sgip_callback_port,
          enabled=excluded.enabled,
          description=excluded.description,
          updated_at=excluded.updated_at`
      )
      .run(
        acc.id,
        acc.instanceId,
        acc.account,
        acc.password,
        acc.spId ?? '',
        Math.max(0, acc.maxConnections || 0),
        Math.max(0, acc.maxTps || 0),
        Math.max(0, acc.dailyQuota || 0),
        JSON.stringify(acc.allowedIps ?? []),
        acc.sgipCallbackHost ?? '',
        acc.sgipCallbackPort ?? 0,
        acc.enabled ? 1 : 0,
        acc.description ?? '',
        acc.createdAt ?? now,
        now
      );
    return this.getStubAccount(acc.id)!;
  }

  deleteStubAccount(id: string): boolean {
    const res = this.db.prepare('DELETE FROM stub_accounts WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapStubRuleRow(r: Record<string, unknown>): StubRule {
    const body = JSON.parse(String(r.rule_json)) as StubRule;
    return {
      ...body,
      id: String(r.id),
      name: String(r.name),
      instanceId: String(r.instance_id),
      priority: Number(r.priority),
      enabled: Number(r.enabled) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listStubRules(): StubRule[] {
    const rows = this.db
      .prepare('SELECT * FROM stub_rules ORDER BY priority ASC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStubRuleRow(r));
  }

  getStubRule(id: string): StubRule | undefined {
    const row = this.db
      .prepare('SELECT * FROM stub_rules WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapStubRuleRow(row) : undefined;
  }

  upsertStubRule(rule: StubRule): StubRule {
    const now = new Date().toISOString();
    const cleanRule: StubRule = {
      ...rule,
      hitCount: undefined,
    };
    this.db
      .prepare(
        `INSERT INTO stub_rules (id, name, instance_id, priority, enabled, rule_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           instance_id=excluded.instance_id,
           priority=excluded.priority,
           enabled=excluded.enabled,
           rule_json=excluded.rule_json,
           updated_at=excluded.updated_at`
      )
      .run(
        rule.id,
        rule.name,
        rule.instanceId || '*',
        Math.floor(rule.priority ?? 100),
        rule.enabled ? 1 : 0,
        JSON.stringify(cleanRule),
        rule.createdAt ?? now,
        now
      );
    return this.getStubRule(rule.id)!;
  }

  deleteStubRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM stub_rules WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  upsertStubTelemetryRollup(pt: StubTelemetryRollupPoint): void {
    this.db
      .prepare(
        `INSERT INTO stub_telemetry_rollups (
          ts_minute, timestamp, total_received, total_failed, total_throttled,
          total_dropped, total_backpressure, delta_received, delta_failed,
          delta_throttled, delta_dropped, delta_reports, peak_inbound_tps,
          avg_inbound_tps, avg_report_tps, avg_report_resp_ms, p95_report_resp_ms,
          max_report_resp_ms, active_sessions, by_carrier_json, by_account_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ts_minute) DO UPDATE SET
          timestamp=excluded.timestamp,
          total_received=excluded.total_received,
          total_failed=excluded.total_failed,
          total_throttled=excluded.total_throttled,
          total_dropped=excluded.total_dropped,
          total_backpressure=excluded.total_backpressure,
          delta_received=MAX(stub_telemetry_rollups.delta_received, excluded.delta_received),
          delta_failed=MAX(stub_telemetry_rollups.delta_failed, excluded.delta_failed),
          delta_throttled=MAX(stub_telemetry_rollups.delta_throttled, excluded.delta_throttled),
          delta_dropped=MAX(stub_telemetry_rollups.delta_dropped, excluded.delta_dropped),
          delta_reports=MAX(stub_telemetry_rollups.delta_reports, excluded.delta_reports),
          peak_inbound_tps=MAX(stub_telemetry_rollups.peak_inbound_tps, excluded.peak_inbound_tps),
          avg_inbound_tps=excluded.avg_inbound_tps,
          avg_report_tps=excluded.avg_report_tps,
          avg_report_resp_ms=CASE WHEN excluded.avg_report_resp_ms > 0 THEN excluded.avg_report_resp_ms ELSE stub_telemetry_rollups.avg_report_resp_ms END,
          p95_report_resp_ms=MAX(stub_telemetry_rollups.p95_report_resp_ms, excluded.p95_report_resp_ms),
          max_report_resp_ms=MAX(stub_telemetry_rollups.max_report_resp_ms, excluded.max_report_resp_ms),
          active_sessions=excluded.active_sessions,
          by_carrier_json=excluded.by_carrier_json,
          by_account_json=excluded.by_account_json`
      )
      .run(
        pt.tsMinute,
        pt.timestamp,
        pt.totalReceived,
        pt.totalFailed,
        pt.totalThrottled,
        pt.totalDropped,
        pt.totalBackpressure,
        pt.deltaReceived ?? 0,
        pt.deltaFailed ?? 0,
        pt.deltaThrottled ?? 0,
        pt.deltaDropped ?? 0,
        pt.deltaReports ?? 0,
        pt.peakInboundTps,
        pt.avgInboundTps,
        pt.avgReportTps,
        pt.avgReportRespMs ?? 0,
        pt.p95ReportRespMs ?? 0,
        pt.maxReportRespMs ?? 0,
        pt.activeSessions,
        JSON.stringify(pt.byCarrier ?? {}),
        JSON.stringify(pt.byAccount ?? {})
      );
  }

  queryStubTelemetryRollups(
    rangeHours: number,
    options?: { from?: string; to?: string }
  ): StubTelemetryRollupPoint[] {
    const clampedHours = Math.max(1, Math.min(365 * 24, Math.round(rangeHours || 24)));
    const nowMinute = Math.floor(Date.now() / 60_000);
    let minMinute = nowMinute - clampedHours * 60;
    let maxMinute = nowMinute + 1;
    if (options?.from) {
      const parsed = Date.parse(options.from);
      if (Number.isFinite(parsed)) minMinute = Math.floor(parsed / 60_000);
    }
    if (options?.to) {
      const parsed = Date.parse(options.to);
      if (Number.isFinite(parsed)) maxMinute = Math.ceil(parsed / 60_000);
    }
    const spanHours = Math.max(1, (maxMinute - minMinute) / 60);
    const rows = this.db
      .prepare(
        `SELECT * FROM stub_telemetry_rollups
         WHERE ts_minute >= ? AND ts_minute <= ?
         ORDER BY ts_minute ASC`
      )
      .all(minMinute, maxMinute) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const ts = String(r.timestamp);
      const d = new Date(ts);
      const pad = (n: number) => String(n).padStart(2, '0');
      const timeLabel =
        spanHours > 24
          ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
          : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      let byCarrier: StubTelemetryRollupPoint['byCarrier'] = {};
      let byAccount: StubTelemetryRollupPoint['byAccount'] = {};
      try {
        byCarrier = JSON.parse(String(r.by_carrier_json ?? '{}'));
      } catch {
        byCarrier = {};
      }
      try {
        byAccount = JSON.parse(String(r.by_account_json ?? '{}'));
      } catch {
        byAccount = {};
      }
      return {
        tsMinute: Number(r.ts_minute),
        timestamp: ts,
        timeLabel,
        totalReceived: Number(r.total_received ?? 0),
        totalFailed: Number(r.total_failed ?? 0),
        totalThrottled: Number(r.total_throttled ?? 0),
        totalDropped: Number(r.total_dropped ?? 0),
        totalBackpressure: Number(r.total_backpressure ?? 0),
        deltaReceived: Number(r.delta_received ?? 0),
        deltaFailed: Number(r.delta_failed ?? 0),
        deltaThrottled: Number(r.delta_throttled ?? 0),
        deltaDropped: Number(r.delta_dropped ?? 0),
        deltaReports: Number(r.delta_reports ?? 0),
        peakInboundTps: Number(r.peak_inbound_tps ?? 0),
        avgInboundTps: Number(r.avg_inbound_tps ?? 0),
        avgReportTps: Number(r.avg_report_tps ?? 0),
        avgReportRespMs: Number(r.avg_report_resp_ms ?? 0),
        p95ReportRespMs: Number(r.p95_report_resp_ms ?? 0),
        maxReportRespMs: Number(r.max_report_resp_ms ?? 0),
        activeSessions: Number(r.active_sessions ?? 0),
        byCarrier,
        byAccount,
      };
    });
  }

  getStubRetentionConfig(): StubRetentionConfig {
    const row = this.db
      .prepare('SELECT value_json FROM kv_settings WHERE key = ?')
      .get('stub_retention_config') as { value_json?: string } | undefined;
    const defaults: StubRetentionConfig = {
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
    if (!row?.value_json) return defaults;
    try {
      return { ...defaults, ...JSON.parse(row.value_json) };
    } catch {
      return defaults;
    }
  }

  saveStubRetentionConfig(cfg: StubRetentionConfig): StubRetentionConfig {
    const clamped: StubRetentionConfig = {
      rollupRetentionDays: Math.max(1, Math.min(365, Math.round(cfg.rollupRetentionDays || 30))),
      inboxRetentionDays: Math.max(1, Math.min(365, Math.round(cfg.inboxRetentionDays || 14))),
      inboxMaxRows: Math.max(500, Math.min(500000, Math.round(cfg.inboxMaxRows || 50000))),
      moRetentionDays: Math.max(1, Math.min(365, Math.round(cfg.moRetentionDays || 14))),
      moMaxRows: Math.max(500, Math.min(200000, Math.round(cfg.moMaxRows || 20000))),
      eventRetentionDays: Math.max(1, Math.min(365, Math.round(cfg.eventRetentionDays || 30))),
      eventMaxRows: Math.max(500, Math.min(500000, Math.round(cfg.eventMaxRows || 50000))),
      archiveRetentionDays: Math.max(7, Math.min(3650, Math.round(cfg.archiveRetentionDays || 90))),
      autoArchiveOnReset: Boolean(cfg.autoArchiveOnReset),
      autoArchiveOnShutdown: Boolean(cfg.autoArchiveOnShutdown),
    };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO kv_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`
      )
      .run('stub_retention_config', JSON.stringify(clamped), now);
    return this.getStubRetentionConfig();
  }

  upsertStubInboxBatch(items: MockInboxItem[]): void {
    if (items.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO stub_inbox_records (
        id, protocol, phone, sp_id, msg_id, is_long_sms, ref_num,
        total_parts, received_parts, completed, msg_fmt, encoding_name,
        text, segments_json, received_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        received_parts=excluded.received_parts,
        completed=excluded.completed,
        text=excluded.text,
        segments_json=excluded.segments_json,
        updated_at=excluded.updated_at`
    );
    this.db.exec('BEGIN');
    try {
      for (const item of items) {
        stmt.run(
          item.id,
          item.protocol,
          item.phone,
          item.spId,
          item.msgId,
          item.isLongSms ? 1 : 0,
          item.refNum,
          item.totalParts,
          item.receivedParts,
          item.completed ? 1 : 0,
          item.msgFmt,
          item.encodingName,
          item.text,
          JSON.stringify(item.segments ?? []),
          item.receivedAt,
          item.updatedAt
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  queryStubInbox(params?: {
    protocol?: string;
    phone?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): PaginatedResult<MockInboxItem> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (params?.protocol && params.protocol !== 'all') {
      where.push('protocol = ?');
      args.push(params.protocol);
    }
    if (params?.phone?.trim()) {
      where.push('phone LIKE ?');
      args.push(`%${params.phone.trim()}%`);
    }
    if (params?.keyword?.trim()) {
      const kw = `%${params.keyword.trim()}%`;
      where.push('(text LIKE ? OR sp_id LIKE ? OR msg_id LIKE ?)');
      args.push(kw, kw, kw);
    }
    if (params?.from?.trim()) {
      where.push('updated_at >= ?');
      args.push(params.from.trim());
    }
    if (params?.to?.trim()) {
      where.push('updated_at <= ?');
      args.push(params.to.trim());
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(2000, Math.floor(params?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(params?.offset ?? 0));

    const total = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM stub_inbox_records ${whereSql}`)
          .get(...args) as { cnt?: number }
      )?.cnt ?? 0
    );

    const rows = this.db
      .prepare(
        `SELECT * FROM stub_inbox_records ${whereSql}
         ORDER BY updated_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset) as Array<Record<string, unknown>>;

    const items: MockInboxItem[] = rows.map((r) => {
      let segments: MockInboxItem['segments'] = [];
      try {
        segments = JSON.parse(String(r.segments_json ?? '[]'));
      } catch {
        segments = [];
      }
      return {
        id: String(r.id),
        protocol: String(r.protocol) as ProtocolType,
        phone: String(r.phone),
        spId: String(r.sp_id ?? ''),
        msgId: String(r.msg_id ?? ''),
        isLongSms: Number(r.is_long_sms) === 1,
        refNum: Number(r.ref_num ?? 0),
        totalParts: Number(r.total_parts ?? 1),
        receivedParts: Number(r.received_parts ?? 1),
        completed: Number(r.completed ?? 1) === 1,
        msgFmt: Number(r.msg_fmt ?? 0),
        encodingName: String(r.encoding_name ?? ''),
        text: String(r.text ?? ''),
        segments,
        receivedAt: String(r.received_at),
        updatedAt: String(r.updated_at),
      };
    });

    return { items, total, limit, offset };
  }

  deleteStubInboxRecords(beforeIso?: string): number {
    if (beforeIso) {
      const res = this.db
        .prepare('DELETE FROM stub_inbox_records WHERE updated_at < ?')
        .run(beforeIso);
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare('DELETE FROM stub_inbox_records').run();
    return Number(res.changes ?? 0);
  }

  upsertStubMoBatch(items: StubMoRecord[]): void {
    if (items.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO stub_mo_records (
        id, direction, protocol, instance_id, channel_id, account,
        src_phone, dest_id, msg_id, msg_fmt, is_long_sms, text, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        text=excluded.text,
        received_at=excluded.received_at`
    );
    this.db.exec('BEGIN');
    try {
      for (const item of items) {
        stmt.run(
          item.id,
          item.direction ?? 'client_recv',
          item.protocol,
          item.instanceId ?? '',
          item.channelId ?? '',
          item.account ?? '',
          item.srcPhone,
          item.destId ?? '',
          item.msgId ?? '',
          item.msgFmt ?? 0,
          item.isLongSms ? 1 : 0,
          item.text ?? '',
          item.receivedAt
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  queryStubMo(params?: {
    protocol?: string;
    direction?: string;
    phone?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): PaginatedResult<StubMoRecord> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (params?.protocol && params.protocol !== 'all') {
      where.push('protocol = ?');
      args.push(params.protocol);
    }
    if (params?.direction && params.direction !== 'all') {
      where.push('direction = ?');
      args.push(params.direction);
    }
    if (params?.phone?.trim()) {
      where.push('(src_phone LIKE ? OR dest_id LIKE ?)');
      const p = `%${params.phone.trim()}%`;
      args.push(p, p);
    }
    if (params?.keyword?.trim()) {
      const kw = `%${params.keyword.trim()}%`;
      where.push('(text LIKE ? OR account LIKE ? OR msg_id LIKE ?)');
      args.push(kw, kw, kw);
    }
    if (params?.from?.trim()) {
      where.push('received_at >= ?');
      args.push(params.from.trim());
    }
    if (params?.to?.trim()) {
      where.push('received_at <= ?');
      args.push(params.to.trim());
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(2000, Math.floor(params?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(params?.offset ?? 0));

    const total = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM stub_mo_records ${whereSql}`)
          .get(...args) as { cnt?: number }
      )?.cnt ?? 0
    );

    const rows = this.db
      .prepare(
        `SELECT * FROM stub_mo_records ${whereSql}
         ORDER BY received_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset) as Array<Record<string, unknown>>;

    const items: StubMoRecord[] = rows.map((r) => ({
      id: String(r.id),
      direction: String(r.direction) === 'stub_push' ? 'stub_push' : 'client_recv',
      protocol: String(r.protocol) as ProtocolType,
      instanceId: String(r.instance_id ?? '') || undefined,
      channelId: String(r.channel_id ?? '') || undefined,
      account: String(r.account ?? '') || undefined,
      srcPhone: String(r.src_phone),
      destId: String(r.dest_id ?? ''),
      msgId: String(r.msg_id ?? ''),
      msgFmt: Number(r.msg_fmt ?? 0),
      isLongSms: Number(r.is_long_sms) === 1,
      text: String(r.text ?? ''),
      receivedAt: String(r.received_at),
    }));

    return { items, total, limit, offset };
  }

  deleteStubMoRecords(beforeIso?: string): number {
    if (beforeIso) {
      const res = this.db
        .prepare('DELETE FROM stub_mo_records WHERE received_at < ?')
        .run(beforeIso);
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare('DELETE FROM stub_mo_records').run();
    return Number(res.changes ?? 0);
  }

  appendStubEventsBatch(events: Array<Omit<StubEventRecord, 'id'>>): void {
    if (events.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO stub_events (
        event_type, instance_id, protocol, account, session_id,
        remote_ip, summary, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec('BEGIN');
    try {
      for (const ev of events) {
        stmt.run(
          ev.eventType,
          ev.instanceId ?? '',
          ev.protocol ?? '',
          ev.account ?? '',
          ev.sessionId ?? '',
          ev.remoteIp ?? '',
          ev.summary ?? '',
          JSON.stringify(ev.detail ?? {}),
          ev.createdAt || new Date().toISOString()
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  queryStubEvents(params?: {
    eventType?: string;
    protocol?: string;
    account?: string;
    keyword?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): PaginatedResult<StubEventRecord> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (params?.eventType && params.eventType !== 'all') {
      where.push('event_type = ?');
      args.push(params.eventType);
    }
    if (params?.protocol && params.protocol !== 'all') {
      where.push('protocol = ?');
      args.push(params.protocol);
    }
    if (params?.account?.trim()) {
      where.push('account LIKE ?');
      args.push(`%${params.account.trim()}%`);
    }
    if (params?.keyword?.trim()) {
      const kw = `%${params.keyword.trim()}%`;
      where.push('(summary LIKE ? OR remote_ip LIKE ? OR session_id LIKE ? OR detail_json LIKE ?)');
      args.push(kw, kw, kw, kw);
    }
    if (params?.from?.trim()) {
      where.push('created_at >= ?');
      args.push(params.from.trim());
    }
    if (params?.to?.trim()) {
      where.push('created_at <= ?');
      args.push(params.to.trim());
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(2000, Math.floor(params?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(params?.offset ?? 0));

    const total = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM stub_events ${whereSql}`)
          .get(...args) as { cnt?: number }
      )?.cnt ?? 0
    );

    const rows = this.db
      .prepare(
        `SELECT * FROM stub_events ${whereSql}
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset) as Array<Record<string, unknown>>;

    const items: StubEventRecord[] = rows.map((r) => {
      let detail: Record<string, unknown> = {};
      try {
        detail = JSON.parse(String(r.detail_json ?? '{}'));
      } catch {
        detail = {};
      }
      return {
        id: Number(r.id),
        eventType: String(r.event_type) as StubEventType,
        instanceId: String(r.instance_id ?? ''),
        protocol: String(r.protocol ?? ''),
        account: String(r.account ?? ''),
        sessionId: String(r.session_id ?? ''),
        remoteIp: String(r.remote_ip ?? ''),
        summary: String(r.summary ?? ''),
        detail,
        createdAt: String(r.created_at),
      };
    });

    return { items, total, limit, offset };
  }

  insertStubArchive(detail: StubArchiveDetail): StubArchiveRecord {
    this.db
      .prepare(
        `INSERT INTO stub_archives (
          id, name, trigger, note, period_start, period_end,
          total_received, total_accepted, total_failed, total_reports_sent,
          total_throttled, total_dropped, peak_inbound_tps, accept_rate_pct,
          active_sessions, snapshot_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        detail.id,
        detail.name,
        detail.trigger,
        detail.note ?? '',
        detail.periodStart,
        detail.periodEnd,
        detail.totalReceived,
        detail.totalAccepted,
        detail.totalFailed,
        detail.totalReportsSent,
        detail.totalThrottled,
        detail.totalDropped,
        detail.peakInboundTps,
        detail.acceptRatePct,
        detail.activeSessions,
        JSON.stringify(detail.snapshot),
        detail.createdAt
      );
    const { snapshot: _omit, ...rec } = detail;
    return rec;
  }

  listStubArchives(limit = 100): StubArchiveRecord[] {
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, name, trigger, note, period_start, period_end,
                total_received, total_accepted, total_failed, total_reports_sent,
                total_throttled, total_dropped, peak_inbound_tps, accept_rate_pct,
                active_sessions, created_at
         FROM stub_archives
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(lim) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      trigger:
        r.trigger === 'auto_reset' || r.trigger === 'auto_shutdown'
          ? r.trigger
          : 'manual',
      note: String(r.note ?? ''),
      periodStart: String(r.period_start),
      periodEnd: String(r.period_end),
      totalReceived: Number(r.total_received ?? 0),
      totalAccepted: Number(r.total_accepted ?? 0),
      totalFailed: Number(r.total_failed ?? 0),
      totalReportsSent: Number(r.total_reports_sent ?? 0),
      totalThrottled: Number(r.total_throttled ?? 0),
      totalDropped: Number(r.total_dropped ?? 0),
      peakInboundTps: Number(r.peak_inbound_tps ?? 0),
      acceptRatePct: Number(r.accept_rate_pct ?? 100),
      activeSessions: Number(r.active_sessions ?? 0),
      createdAt: String(r.created_at),
    }));
  }

  getStubArchiveDetail(id: string): StubArchiveDetail | null {
    const r = this.db
      .prepare('SELECT * FROM stub_archives WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    let snapshot: StubTelemetrySnapshot;
    try {
      snapshot = JSON.parse(String(r.snapshot_json)) as StubTelemetrySnapshot;
    } catch {
      return null;
    }
    return {
      id: String(r.id),
      name: String(r.name),
      trigger:
        r.trigger === 'auto_reset' || r.trigger === 'auto_shutdown'
          ? r.trigger
          : 'manual',
      note: String(r.note ?? ''),
      periodStart: String(r.period_start),
      periodEnd: String(r.period_end),
      totalReceived: Number(r.total_received ?? 0),
      totalAccepted: Number(r.total_accepted ?? 0),
      totalFailed: Number(r.total_failed ?? 0),
      totalReportsSent: Number(r.total_reports_sent ?? 0),
      totalThrottled: Number(r.total_throttled ?? 0),
      totalDropped: Number(r.total_dropped ?? 0),
      peakInboundTps: Number(r.peak_inbound_tps ?? 0),
      acceptRatePct: Number(r.accept_rate_pct ?? 100),
      activeSessions: Number(r.active_sessions ?? 0),
      createdAt: String(r.created_at),
      snapshot,
    };
  }

  deleteStubArchive(id: string): boolean {
    const res = this.db.prepare('DELETE FROM stub_archives WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  getStubStorageStats(): StubStorageStats {
    const countOf = (table: string) =>
      Number((this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number })?.cnt ?? 0);
    const oldestOf = (table: string, col: string) =>
      (this.db.prepare(`SELECT MIN(${col}) AS m FROM ${table}`).get() as { m?: string | null })?.m ??
      undefined;
    let dbSizeBytes = 0;
    if (this.dbFilePath !== ':memory:') {
      try {
        dbSizeBytes = fs.statSync(this.dbFilePath).size;
      } catch {
        dbSizeBytes = 0;
      }
    }
    return {
      inboxCount: countOf('stub_inbox_records'),
      moCount: countOf('stub_mo_records'),
      eventCount: countOf('stub_events'),
      rollupCount: countOf('stub_telemetry_rollups'),
      archiveCount: countOf('stub_archives'),
      dbSizeBytes,
      oldestInboxAt: oldestOf('stub_inbox_records', 'updated_at'),
      oldestRollupAt: oldestOf('stub_telemetry_rollups', 'timestamp'),
      oldestEventAt: oldestOf('stub_events', 'created_at'),
    };
  }

  pruneStubData(cfgOverride?: StubRetentionConfig): {
    inboxDeleted: number;
    moDeleted: number;
    eventsDeleted: number;
    rollupsDeleted: number;
    archivesDeleted: number;
  } {
    const cfg = cfgOverride ?? this.getStubRetentionConfig();
    const nowMs = Date.now();
    const isoDaysAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

    let inboxDeleted = Number(
      this.db
        .prepare('DELETE FROM stub_inbox_records WHERE updated_at < ?')
        .run(isoDaysAgo(cfg.inboxRetentionDays)).changes ?? 0
    );
    inboxDeleted += Number(
      this.db
        .prepare(
          `DELETE FROM stub_inbox_records WHERE id NOT IN (
             SELECT id FROM stub_inbox_records ORDER BY updated_at DESC LIMIT ?
           )`
        )
        .run(cfg.inboxMaxRows).changes ?? 0
    );

    let moDeleted = Number(
      this.db
        .prepare('DELETE FROM stub_mo_records WHERE received_at < ?')
        .run(isoDaysAgo(cfg.moRetentionDays)).changes ?? 0
    );
    moDeleted += Number(
      this.db
        .prepare(
          `DELETE FROM stub_mo_records WHERE id NOT IN (
             SELECT id FROM stub_mo_records ORDER BY received_at DESC LIMIT ?
           )`
        )
        .run(cfg.moMaxRows).changes ?? 0
    );

    let eventsDeleted = Number(
      this.db
        .prepare('DELETE FROM stub_events WHERE created_at < ?')
        .run(isoDaysAgo(cfg.eventRetentionDays)).changes ?? 0
    );
    eventsDeleted += Number(
      this.db
        .prepare(
          `DELETE FROM stub_events WHERE id NOT IN (
             SELECT id FROM stub_events ORDER BY id DESC LIMIT ?
           )`
        )
        .run(cfg.eventMaxRows).changes ?? 0
    );

    const cutoffMinute = Math.floor(nowMs / 60_000) - cfg.rollupRetentionDays * 24 * 60;
    const rollupsDeleted = Number(
      this.db
        .prepare('DELETE FROM stub_telemetry_rollups WHERE ts_minute < ?')
        .run(cutoffMinute).changes ?? 0
    );

    const archivesDeleted = Number(
      this.db
        .prepare('DELETE FROM stub_archives WHERE created_at < ?')
        .run(isoDaysAgo(cfg.archiveRetentionDays)).changes ?? 0
    );

    return {
      inboxDeleted,
      moDeleted,
      eventsDeleted,
      rollupsDeleted,
      archivesDeleted,
    };
  }

  getStubAlertConfig(): StubAlertConfig {
    const row = this.db
      .prepare('SELECT value_json FROM kv_settings WHERE key = ?')
      .get('stub_alert_config') as { value_json?: string } | undefined;
    const defaults: StubAlertConfig = {
      enabled: false,
      webhookUrl: '',
      cooldownSec: 60,
      maxErrorRatePct: 20,
      maxBackpressureDrops: 100,
      maxThrottlePerMin: 500,
      alertOnSessionDrop: true,
    };
    if (!row?.value_json) return defaults;
    try {
      return { ...defaults, ...JSON.parse(row.value_json) };
    } catch {
      return defaults;
    }
  }

  saveStubAlertConfig(cfg: StubAlertConfig): StubAlertConfig {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO kv_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`
      )
      .run('stub_alert_config', JSON.stringify(cfg), now);
    return this.getStubAlertConfig();
  }

  close(): void {
    for(const fn of this.shutdownHooks) fn();
    this.shutdownHooks.clear();
    if(this.db.isOpen) this.db.close();
  }
}
