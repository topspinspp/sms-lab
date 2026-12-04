import crypto from 'node:crypto';
import express, { type Router } from 'express';
import { z } from 'zod';
import type {
  LoadTestPlan,
  ProtocolType,
  StubAccount,
  StubRule,
} from '@sms-lab/shared';
import type { SmsLabDatabase } from '../db/database.js';
import type { ChannelPoolManager } from '../engine/channel-pool.js';
import type { LoadRunner } from '../engine/load-runner.js';
import type { PacketCaptureBuffer } from '../engine/packet-capture.js';
import type { MockManager } from '../mock/mock-manager.js';
import { isSafeRegexPattern } from '../mock/stub-engine.js';
import { prepareSmsSegments } from '../protocols/codec-helper.js';
import {
  exportRunAsCsv,
  exportRunAsHtml,
  exportRunAsJson,
} from './report-exporter.js';

const ProtocolSchema = z.enum(['cmpp2', 'cmpp3', 'sgip12', 'smgp3']);
const EncodingSchema = z.enum(['auto', 'ucs2', 'gbk', 'gb18030', 'ascii']);
const UdhSchema = z.enum(['6byte', '7byte']);

const ChannelSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  protocol: ProtocolSchema,
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  account: z.string().default(''),
  password: z.string().default(''),
  spId: z.string().default('10690000'),
  serviceId: z.string().default('SMSLAB'),
  nodeId: z.number().int().nonnegative().default(3000000001),
  sgipCallbackHost: z.string().default('127.0.0.1'),
  sgipCallbackPort: z.number().int().min(0).max(65535).default(8802),
  windowSize: z.number().int().min(1).max(2048).default(32),
  connections: z.number().int().min(1).max(200).default(2),
  enabled: z.boolean().default(true),
  keepConnected: z.boolean().default(false),
  heartbeatIntervalMs: z.number().int().min(1000).max(120000).default(15000),
  reconnectEnabled: z.boolean().default(true),
  isBuiltinMock: z.boolean().default(false),
  autoPrefix86: z.boolean().default(false),
  extCode: z.string().max(20).default(''),
});

const TemplateSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  category: z.enum([
    'normal',
    'long',
    'emoji',
    'special',
    'rare_cjk',
    'boundary',
    'mixed',
  ]),
  content: z.string().min(1).max(16000),
  encodingMode: EncodingSchema.default('auto'),
  udhMode: UdhSchema.default('6byte'),
  description: z.string().default(''),
});

const LoadTestSchema = z.object({
  name: z.string().default('短信协议压测任务'),
  channelIds: z
    .array(z.string().min(1))
    .min(1)
    .transform((arr) => Array.from(new Set(arr))),
  loadMode: z.enum(['constant', 'step', 'burst', 'fixed_count']).default('constant'),
  targetQps: z.number().min(1).max(100000).default(50),
  stepStartQps: z.number().min(1).default(10),
  stepIncrementQps: z.number().min(1).default(20),
  stepIntervalSec: z.number().min(1).default(10),
  stepMaxQps: z.number().min(1).default(200),
  burstBaseQps: z.number().min(1).default(20),
  burstPeakQps: z.number().min(1).default(200),
  burstCycleSec: z.number().min(2).default(20),
  burstPeakSec: z.number().min(1).default(5),
  totalMessages: z.number().int().min(1).default(1000),
  durationSec: z.number().int().min(1).max(86400).default(20),
  connectionsPerChannel: z.number().int().min(1).max(200).default(2),
  useChannelConnections: z.boolean().default(false),
  channelDispatchMode: z.enum(['equal', 'by_connections', 'weighted']).default('equal'),
  channelWeights: z.record(z.string(), z.number().int().min(1).max(100)).optional(),
  windowSize: z.number().int().min(1).max(2048).default(64),
  encodingMode: EncodingSchema.default('auto'),
  udhMode: UdhSchema.default('6byte'),
  phoneMode: z.enum(['sequence', 'random', 'pool']).default('sequence'),
  phonePrefix: z.string().default('1380013'),
  phonePool: z.array(z.string()).default([]),
  scenarios: z
    .array(
      z.object({
        templateId: z.string(),
        weight: z.number().min(1).default(1),
        customContent: z.string().max(16000).optional(),
      })
    )
    .min(1),
  enableReportTracking: z.boolean().default(true),
  drainTimeoutSec: z.number().min(0).max(30).default(3),
  normalizeCrlf: z.boolean().default(false),
  rateLimitUnit: z.enum(['logical', 'pdu']).default('logical'),
  batchPhonesPerSubmit: z.number().int().min(1).max(100).default(1),
  packetCaptureMode: z.enum(['all', 'sample', 'off']).default('all'),
  packetSampleRate: z.number().int().min(1).max(10000).default(100),
  loadWorkers: z.number().int().min(0).max(16).default(0),
  sla: z
    .object({
      enabled: z.boolean().default(false),
      minSuccessRatePct: z.number().min(0).max(100).default(95),
      maxP99LatencyMs: z.number().min(0).default(500),
      maxConsecutiveFailures: z.number().int().min(0).default(20),
      autoStopOnBreach: z.boolean().default(true),
    })
    .optional(),
  webhookUrl: z
    .string()
    .max(1000)
    .optional()
    .refine(
      (v) => {
        if (!v || !v.trim()) return true;
        try {
          const parsed = new URL(v.trim());
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'Webhook 地址必须是合法的 http:// 或 https:// URL' }
    ),
});

const PlanSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().default(''),
  config: LoadTestSchema,
});

