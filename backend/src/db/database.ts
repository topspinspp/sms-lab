import fs from 'node:fs';
import path from 'node:path';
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
  type SmsTemplate,
  type StubAccount,
  type StubAlertConfig,
  type StubRule,
  type StubTelemetryRollupPoint,
  type TestRunRecord,
  type TestRunStatus,
} from '@sms-lab/shared';

export class SmsLabDatabase {
  private readonly db: DatabaseSync;

  constructor(dbFilePath?: string) {
    const targetPath =
      dbFilePath ??
      process.env.SMS_LAB_DB_PATH ??
      path.resolve(process.cwd(), 'backend/data/sms-lab.db');

    if (targetPath !== ':memory:') {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    }

    this.db = new DatabaseSync(targetPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.initSchema();
    this.seedDefaults();
  }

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

      CREATE INDEX IF NOT EXISTS idx_run_snapshots_run_id ON run_snapshots(run_id, elapsed_ms);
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
    let extra: { smppSystemType?: string; httpSendPath?: string; httpCallbackUrl?: string } = {};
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
      connections: Math.max(1, Math.min(200, Number(row.connections ?? 2) || 2)),
      enabled: row.enabled === undefined || row.enabled === null ? true : Number(row.enabled) !== 0,
      keepConnected: Number(row.keep_connected ?? 0) === 1,
      heartbeatIntervalMs: Number(row.heartbeat_interval_ms),
      reconnectEnabled: Number(row.reconnect_enabled) === 1,
      isBuiltinMock: Number(row.is_builtin_mock) === 1,
      autoPrefix86: Number(row.auto_prefix_86) === 1,
      extCode: String(row.ext_code ?? ''),
      smppSystemType: extra.smppSystemType || undefined,
      httpSendPath: extra.httpSendPath || undefined,
      httpCallbackUrl: extra.httpCallbackUrl || undefined,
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
        Math.max(1, Math.min(200, Number(ch.connections ?? 2) || 2)),
        ch.enabled === false ? 0 : 1,
        ch.keepConnected ? 1 : 0,
        ch.heartbeatIntervalMs,
        ch.reconnectEnabled ? 1 : 0,
        ch.isBuiltinMock ? 1 : 0,
        ch.autoPrefix86 ? 1 : 0,
        ch.extCode ?? '',
        JSON.stringify({
          smppSystemType: ch.smppSystemType || undefined,
          httpSendPath: ch.httpSendPath || undefined,
          httpCallbackUrl: ch.httpCallbackUrl || undefined,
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
    failedSamples?: FailedSample[]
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

    if (status === 'completed' || status === 'stopped' || status === 'failed') {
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

    const delSnaps = this.db.prepare('DELETE FROM run_snapshots WHERE run_id = ?');
    const delRun = this.db.prepare('DELETE FROM test_runs WHERE id = ?');
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of staleRows) {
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
    return staleRows.length;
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

  appendRunSnapshot(runId: string, snapshot: MetricsSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO run_snapshots (run_id, elapsed_ms, snapshot_json) VALUES (?, ?, ?)`
      )
      .run(runId, Math.round(snapshot.elapsedMs), JSON.stringify(snapshot));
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
          const snap = JSON.parse(last.snapshot_json) as MetricsSnapshot;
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

  listTestRuns(limit = 50): TestRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM test_runs ORDER BY started_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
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
      snapshots: snapRows.map((s) => JSON.parse(s.snapshot_json) as MetricsSnapshot),
    };
  }

  deleteTestRun(id: string): boolean {
    this.db.prepare('DELETE FROM run_snapshots WHERE run_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM test_runs WHERE id = ?').run(id);
    return Number(res.changes) > 0;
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
          total_dropped, total_backpressure, peak_inbound_tps, avg_inbound_tps,
          avg_report_tps, active_sessions, by_carrier_json, by_account_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ts_minute) DO UPDATE SET
          timestamp=excluded.timestamp,
          total_received=excluded.total_received,
          total_failed=excluded.total_failed,
          total_throttled=excluded.total_throttled,
          total_dropped=excluded.total_dropped,
          total_backpressure=excluded.total_backpressure,
          peak_inbound_tps=MAX(stub_telemetry_rollups.peak_inbound_tps, excluded.peak_inbound_tps),
          avg_inbound_tps=excluded.avg_inbound_tps,
          avg_report_tps=excluded.avg_report_tps,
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
        pt.peakInboundTps,
        pt.avgInboundTps,
        pt.avgReportTps,
        pt.activeSessions,
        JSON.stringify(pt.byCarrier ?? {}),
        JSON.stringify(pt.byAccount ?? {})
      );
    const cutoffMinute = pt.tsMinute - 7 * 24 * 60;
    this.db
      .prepare('DELETE FROM stub_telemetry_rollups WHERE ts_minute < ?')
      .run(cutoffMinute);
  }

  queryStubTelemetryRollups(rangeHours: number): StubTelemetryRollupPoint[] {
    const clampedHours = Math.max(1, Math.min(168, Math.round(rangeHours || 24)));
    const nowMinute = Math.floor(Date.now() / 60_000);
    const minMinute = nowMinute - clampedHours * 60;
    const rows = this.db
      .prepare(
        `SELECT * FROM stub_telemetry_rollups
         WHERE ts_minute >= ?
         ORDER BY ts_minute ASC`
      )
      .all(minMinute) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const ts = String(r.timestamp);
      const d = new Date(ts);
      const pad = (n: number) => String(n).padStart(2, '0');
      const timeLabel =
        clampedHours > 24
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
        peakInboundTps: Number(r.peak_inbound_tps ?? 0),
        avgInboundTps: Number(r.avg_inbound_tps ?? 0),
        avgReportTps: Number(r.avg_report_tps ?? 0),
        activeSessions: Number(r.active_sessions ?? 0),
        byCarrier,
        byAccount,
      };
    });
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
    this.db.close();
  }
}