export function createApiRouter(deps: {
  db: SmsLabDatabase;
  mockManager: MockManager;
  packetCapture: PacketCaptureBuffer;
  loadRunner: LoadRunner;
  channelPool?: ChannelPoolManager;
  version?: string;
  mode?: 'full' | 'stub';
  authToken?: string;
}): Router {
  const router = express.Router();
  const expectedToken = (deps.authToken ?? '').trim();

  const extractToken = (req: express.Request): string => {
    const authHeader = String(req.headers.authorization ?? '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const headerToken = req.headers['x-sms-lab-token'];
    if (typeof headerToken === 'string' && headerToken.trim()) {
      return headerToken.trim();
    }
    if (typeof req.query.token === 'string' && req.query.token.trim()) {
      return req.query.token.trim();
    }
    return '';
  };

  const isTokenValid = (provided: string): boolean => {
    if (!expectedToken) return true;
    const a = Buffer.from(provided);
    const b = Buffer.from(expectedToken);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  };

  const trustProxy =
    process.env.SMS_LAB_TRUST_PROXY === '1' || process.env.SMS_LAB_TRUST_PROXY === 'true';

  const getActorIp = (req: express.Request): string => {
    const xff = trustProxy ? req.headers['x-forwarded-for'] : undefined;
    const raw =
      typeof xff === 'string' && xff.trim()
        ? xff.split(',')[0].trim()
        : req.socket.remoteAddress ?? '';
    return raw.replace(/^::ffff:/, '').replace(/[\r\n\t\x00-\x1f]/g, '');
  };

  const recordAudit = (
    req: express.Request,
    action: string,
    target: string,
    detail?: Record<string, unknown>
  ) => {
    const actorIp = getActorIp(req);
    const safeTarget = target.replace(/[\r\n\t\x00-\x1f]/g, '');
    deps.db.appendAuditLog({ action, target: safeTarget, actorIp, detail });
    console.log(
      `[Audit] ${action} target=${safeTarget} ip=${actorIp} detail=${JSON.stringify(detail ?? {})}`
    );
  };

  router.get('/auth/status', (req, res) => {
    const provided = extractToken(req);
    res.json({
      authRequired: expectedToken.length > 0,
      authenticated: isTokenValid(provided),
    });
  });

  // Optional API Token guard (enabled only when SMS_LAB_AUTH_TOKEN is configured)
  if (expectedToken) {
    router.use((req, res, next) => {
      if (req.path === '/health' || req.path === '/auth/status') {
        next();
        return;
      }
      if (!isTokenValid(extractToken(req))) {
        res.status(401).json({
          error: '未授权访问，请先输入访问口令 (SMS_LAB_AUTH_TOKEN)',
          authRequired: true,
        });
        return;
      }
      next();
    });
  }

  router.get('/audit-logs', (req, res) => {
    const limit = Number(req.query.limit ?? 100);
    res.json(deps.db.listAuditLogs(Number.isFinite(limit) ? limit : 100));
  });

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      version: deps.version ?? 'unknown',
      mode: deps.mode ?? 'full',
      timestamp: new Date().toISOString(),
      runningLoadTest: deps.loadRunner.isRunning(),
      mockGateways: deps.mockManager.getStatuses().map((m) => ({
        id: m.id,
        protocol: m.protocol,
        running: m.running,
        host: m.host,
        port: m.port,
      })),
    });
  });

  // Channels CRUD + Persistent Connection Pool + Handshake Test
  router.get('/channels', (_req, res) => {
    res.json(deps.db.listChannels());
  });

  router.get('/channels/pool-status', (_req, res) => {
    res.json(deps.channelPool?.getStatuses() ?? []);
  });

  router.post('/channels', (req, res) => {
    const parsed = ChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const id = parsed.data.id ?? `ch-${crypto.randomBytes(4).toString('hex')}`;
    if (parsed.data.id && deps.db.getChannel(parsed.data.id)) {
      res.status(409).json({ error: `通道 ID "${parsed.data.id}" 已存在` });
      return;
    }
    const saved = deps.db.upsertChannel({ ...parsed.data, id, isBuiltinMock: false });
    if (saved.enabled !== false && saved.keepConnected) {
      void deps.channelPool?.syncChannel(saved).catch(() => {});
    }
    res.status(201).json(saved);
  });

  router.put('/channels/:id', async (req, res) => {
    const existing = deps.db.getChannel(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const parsed = ChannelSchema.safeParse({
      ...req.body,
      id: req.params.id,
      enabled: req.body?.enabled ?? existing.enabled ?? true,
      connections: req.body?.connections ?? existing.connections ?? 2,
      keepConnected: req.body?.keepConnected ?? existing.keepConnected ?? false,
    });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const saved = deps.db.upsertChannel({
      ...parsed.data,
      id: req.params.id,
      isBuiltinMock: existing.isBuiltinMock,
      createdAt: existing.createdAt,
    });
    if (saved.enabled === false) {
      const [releaseRes, poolRes] = await Promise.all([
        deps.loadRunner.disconnectChannel(saved.id),
        deps.channelPool?.disconnectChannel(saved.id) ??
          Promise.resolve({ disconnectedCount: 0 }),
      ]);
      if (existing.enabled !== false) {
        recordAudit(req, 'channel.disable', saved.id, {
          name: saved.name,
          via: 'put',
          disconnectedCount: releaseRes.disconnectedCount + poolRes.disconnectedCount,
          stoppedRun: releaseRes.stoppedRun,
        });
      }
    } else {
      if (existing.enabled === false) {
        recordAudit(req, 'channel.enable', saved.id, { name: saved.name, via: 'put' });
      }
      if (!saved.keepConnected) {
        await deps.channelPool?.disconnectChannel(saved.id);
      } else {
        void deps.channelPool?.syncChannel(saved).catch(() => {});
      }
    }
    res.json(saved);
  });

  router.post('/channels/:id/enabled', async (req, res) => {
    const existing = deps.db.getChannel(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const schema = z.object({ enabled: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const saved = deps.db.upsertChannel({
      ...existing,
      enabled: parsed.data.enabled,
    });
    let disconnectedCount = 0;
    let stoppedRun = false;
    if (!parsed.data.enabled) {
      const [releaseRes, poolRes] = await Promise.all([
        deps.loadRunner.disconnectChannel(existing.id),
        deps.channelPool?.disconnectChannel(existing.id) ??
          Promise.resolve({ disconnectedCount: 0 }),
      ]);
      disconnectedCount = releaseRes.disconnectedCount + poolRes.disconnectedCount;
      stoppedRun = releaseRes.stoppedRun;
    } else if (saved.keepConnected) {
      void deps.channelPool?.syncChannel(saved).catch(() => {});
    }
    recordAudit(
      req,
      parsed.data.enabled ? 'channel.enable' : 'channel.disable',
      existing.id,
      { name: existing.name, disconnectedCount, stoppedRun }
    );
    res.json({ channel: saved, disconnectedCount, stoppedRun });
  });

  router.post('/channels/:id/connect', async (req, res) => {
    const existing = deps.db.getChannel(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    if (existing.enabled === false) {
      res.status(400).json({ error: `通道「${existing.name}」已停用，请先启用后再建立常驻连接` });
      return;
    }
    const saved = deps.db.upsertChannel({
      ...existing,
      keepConnected: true,
    });
    const poolStatus = deps.channelPool
      ? await deps.channelPool.connectChannel(saved)
      : undefined;
    recordAudit(req, 'channel.connect', existing.id, {
      name: existing.name,
      targetConnections: saved.connections ?? 2,
      connectedConnections: poolStatus?.connectedConnections ?? 0,
      state: poolStatus?.state ?? 'disconnected',
    });
    res.json({ channel: saved, poolStatus });
  });

  router.post('/channels/:id/disconnect', async (req, res) => {
    const existing = deps.db.getChannel(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const saved = deps.db.upsertChannel({
      ...existing,
      keepConnected: false,
    });
    const releaseRes = deps.channelPool
      ? await deps.channelPool.disconnectChannel(existing.id)
      : { disconnectedCount: 0, poolStatus: undefined };
    recordAudit(req, 'channel.disconnect', existing.id, {
      name: existing.name,
      disconnectedCount: releaseRes.disconnectedCount,
    });
    res.json({
      channel: saved,
      disconnectedCount: releaseRes.disconnectedCount,
      poolStatus: releaseRes.poolStatus,
    });
  });

  router.delete('/channels/:id', async (req, res) => {
    const existing = deps.db.getChannel(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    if (existing.isBuiltinMock) {
      res.status(400).json({ error: '内置 Mock 通道不可删除' });
      return;
    }
    await Promise.all([
      deps.loadRunner.disconnectChannel(req.params.id),
      deps.channelPool?.disconnectChannel(req.params.id),
    ]);
    const deleted = deps.db.deleteChannel(req.params.id);
    recordAudit(req, 'channel.delete', existing.id, { name: existing.name });
    res.json({ ok: deleted });
  });

  router.post('/channels/:id/test', async (req, res) => {
    const ch = deps.db.getChannel(req.params.id);
    if (!ch) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    if (ch.enabled === false) {
      res.status(400).json({ error: `通道「${ch.name}」已停用，请先启用后再测试握手` });
      return;
    }
    const result = await deps.loadRunner.testChannelHandshake(ch);
    res.json(result);
  });

  // Templates CRUD
  router.get('/templates', (_req, res) => {
    res.json(deps.db.listTemplates());
  });

  router.post('/templates', (req, res) => {
    const parsed = TemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const id = parsed.data.id ?? `tpl-${crypto.randomBytes(4).toString('hex')}`;
    if (parsed.data.id && deps.db.listTemplates().some((t) => t.id === parsed.data.id)) {
      res.status(409).json({ error: `模板 ID "${parsed.data.id}" 已存在` });
      return;
    }
    const saved = deps.db.upsertTemplate({ ...parsed.data, id, isBuiltin: false });
    res.status(201).json(saved);
  });

  router.put('/templates/:id', (req, res) => {
    const parsed = TemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = deps.db.listTemplates().find((t) => t.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: '模板不存在' });
      return;
    }
    const saved = deps.db.upsertTemplate({
      ...parsed.data,
      id: req.params.id,
      isBuiltin: existing.isBuiltin,
    });
    res.json(saved);
  });

  router.delete('/templates/:id', (req, res) => {
    const existing = deps.db.listTemplates().find((t) => t.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: '模板不存在' });
      return;
    }
    if (existing.isBuiltin) {
      res.status(400).json({ error: '内置场景模板不可删除' });
      return;
    }
    const ok = deps.db.deleteTemplate(req.params.id);
    res.json({ ok });
  });

  // Load Test Plans CRUD
  router.get('/plans', (_req, res) => {
    res.json(deps.db.listPlans());
  });

  router.post('/plans', (req, res) => {
    const parsed = PlanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const now = new Date().toISOString();
    const id = parsed.data.id ?? `plan-${crypto.randomBytes(4).toString('hex')}`;
    const existing = deps.db.getPlan(id);
    const plan: LoadTestPlan = {
      id,
      name: parsed.data.name,
      description: parsed.data.description,
      config: parsed.data.config,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    res.status(201).json(deps.db.upsertPlan(plan));
  });

  router.put('/plans/:id', (req, res) => {
    const parsed = PlanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = deps.db.getPlan(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '压测方案不存在' });
      return;
    }
    const now = new Date().toISOString();
    const plan: LoadTestPlan = {
      id: req.params.id,
      name: parsed.data.name,
      description: parsed.data.description,
      config: parsed.data.config,
      createdAt: existing.createdAt,
      updatedAt: now,
    };
    res.json(deps.db.upsertPlan(plan));
  });

  router.delete('/plans/:id', (req, res) => {
    res.json({ ok: deps.db.deletePlan(req.params.id) });
  });

  // Codec Preview & Single Scenario Send
  router.post('/codec/preview', (req, res) => {
    const schema = z.object({
      content: z.string().max(16000),
      encodingMode: EncodingSchema.default('auto'),
      udhMode: UdhSchema.default('6byte'),
      normalizeCrlf: z.boolean().default(false),
      refNum: z.number().int().min(1).max(65535).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const out = prepareSmsSegments(parsed.data.content, parsed.data);
      res.json(out.preview);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/send-single', async (req, res) => {
    const schema = z.object({
      channelId: z.string().min(1),
      phone: z.string().min(3),
      content: z.string().min(1).max(16000),
      encodingMode: EncodingSchema.default('auto'),
      udhMode: UdhSchema.default('6byte'),
      normalizeCrlf: z.boolean().default(false),
      waitReportMs: z.number().int().min(100).max(10000).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const ch = deps.db.getChannel(parsed.data.channelId);
      if (ch && ch.enabled === false) {
        res.status(400).json({ error: `通道「${ch.name}」已停用，请先启用后再发送` });
        return;
      }
      const result = await deps.loadRunner.sendSingle(parsed.data);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/conformance/run', async (req, res) => {
    const schema = z.object({
      channelId: z.string().min(1),
      phone: z.string().optional(),
      waitReportMs: z.number().int().min(100).max(5000).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const ch = deps.db.getChannel(parsed.data.channelId);
      if (ch && ch.enabled === false) {
        res.status(400).json({ error: `通道「${ch.name}」已停用，请先启用后再验收` });
        return;
      }
      const result = await deps.loadRunner.runConformanceSuite(parsed.data);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Load Tests Control
  router.get('/load-tests/active', (_req, res) => {
    res.json(deps.loadRunner.getActiveState());
  });

  router.get('/load-tests/active/failures', (_req, res) => {
    res.json(deps.loadRunner.getActiveFailures());
  });

  router.post('/load-tests/start', async (req, res) => {
    const parsed = LoadTestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const run = await deps.loadRunner.startRun(parsed.data);
      res.status(201).json(run);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/load-tests/stop', async (_req, res) => {
    await deps.loadRunner.stopRun();
    res.json({ ok: true });
  });

  router.post('/load-tests/qps', (req, res) => {
    const schema = z.object({ targetQps: z.number().min(1).max(100000) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      res.json(deps.loadRunner.updateRunningQps(parsed.data.targetQps));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Historical Test Runs & Export
  router.get('/load-tests', (_req, res) => {
    res.json(deps.db.listTestRuns(50));
  });

  router.get('/load-tests/:id', (req, res) => {
    const detail = deps.db.getTestRunDetail(req.params.id);
    if (!detail) {
      res.status(404).json({ error: '压测报告不存在' });
      return;
    }
    res.json(detail);
  });

  router.delete('/load-tests/:id', (req, res) => {
    res.json({ ok: deps.db.deleteTestRun(req.params.id) });
  });

  router.get('/load-tests/:id/export', (req, res) => {
    const detail = deps.db.getTestRunDetail(req.params.id);
    if (!detail) {
      res.status(404).json({ error: '压测报告不存在' });
      return;
    }
    const format = String(req.query.format ?? 'json').toLowerCase();
    const safeId = req.params.id.replace(/[^a-zA-Z0-9_-]/g, '_');

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="sms-lab-${safeId}.csv"`
      );
      res.send(exportRunAsCsv(detail));
      return;
    }
    if (format === 'html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="sms-lab-${safeId}.html"`
      );
      res.send(exportRunAsHtml(detail));
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="sms-lab-${safeId}.json"`
    );
    res.send(exportRunAsJson(detail));
  });

  // Mock Gateways Control & Inbox
  router.get('/mock', (_req, res) => {
    res.json(deps.mockManager.getStatuses());
  });

  router.post('/mock/:protocol/start', async (req, res) => {
    const parsed = ProtocolSchema.safeParse(req.params.protocol);
    if (!parsed.success) {
      res.status(400).json({ error: '不支持的协议' });
      return;
    }
    try {
      const cfg = await deps.mockManager.startProtocol(parsed.data);
      res.json(cfg);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/mock/:protocol/stop', async (req, res) => {
    const parsed = ProtocolSchema.safeParse(req.params.protocol);
    if (!parsed.success) {
      res.status(400).json({ error: '不支持的协议' });
      return;
    }
    const cfg = await deps.mockManager.stopProtocol(parsed.data);
    res.json(cfg);
  });

  const StubInstancePatchSchema = z.object({
    name: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    authMode: z.enum(['permissive', 'strict']).optional(),
    defaultSecret: z.string().max(64).optional(),
    performanceMode: z.boolean().optional(),
    submitDelayMs: z.number().int().min(0).max(10000).optional(),
    submitDelayJitterMs: z.number().int().min(0).max(5000).optional(),
    slowResponseRate: z.number().min(0).max(1).optional(),
    slowResponseDelayMs: z.number().int().min(0).max(15000).optional(),
    submitFailRate: z.number().min(0).max(1).optional(),
    submitErrorCode: z.number().int().min(0).max(255).optional(),
    reportDelayMs: z.number().int().min(0).max(30000).optional(),
    reportFailRate: z.number().min(0).max(1).optional(),
    reportErrorStat: z.string().max(7).optional(),
    maxTps: z.number().int().min(0).max(1000000).optional(),
    sgipCallbackHost: z.string().optional(),
    sgipCallbackPort: z.number().int().min(0).max(65535).optional(),
    sgipCallbackPoolSize: z.number().int().min(1).max(16).optional(),
    maxWriteBufferBytes: z.number().int().min(0).max(134217728).optional(),
  });

  router.put('/mock/:protocol', async (req, res) => {
    const parsed = ProtocolSchema.safeParse(req.params.protocol);
    if (!parsed.success) {
      res.status(400).json({ error: '不支持的协议' });
      return;
    }
    const bodyParsed = StubInstancePatchSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(400).json({ error: bodyParsed.error.flatten() });
      return;
    }
    try {
      const updated = await deps.mockManager.updateConfig(parsed.data, bodyParsed.data);
      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Carrier Stub Service Management (/api/stub/*)
  router.get('/stub/instances', (_req, res) => {
    res.json(deps.mockManager.getStatuses());
  });

  router.post('/stub/instances', async (req, res) => {
    const schema = z.object({
      id: z.string().min(1).optional(),
      protocol: ProtocolSchema,
      name: z.string().min(1),
      host: z.string().min(1).default('0.0.0.0'),
      port: z.number().int().min(1).max(65535),
      enabled: z.boolean().default(true),
      authMode: z.enum(['permissive', 'strict']).default('permissive'),
      defaultSecret: z.string().max(64).default('mock-secret'),
      performanceMode: z.boolean().default(false),
      submitDelayMs: z.number().int().min(0).max(10000).default(5),
      submitDelayJitterMs: z.number().int().min(0).max(5000).default(0),
      slowResponseRate: z.number().min(0).max(1).default(0),
      slowResponseDelayMs: z.number().int().min(0).max(15000).default(0),
      submitFailRate: z.number().min(0).max(1).default(0),
      submitErrorCode: z.number().int().min(0).max(255).optional(),
      reportDelayMs: z.number().int().min(0).max(30000).default(60),
      reportFailRate: z.number().min(0).max(1).default(0),
      reportErrorStat: z.string().max(7).default('UNDELIV'),
      maxTps: z.number().int().min(0).max(1000000).default(0),
      sgipCallbackHost: z.string().optional(),
      sgipCallbackPort: z.number().int().min(0).max(65535).optional(),
      sgipCallbackPoolSize: z.number().int().min(1).max(16).optional(),
      maxWriteBufferBytes: z.number().int().min(0).max(134217728).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const created = await deps.mockManager.createInstance(parsed.data);
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.put('/stub/instances/:id', async (req, res) => {
    const parsed = StubInstancePatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const updated = await deps.mockManager.updateInstance(req.params.id, parsed.data);
      res.json(updated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes('Unknown') ? 404 : 400).json({ error: msg });
    }
  });

  router.delete('/stub/instances/:id', async (req, res) => {
    try {
      const ok = await deps.mockManager.deleteInstance(req.params.id);
      if (!ok) {
        res.status(404).json({ error: '挡板实例不存在' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/instances/:id/start', async (req, res) => {
    try {
      res.json(await deps.mockManager.startInstance(req.params.id));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/instances/:id/stop', async (req, res) => {
    try {
      res.json(await deps.mockManager.stopInstance(req.params.id));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/instances/:id/reset-stats', (req, res) => {
    deps.mockManager.resetStats(req.params.id);
    res.json({ ok: true });
  });

  router.post('/stub/reset-stats', (_req, res) => {
    deps.mockManager.resetStats();
    res.json({ ok: true });
  });

  router.post('/stub/bind-host', async (req, res) => {
    const schema = z.object({ host: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const targetHost = parsed.data.host.trim();
      const list = await deps.mockManager.setAllBindHost(targetHost);
      recordAudit(req, 'stub.bind_host', 'all', { host: targetHost });
      res.json(list);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/performance-mode', (req, res) => {
    const schema = z.object({ enabled: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    res.json(deps.mockManager.setAllPerformanceMode(parsed.data.enabled));
  });

  router.get('/stub/telemetry', (req, res) => {
    const rawWindow = Number(req.query.windowSec);
    const windowSec = Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : undefined;
    res.json(deps.mockManager.getTelemetry(windowSec));
  });

  const StubAccountSchema = z.object({
    id: z.string().min(1).optional(),
    instanceId: z.string().min(1).default('*'),
    account: z.string().min(1).max(32),
    password: z.string().max(64).default(''),
    spId: z.string().max(32).optional(),
    maxConnections: z.number().int().min(0).max(512).default(0),
    allowedIps: z.array(z.string().min(1)).default([]),
    sgipCallbackHost: z.string().optional(),
    sgipCallbackPort: z.number().int().min(0).max(65535).optional(),
    enabled: z.boolean().default(true),
    description: z.string().max(200).optional(),
  });

  router.get('/stub/accounts', (_req, res) => {
    res.json(deps.mockManager.listAccounts());
  });

  router.post('/stub/accounts', (req, res) => {
    const parsed = StubAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const id = parsed.data.id ?? `acc-${crypto.randomBytes(4).toString('hex')}`;
    const saved = deps.mockManager.upsertAccount({ ...parsed.data, id } as StubAccount);
    res.status(201).json(saved);
  });

  router.put('/stub/accounts/:id', (req, res) => {
    const parsed = StubAccountSchema.safeParse({ ...req.body, id: req.params.id });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = deps.mockManager.listAccounts().find((a) => a.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'SP 账号不存在' });
      return;
    }
    const saved = deps.mockManager.upsertAccount({
      ...parsed.data,
      id: req.params.id,
      createdAt: existing.createdAt,
    } as StubAccount);
    res.json(saved);
  });

  router.delete('/stub/accounts/:id', (req, res) => {
    res.json({ ok: deps.mockManager.deleteAccount(req.params.id) });
  });

  const safePatternField = (maxLen: number) =>
    z
      .string()
      .max(maxLen)
      .refine((v) => isSafeRegexPattern(v), '无效或不安全的正则表达式（禁止嵌套量词、反向引用或超长正则）')
      .optional();

  const StubRuleSchema = z.object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    instanceId: z.string().min(1).default('*'),
    priority: z.number().int().min(1).max(10000).default(100),
    enabled: z.boolean().default(true),
    phonePattern: safePatternField(120),
    contentKeyword: safePatternField(200),
    accountPattern: safePatternField(120),
    submitAction: z.enum(['accept', 'reject', 'timeout']).default('accept'),
    submitErrorCode: z.number().int().min(0).max(255).optional(),
    submitDelayMs: z.number().int().min(0).max(10000).optional(),
    submitDelayJitterMs: z.number().int().min(0).max(5000).optional(),
    reportAction: z.enum(['deliver', 'fail', 'drop']).default('deliver'),
    reportStat: z.string().max(7).optional(),
    reportErrorCode: z.number().int().min(0).max(255).optional(),
    reportDelayMs: z.number().int().min(0).max(30000).optional(),
    reportDelayJitterMs: z.number().int().min(0).max(5000).optional(),
    description: z.string().max(200).optional(),
  });

  router.get('/stub/rules', (_req, res) => {
    res.json(deps.mockManager.listRules());
  });

  router.post('/stub/rules', (req, res) => {
    const parsed = StubRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const id = parsed.data.id ?? `rule-${crypto.randomBytes(4).toString('hex')}`;
    const saved = deps.mockManager.upsertRule({ ...parsed.data, id } as StubRule);
    recordAudit(req, 'stub.rule.create', id, {
      name: saved.name,
      instanceId: saved.instanceId,
      submitAction: saved.submitAction,
    });
    res.status(201).json(saved);
  });

  router.put('/stub/rules/:id', (req, res) => {
    const parsed = StubRuleSchema.safeParse({ ...req.body, id: req.params.id });
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = deps.mockManager.listRules().find((r) => r.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: '挡板规则不存在' });
      return;
    }
    const saved = deps.mockManager.upsertRule({
      ...parsed.data,
      id: req.params.id,
      createdAt: existing.createdAt,
    } as StubRule);
    res.json(saved);
  });

  router.delete('/stub/rules/:id', (req, res) => {
    res.json({ ok: deps.mockManager.deleteRule(req.params.id) });
  });

  router.post('/stub/rules/reset-hits', (_req, res) => {
    deps.mockManager.resetRuleHits();
    res.json({ ok: true });
  });

  router.get('/stub/inbox/search', (req, res) => {
    let protocol: ProtocolType | undefined;
    if (req.query.protocol !== undefined && String(req.query.protocol) !== '') {
      const protoCheck = ProtocolSchema.safeParse(String(req.query.protocol));
      if (!protoCheck.success) {
        res.status(400).json({ error: '不支持的协议参数' });
        return;
      }
      protocol = protoCheck.data;
    }
    const phone = req.query.phone ? String(req.query.phone) : undefined;
    const keyword = req.query.keyword ? String(req.query.keyword) : undefined;
    const limit = parseBoundedLimit(req.query.limit, 100);
    res.json(deps.mockManager.searchInbox({ protocol, phone, keyword, limit }));
  });

  router.get('/mock/inbox', (req, res) => {
    const proto = req.query.protocol as ProtocolType | undefined;
    res.json(deps.mockManager.getInbox(proto));
  });

  router.delete('/mock/inbox', (_req, res) => {
    deps.mockManager.clearInbox();
    res.json({ ok: true });
  });

  router.post('/mock/:protocol/push-mo', async (req, res) => {
    const protoParsed = ProtocolSchema.safeParse(req.params.protocol);
    if (!protoParsed.success) {
      res.status(400).json({ error: '不支持的协议' });
      return;
    }
    const bodySchema = z.object({
      srcPhone: z.string().min(3),
      destId: z.string().min(1).default('10690000'),
      content: z.string().min(1).max(16000),
      encodingMode: EncodingSchema.default('auto'),
      udhMode: UdhSchema.default('6byte'),
    });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const result = await deps.loadRunner.triggerMockMo(protoParsed.data, parsed.data);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/mo-inbox', (req, res) => {
    const proto = req.query.protocol as ProtocolType | undefined;
    res.json(deps.mockManager.getMoInbox(proto));
  });

  router.delete('/mo-inbox', (_req, res) => {
    deps.mockManager.clearMoInbox();
    res.json({ ok: true });
  });

  const parseBoundedLimit = (val: unknown, fallback: number): number => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(500, Math.floor(n)));
  };

  // Packet Capture
  router.get('/packets', (req, res) => {
    let protocol: ProtocolType | undefined;
    if (req.query.protocol !== undefined && String(req.query.protocol) !== '') {
      const protoCheck = ProtocolSchema.safeParse(String(req.query.protocol));
      if (!protoCheck.success) {
        res.status(400).json({ error: '不支持的协议参数' });
        return;
      }
      protocol = protoCheck.data;
    }
    const direction = req.query.direction as 'outbound' | 'inbound' | undefined;
    const source = req.query.source as 'client' | 'mock' | undefined;
    const channelId = req.query.channelId ? String(req.query.channelId) : undefined;
    const channelIds = req.query.channelIds
      ? String(req.query.channelIds)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const command = req.query.command ? String(req.query.command) : undefined;
    const q = req.query.q ? String(req.query.q) : undefined;
    const limit = parseBoundedLimit(req.query.limit, 150);
    res.json(
      deps.packetCapture.query({
        protocol,
        direction,
        source,
        channelId,
        channelIds,
        command,
        q,
        limit,
      })
    );
  });

  router.get('/packets/export', (req, res) => {
    const format = String(req.query.format ?? 'json').toLowerCase() === 'txt' ? 'txt' : 'json';
    let protocol: ProtocolType | undefined;
    if (req.query.protocol !== undefined && String(req.query.protocol) !== '') {
      const protoCheck = ProtocolSchema.safeParse(String(req.query.protocol));
      if (!protoCheck.success) {
        res.status(400).json({ error: '不支持的协议参数' });
        return;
      }
      protocol = protoCheck.data;
    }
    const direction = req.query.direction as 'outbound' | 'inbound' | undefined;
    const source = req.query.source as 'client' | 'mock' | undefined;
    const channelId = req.query.channelId ? String(req.query.channelId) : undefined;
    const channelIds = req.query.channelIds
      ? String(req.query.channelIds)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const command = req.query.command ? String(req.query.command) : undefined;
    const q = req.query.q ? String(req.query.q) : undefined;
    const limit = parseBoundedLimit(req.query.limit, 500);
    const content = deps.packetCapture.exportPackets(format, {
      protocol,
      direction,
      source,
      channelId,
      channelIds,
      command,
      q,
      limit,
    });
    res.setHeader(
      'Content-Type',
      format === 'txt' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="sms-lab-packets.${format}"`
    );
    res.send(content);
  });

  router.delete('/packets', (_req, res) => {
    deps.packetCapture.clear();
    res.json({ ok: true });
  });

  router.use((_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  return router;
}
