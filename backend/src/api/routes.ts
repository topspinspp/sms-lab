import crypto from 'node:crypto';
import express, { type Router } from 'express';
import { z } from 'zod';
import { dispatchTarget, isSmsHttp, isHost, isHttpUrl, isHttpPushUrl, isPhoneNumber, parseCsvText } from '@sms-lab/shared';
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
import type { HttpV3CallbackReceiver } from '../protocols/http-v3/callback-receiver.js';
import {
  diagnoseHttpV3Channel,
  HttpV3Client,
  testHttpV3Idempotency,
} from '../protocols/http-v3/client.js';
import { listHttpV3ErrorCodes } from '../protocols/http-v3/codec.js';
import {
  exportRunAsCsv,
  exportRunAsHtml,
  exportRunAsJson,
} from './report-exporter.js';

const ProtocolSchema = z.enum(['cmpp2', 'cmpp3', 'sgip12', 'smgp3', 'smpp34', 'http_gw', 'http_v3', 'http_plain', 'http_techown']);
const HttpV3SendModeSchema = z.enum(['personality', 'template']);
const HttpV3SignFormatSchema = z.enum(['hex', 'hex_upper', 'base64']);
const HttpV3TimestampFormatSchema = z.enum(['ms13', 'dt14']);
const EncodingSchema = z.enum(['auto', 'ucs2', 'gbk', 'gb18030', 'ascii']);
const UdhSchema = z.enum(['6byte', '7byte']);

function neutralizeCsvCell(val: unknown): string {
  const s = val === undefined || val === null ? '' : String(val);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

const ChannelSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1),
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
  smppSystemType: z.string().max(16).optional(),
  receiptPolicy: z.enum(['latest','first','success','manual']).default('latest'),
  receiptTimeOrder: z.boolean().default(true),
  wireProfile:profile.optional(),
  httpTechownMoHex: z.boolean().optional(),
  httpSendPath: z.string().max(200).optional(),
  httpCallbackUrl: z.string().max(500).optional(),
  httpMoCallbackUrl: z.string().max(500).optional(),
  httpCallbackHost: z.string().max(128).optional(),
  httpCallbackPort: z.number().int().min(0).max(65535).optional(),
  httpV3SendMode: HttpV3SendModeSchema.optional(),
  httpV3TemplateCode: z.string().max(128).optional(),
  httpV3SignName: z.string().max(64).optional(),
  httpV3TemplateParamKey: z.string().max(64).optional(),
  httpV3SignFormat: HttpV3SignFormatSchema.optional(),
  httpBasePath: z.string().max(200).optional(),
  httpAllowInsecureTls: z.boolean().optional(),
  httpV3StrictHeaders: z.boolean().optional(),
  httpV3NoSplitLongSms: z.boolean().optional(),
  httpV3TimestampFormat: HttpV3TimestampFormatSchema.optional(),
  httpV3BizProperties: z.string().max(256).optional(),
  windowSize: z.number().int().min(1).max(2048).default(32),
  connections: z.number().int().min(1).max(2000).default(2),
  enabled: z.boolean().default(true),
  keepConnected: z.boolean().default(false),
  heartbeatIntervalMs: z.number().int().min(1000).max(120000).default(15000),
  reconnectEnabled: z.boolean().default(true),
  isBuiltinMock: z.boolean().default(false),
  autoPrefix86: z.boolean().default(false),
  extCode: z.string().max(20).default(''),
}).superRefine((val, ctx) => {
  if (isSmsHttp(val.protocol)) {
    const invalid = (field: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    if (!isHost(val.host)) invalid('host', '请填写 IP 或域名');
    if (val.httpCallbackHost && !isHost(val.httpCallbackHost)) invalid('httpCallbackHost', '回调主机格式错误');
    if (val.httpSendPath && !/^\/(?!\/)[\w./-]+$/.test(val.httpSendPath)) invalid('httpSendPath', '请填写以 / 开头的接口路径');
    for (const [field, value, limit] of [['account', val.account, 32], ['password', val.password, 64]] as const) {
      if (Buffer.byteLength(value.trim()) < 2 || Buffer.byteLength(value) > limit) invalid(field, field + ' 长度需为 2 到 ' + limit + ' 字节');
    }
    if (val.protocol === 'http_plain' && Buffer.byteLength(val.serviceId) > 32) invalid('serviceId', '产品编号最多 32 字节');
  }
  if (val.protocol !== 'http_v3' && val.connections > 200) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['connections'],
      message: '非 HTTP V3 协议单通道连接数上限为 200',
    });
  }
});

const TemplateSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1),
  category: z.enum([
    'normal',
    'long',
    'emoji',
    'special',
    'rare_cjk',
    'boundary',
    'mixed',
  ]),
  content: z.string().min(1).max(16000).refine((s) => !!s.trim(), '模板正文不能为空'),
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
  executionMode: z.enum(['standard','performance','verification']).optional(),
  acceptReducedRetention: z.boolean().optional(),
  loadMode: z.enum(['constant', 'step', 'burst', 'fixed_count', 'stages']).default('constant'),
  targetQps: z.number().min(1).max(100000).default(50),
  stepStartQps: z.number().min(1).default(10),
  stepIncrementQps: z.number().min(1).default(20),
  stepIntervalSec: z.number().min(1).default(10),
  stepMaxQps: z.number().min(1).default(200),
  burstBaseQps: z.number().min(1).default(20),
  burstPeakQps: z.number().min(1).default(200),
  burstCycleSec: z.number().min(2).default(20),
  burstPeakSec: z.number().min(1).default(5),
  stages: z
    .array(
      z.object({
        durationSec: z.number().min(1).max(86400),
        startQps: z.number().min(1).max(100000),
        endQps: z.number().min(1).max(100000),
        label: z.string().max(60).optional(),
      })
    )
    .max(50)
    .optional(),
  totalMessages: z.number().int().min(1).default(1000),
  durationSec: z.number().int().min(1).max(86400).default(20),
  connectionsPerChannel: z.number().int().min(1).max(2000).default(2),
  useChannelConnections: z.boolean().default(false),
  channelDispatchMode: z.enum(['equal', 'by_connections', 'weighted']).default('equal'),
  channelWeights: z.record(z.string(), z.number().int().min(1).max(100)).optional(),
  windowSize: z.number().int().min(1).max(2048).default(64),
  encodingMode: EncodingSchema.default('auto'),
  udhMode: UdhSchema.default('6byte'),
  phoneMode: z.enum(['sequence', 'random', 'pool', 'csv']).default('sequence'),
  phonePrefix: z.string().default('1380013'),
  phonePool: z.array(z.string()).default([]),
  csvDataPool: z.array(z.record(z.string(), z.string())).max(50000).optional(),
  probeConfig: z
    .object({
      enabled: z.boolean().default(false),
      intervalSec: z.number().min(2).max(600).default(5),
      phone: z.string().max(32).optional(),
      content: z.string().max(1000).optional(),
    })
    .optional(),
  scenarios: z
    .array(
      z.object({
        templateId: z.string(),
        weight: z.number().min(1).default(1),
        customContent: z.string().max(16000).optional(),
        category: z.enum(['batch', 'notify', 'otp', 'other']).optional(),
        batchSize: z.number().int().min(1).max(1000).optional(),
        label: z.string().max(64).optional(),
      })
    )
    .min(1),
  enableReportTracking: z.boolean().default(true),
  drainTimeoutSec: z.number().min(0).max(30).default(3),
  normalizeCrlf: z.boolean().default(false),
  rateLimitUnit: z.enum(['logical', 'pdu', 'sms']).default('logical'),
  batchPhonesPerSubmit: z.number().int().min(1).max(1000).default(1),
  packetCaptureMode: z.enum(['all', 'sample', 'off']).default('all'),
  packetSampleRate: z.number().int().min(1).max(10000).default(100),
  loadWorkers: z.number().int().min(0).max(16).default(0),
  sla: z
    .object({
      enabled: z.boolean().default(false),
      minSuccessRatePct: z.number().min(0).max(100).default(95),
      maxP99LatencyMs: z.number().min(0).default(500),
      maxConsecutiveFailures: z.number().int().min(0).default(20),
      maxPendingReports: z.number().int().min(0).optional(),
      autoStopOnBreach: z.boolean().default(true),
      autoThrottleOnBreach: z.boolean().default(false),
    })
    .optional(),
  webhookUrl: z.string().trim().max(1000).optional().refine(
    (v) => !v || isHttpUrl(v),
    { message: 'Webhook 地址必须是合法的 http:// 或 https:// URL' }
  ),
}).superRefine((v,ctx)=>{
  if(v.executionMode==='performance' && !v.acceptReducedRetention)
    ctx.addIssue({code:'custom',message:'极限性能模式须确认不保留逐条提交明细'});
}).transform(v=>{
  if(v.executionMode==='performance') return {...v,packetCaptureMode:'off' as const};
  if(v.executionMode==='verification') return {...v,enableReportTracking:true,packetCaptureMode:'all' as const};
  return v;
});

const PlanSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().default(''),
  config: LoadTestSchema,
});

import {studio} from '../studio/api.js'
import {profile} from '../studio/wire.js'
export function createApiRouter(deps: {
  monitor?:import('./system.js').SystemMonitor;
  db: SmsLabDatabase;
  mockManager: MockManager;
  packetCapture: PacketCaptureBuffer;
  loadRunner: LoadRunner;
  channelPool?: ChannelPoolManager;
  httpV3CallbackReceiver?: HttpV3CallbackReceiver;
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

  const portal=deps.mode==='stub'?undefined:studio({...deps,parse:v=>LoadTestSchema.parse(v)},isTokenValid,extractToken,!!expectedToken)
  if(portal)router.use('/studio',portal.router)
  router.get('/auth/status', (req, res) => {
    const provided = extractToken(req);
    res.json({
      authRequired: expectedToken.length > 0,
      authenticated: isTokenValid(provided)||!!portal?.lookup(provided),
      ...(portal?.lookup(provided)?{restricted:true}:{})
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

  router.get('/system/performance',async (_req,res)=>{
    const snapshot=deps.monitor?.snapshot();
    if(!snapshot) return res.status(503).json({error:'监控尚未就绪'});
    const adapter=deps.db.storage.adapter;
    const connections=deps.loadRunner.getActiveState({includeSnapshots:false}).runs
      .flatMap(r=>r.latestSnapshot?.channelMetrics??[])
      .reduce((a,c)=>({
        active:a.active+(c.httpActiveSockets??0),idle:a.idle+(c.httpFreeSockets??0),
        queued:a.queued+(c.httpQueuedRequests??0),inFlight:a.inFlight+c.inFlight,
      }),{active:0,idle:0,queued:0,inFlight:0});
    res.json({
      ...snapshot,
      connections,
      workers: [...deps.mockManager.workerLoad(), ...deps.loadRunner.workerLoad()],
      trend: deps.monitor?.trend(Number(_req.query.seconds) || 120),
      instances: deps.mockManager
        .getStatuses()
        .filter((m) => m.protocol === 'http_plain' || m.protocol === 'http_techown')
        .map((m) => ({
          id: m.id,
          name: m.name,
          protocol: m.protocol,
          reliable: !!m.httpReliablePush,
          running: m.running,
        })),
      pushes: await adapter.call(
        'pushOverview',
        typeof _req.query.instance === 'string' ? _req.query.instance : undefined
      ),
    });
  });

  router.post('/system/push/retry',async (req,res)=>{
    const args=z.object({ids:z.array(z.number().int().positive().safe()).min(1).max(100)}).safeParse(req.body);
    if(!args.success) return res.status(400).json({error:'请选择失败任务'});
    const count=await deps.db.storage.adapter.call('retryPush',args.data.ids);
    recordAudit(req,'push.retry','failed',{count});
    res.json({count});
  });
  router.post('/system/push/control',async (req,res)=>{
    const args = z
      .object({
        op: z.enum(['dr', 'mo']),
        instance: z.string().min(1).max(128).optional(),
        inherit: z.boolean().optional(),
        paused: z.boolean(),
        tps: z.number().int().min(0).max(100000),
      })
      .safeParse(req.body);
    if (!args.success) return res.status(400).json({ error: '限速须为 0 至 100000 的整数' });
    const { op, paused, tps, instance, inherit } = args.data;
    if (
      instance &&
      !deps.mockManager
        .getStatuses()
        .some((s) => s.id === instance && ['http_plain', 'http_techown'].includes(s.protocol))
    )
      return res.status(400).json({ error: '无效推送实例' });
    await deps.db.storage.adapter.call('controlPush', op, paused, tps, instance, inherit);
    recordAudit(req, 'push.control', instance || op, { op, paused, tps, inherit });
    res.json({ok:true});
  });

  router.get('/audit-logs', (req, res) => {
    const limit = Number(req.query.limit ?? 100);
    res.json(deps.db.listAuditLogs(Number.isFinite(limit) ? limit : 100));
  });

  router.get('/health', (req, res) => {
    if (expectedToken && !isTokenValid(extractToken(req))) {
      res.json({ ok: true, version: deps.version ?? 'unknown' });
      return;
    }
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
      wireProfile:req.body?.wireProfile??existing.wireProfile,
      receiptPolicy: req.body?.receiptPolicy === undefined ? existing.receiptPolicy : req.body.receiptPolicy,
      receiptTimeOrder: req.body?.receiptTimeOrder === undefined ? existing.receiptTimeOrder : req.body.receiptTimeOrder,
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

  // UI requests carry the destination as reviewed by the operator. This is
  // checked again here so a concurrent edit cannot redirect the same ID.
  const targetSchema = z.array(z.object({
    id: z.string(), host: z.string(), port: z.number(), protocol: ProtocolSchema,
    updatedAt: z.string().optional(), local: z.boolean(),
  }));
  function checkTargets(raw: unknown, ids: string[]) {
    if (raw === undefined) return; // Existing API clients do not send this field.
    const targets = targetSchema.safeParse(raw);
    const mocks = deps.mockManager.getStatuses();
    const valid = targets.success && targets.data.length === ids.length && ids.every((id, i) => {
      const channel = deps.db.getChannel(id);
      if (!channel || channel.enabled === false) return false;
      const actual = dispatchTarget(channel, mocks);
      const expected = targets.data[i];
      return expected.id === id && expected.host === actual.host && expected.port === actual.port &&
        expected.protocol === actual.protocol && expected.updatedAt === actual.updatedAt &&
        expected.local === actual.local;
    });
    if (!valid) throw new Error('目标通道或挡板状态已变化，已取消发送。请刷新后重新核对目标');
  }

  const phoneNumber = z.string().trim().refine(isPhoneNumber, '号码格式不正确');
  router.post('/send-single', async (req, res) => {
    const schema = z.object({
      channelId: z.string().min(1),
      phone: phoneNumber,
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
      checkTargets(req.body.expectedTargets, [parsed.data.channelId]);
      const result = await deps.loadRunner.sendSingle(parsed.data);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/conformance/run', async (req, res) => {
    const schema = z.object({
      channelId: z.string().min(1),
      phone: phoneNumber.optional(),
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
      checkTargets(req.body.expectedTargets, [parsed.data.channelId]);
      const result = await deps.loadRunner.runConformanceSuite(parsed.data);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Load Tests Control
  router.get('/load-tests/active', (req, res) => {
    const runId = typeof req.query.runId === 'string' && req.query.runId ? req.query.runId : undefined;
    res.json(deps.loadRunner.getActiveState({ runId }));
  });

  router.get('/load-tests/active/failures', (req, res) => {
    const runId = typeof req.query.runId === 'string' && req.query.runId ? req.query.runId : undefined;
    res.json(deps.loadRunner.getActiveFailures(runId));
  });

  router.post('/load-tests/start', async (req, res) => {
    const parsed = LoadTestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    if (!parsed.data.useChannelConnections && parsed.data.connectionsPerChannel > 200) {
      const hasNonHttpV3 = parsed.data.channelIds.some((id) => {
        const ch = deps.db.getChannel(id);
        return ch && ch.protocol !== 'http_v3';
      });
      if (hasNonHttpV3) {
        res.status(400).json({
          error:
            '仅 HTTP V3 通道支持超过 200 的每通道并发连接数，非 HTTP V3 协议上限为 200（请降低连接数或勾选“按通道配置”）',
        });
        return;
      }
    }
    try {
      checkTargets(req.body.expectedTargets, parsed.data.channelIds);
      const run = await deps.loadRunner.startRun(parsed.data);
      res.status(201).json(run);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/load-tests/stop', async (req, res) => {
    const runId =
      typeof req.body?.runId === 'string' && req.body.runId.trim()
        ? req.body.runId.trim()
        : undefined;
    await deps.loadRunner.stopRun(runId);
    res.json({ ok: true });
  });

  router.post('/load-tests/qps', (req, res) => {
    const schema = z.object({
      targetQps: z.number().min(1).max(100000),
      runId: z.string().min(1).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      res.json(deps.loadRunner.updateRunningQps(parsed.data.targetQps, parsed.data.runId));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Historical Test Runs & Export
  router.get('/receipts', async (req, res) => {
    const params = z
      .object({
        channelId: z.string().max(128).optional(),
        protocol: ProtocolSchema.optional(),
        categories: z
          .literal('1')
          .transform(() => true)
          .optional(),
        beforeAt: z.string().max(64).optional(),
        beforeId: z.coerce.number().int().positive().safe().optional(),
        messageId: z.string().max(256).optional(),
        phone: z.string().max(32).optional(),
        runId: z.string().max(128).optional(),
        status: z.string().max(64).optional(),
        state: z
          .enum(['unmatched', 'matched', 'late', 'duplicate', 'failed', 'conflict', 'pending', 'corrected'])
          .optional(),
        limit: z.coerce.number().int().min(1).max(200).default(30),
        offset: z.coerce.number().int().min(0).max(100000000).default(0),
      })
      .safeParse(req.query);
    if (!params.success) return res.status(400).json({ error: '回执筛选条件或分页参数不正确' });
    res.json(await deps.db.storage.adapter.call('list',params.data));
  });

  router.get('/receipts/:id/history', async (req, res) => {
    const params = z.object({
      id: z.coerce.number().int().positive().safe(),
      offset: z.coerce.number().int().min(0).max(100000000).default(0),
      limit: z.coerce.number().int().min(1).max(200).default(30),
    }).safeParse({ ...req.query, id: req.params.id });
    if (!params.success) return res.status(400).json({ error: '无效的回执编号或分页参数' });
    const { id, offset, limit } = params.data;
    const history = await deps.db.storage.adapter.call('history',id,offset,limit);
    if (!history) return res.status(404).json({ error: '回执不存在' });
    res.json(history);
  });

  router.post('/receipts/:id/resolve', async (req, res) => {
    const params = z.object({
      id: z.coerce.number().int().positive().safe(),
      eventId: z.number().int().positive().safe(),
      approve: z.boolean(),
    }).safeParse({ ...req.body, id: req.params.id });
    if (!params.success) return res.status(400).json({ error: '无效的回执确认参数' });
    const { id, eventId, approve } = params.data;
    try {
      const result = await deps.db.storage.adapter.call('resolve',id,eventId,approve);
      recordAudit(req, 'receipts.resolve', String(id), { eventId, ...result });
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : '回执确认失败' });
    }
  });

  router.post('/receipts/associate', async (req, res) => {
    const parsed = z.object({
      runId: z.string().min(1).max(128), channelId: z.string().min(1).max(128),
      targets: z.array(z.object({
        id: z.string().trim().min(1).max(256).regex(/^[^,\s]+$/),
        phone: z.string().trim().refine(isPhoneNumber),
      })).min(1).max(30000),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: '请核对任务、通道及消息 ID 和号码清单（每次最多 30000 条）' });
    const { runId, channelId, targets } = parsed.data;
    try {
      const result = await deps.db.storage.adapter.call('importTargets',runId,channelId,targets);
      recordAudit(req, 'receipts.associate', runId, { channelId, ...result });
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : '关联失败' });
    }
  });

  router.get('/load-tests', async (req, res) => {
    const text = z.string().max(160).optional();
    const q = z
      .object({
        id: text,
        search: text,
        channel: text,
        mode: z.enum(['standard', 'verification', 'performance']).optional(),
        protocol: ProtocolSchema.optional(),
        since: z.string().datetime().optional(),
        until: z.string().datetime().optional(),
        offset: z.coerce.number().int().nonnegative().safe().default(0),
        limit: z.coerce.number().int().min(1).max(201).default(50),
      })
      .safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: '任务查询参数错误' });
    res.json(await deps.db.storage.adapter.call('listTestRuns', q.data.limit, q.data));
  });
  router.post('/receipts/resolve-batch', async (req, res) => {
    const id = z.number().int().positive().safe();
    const q = z
      .object({
        items: z
          .array(z.object({ id, eventId: id }))
          .min(1)
          .max(200),
        approve: z.boolean(),
      })
      .safeParse(req.body);
    if (!q.success || new Set(q.data.items.map((i) => i.id)).size !== q.data.items.length)
      return res.status(400).json({ error: '请选择 1 至 200 条不同的候选' });
    const { items, approve } = q.data;
    try {
      const result = await deps.db.storage.adapter.call('resolveBatch', items, approve);
      recordAudit(req, 'receipts.batch', 'pending', {
        approve,
        count: result.length,
        events: items.map((i) => i.eventId),
      });
      res.json({ count: result.length });
    } catch (e) {
      res.status(409).json({ error: (e as Error).message });
    }
  });

  router.get('/load-tests/:id', async (req, res) => {
    const detail = await deps.db.storage.adapter.call('getTestRunDetail',req.params.id);
    if (!detail) {
      res.status(404).json({ error: '压测报告不存在' });
      return;
    }
    res.json(detail);
  });

  router.delete('/load-tests/:id', async (req, res) => {
    const deleted = await deps.db.storage.adapter.call('deleteTestRun',req.params.id);
    if (deleted === 'active') {
      res.status(409).json({ error: '压测仍在运行或等待回执，结束后才能删除报告' });
      return;
    }
    res.json({ ok: deleted });
  });

  router.get('/load-tests/:id/export', async (req, res) => {
    const detail = await deps.db.storage.adapter.call('getTestRunDetail',req.params.id);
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

  const ReportDistributionItemSchema = z.object({
    stat: z.string().min(1).max(10),
    weight: z.number().min(0).max(10000),
    errCode: z.number().int().min(0).max(255).optional(),
  });

  const SegmentFaultActionSchema = z.enum([
    'none',
    'reject',
    'timeout',
    'report_fail',
    'report_drop',
  ]);

  const pushUrl = z.string().max(500).refine(v => !v || isHttpPushUrl(v),
    '请填写可达的推送地址，不能使用 0.0.0.0 或 :: 作为目标地址').optional();
  const smsPushFields = {
    wireProfile:profile.optional(),
    httpReliablePush:z.boolean().optional(),
    httpSmsPushMethod: z.enum(['g', 'p', 'gp']).optional(),
    httpPlainBatchSize: z.number().int().min(0).max(1000).optional(),
    httpPlainPushUser: z.string().max(128).optional(),
    httpPlainPushPassword: z.string().max(128).optional(),
  };
  const isTechownScope = (scope: string) => scope === 'http_techown' ||
    deps.mockManager.getStatuses().some(m => m.id === scope && m.protocol === 'http_techown');
  const stubInstancePatchSchema = (scope: string) => z.object({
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
    submitErrorCode: z.number().int().min(0).max(9999).refine(
      code => code <= 255 || isTechownScope(scope)
    ).optional(),
    reportDelayMs: z.number().int().min(0).max(30000).optional(),
    reportFailRate: z.number().min(0).max(1).optional(),
    reportErrorStat: z.string().max(7).optional(),
    maxTps: z.number().int().min(0).max(1000000).optional(),
    sgipCallbackHost: z.string().optional(),
    sgipCallbackPort: z.number().int().min(0).max(65535).optional(),
    sgipCallbackPoolSize: z.number().int().min(1).max(16).optional(),
    ...smsPushFields,
    httpReportCallbackUrl: pushUrl,
    httpMoCallbackUrl: pushUrl,
    httpV3SignFormat: HttpV3SignFormatSchema.optional(),
    httpV3StrictTimestamp: z.boolean().optional(),
    maxWriteBufferBytes: z.number().int().min(0).max(134217728).optional(),
    serverHeartbeatEnabled: z.boolean().optional(),
    serverHeartbeatIntervalMs: z.number().int().min(3000).max(300000).optional(),
    serverHeartbeatMaxMissed: z.number().int().min(1).max(20).optional(),
    blackholeMode: z.boolean().optional(),
    reportStatDistribution: z.array(ReportDistributionItemSchema).max(20).optional(),
    reportTailDelayPct: z.number().min(0).max(1).optional(),
    reportTailDelayMs: z.number().int().min(0).max(60000).optional(),
    failSegmentIndex: z.number().int().min(0).max(100).optional(),
    failSegmentAction: SegmentFaultActionSchema.optional(),
  });

  router.put('/mock/:protocol', async (req, res) => {
    const parsed = ProtocolSchema.safeParse(req.params.protocol);
    if (!parsed.success) {
      res.status(400).json({ error: '不支持的协议' });
      return;
    }
    const bodyParsed = stubInstancePatchSchema(parsed.data).safeParse(req.body);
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
      submitErrorCode: z.number().int().min(0).max(req.body?.protocol === 'http_techown' ? 9999 : 255).optional(),
      reportDelayMs: z.number().int().min(0).max(30000).default(60),
      reportFailRate: z.number().min(0).max(1).default(0),
      reportErrorStat: z.string().max(7).default('UNDELIV'),
      maxTps: z.number().int().min(0).max(1000000).default(0),
      sgipCallbackHost: z.string().optional(),
      sgipCallbackPort: z.number().int().min(0).max(65535).optional(),
      sgipCallbackPoolSize: z.number().int().min(1).max(16).optional(),
      ...smsPushFields,
      httpReportCallbackUrl: pushUrl,
      httpMoCallbackUrl: pushUrl,
      httpV3SignFormat: HttpV3SignFormatSchema.optional(),
      httpV3StrictTimestamp: z.boolean().optional(),
      maxWriteBufferBytes: z.number().int().min(0).max(134217728).optional(),
      serverHeartbeatEnabled: z.boolean().optional(),
      serverHeartbeatIntervalMs: z.number().int().min(3000).max(300000).optional(),
      serverHeartbeatMaxMissed: z.number().int().min(1).max(20).optional(),
      blackholeMode: z.boolean().optional(),
      reportStatDistribution: z.array(ReportDistributionItemSchema).max(20).optional(),
      reportTailDelayPct: z.number().min(0).max(1).optional(),
      reportTailDelayMs: z.number().int().min(0).max(60000).optional(),
      failSegmentIndex: z.number().int().min(0).max(100).optional(),
      failSegmentAction: SegmentFaultActionSchema.optional(),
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
    const parsed = stubInstancePatchSchema(req.params.id).safeParse(req.body);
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

  // One-click self-test pair for HTTP V3 (creates & starts stub + matching client channel idempotently)
  router.post('/stub/presets/http-v3-pair', async (req, res) => {
    const schema = z.object({
      port: z.number().int().min(1).max(65535).default(8089),
      appKey: z.string().min(1).max(64).default('100001'),
      appSecret: z.string().min(1).max(64).default('mock-secret'),
      sendMode: HttpV3SendModeSchema.default('personality'),
      signFormat: HttpV3SignFormatSchema.default('hex'),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { port, appKey, appSecret, sendMode, signFormat } = parsed.data;
      const stubId = 'mock-http-v3';
      let stub = deps.mockManager.getStatuses().find((s) => s.id === stubId);
      let stubCreated = false;
      if (!stub) {
        stub = await deps.mockManager.createInstance({
          id: stubId,
          protocol: 'http_v3',
          name: '新短信平台 HTTP V3 挡板',
          host: '0.0.0.0',
          port,
          enabled: true,
          authMode: 'permissive',
          defaultSecret: appSecret,
          performanceMode: false,
          submitDelayMs: 5,
          submitDelayJitterMs: 0,
          slowResponseRate: 0,
          slowResponseDelayMs: 0,
          submitFailRate: 0,
          reportDelayMs: 50,
          reportFailRate: 0,
          reportErrorStat: 'UNDELIV',
          maxTps: 0,
          httpV3SignFormat: signFormat,
          httpV3StrictTimestamp: true,
        });
        stubCreated = true;
      } else if (!stub.running) {
        stub = await deps.mockManager.startInstance(stubId);
      }

      const channelId = 'ch-mock-http-v3';
      let channel = deps.db.getChannel(channelId);
      let channelCreated = false;
      if (!channel) {
        channel = deps.db.upsertChannel({
          id: channelId,
          name: '本机 HTTP V3 自测通道',
          protocol: 'http_v3',
          host: '127.0.0.1',
          port: stub.port,
          account: appKey,
          password: appSecret,
          spId: '10690000',
          serviceId: 'SMSV3',
          nodeId: 3000000001,
          sgipCallbackHost: '127.0.0.1',
          sgipCallbackPort: 0,
          windowSize: 64,
          connections: 4,
          enabled: true,
          keepConnected: false,
          heartbeatIntervalMs: 15000,
          reconnectEnabled: true,
          isBuiltinMock: false,
          autoPrefix86: false,
          extCode: '',
          httpV3SendMode: sendMode,
          httpV3TemplateCode: 'SMS_test',
          httpV3TemplateParamKey: 'custmized',
          httpV3SignFormat: signFormat,
        });
        channelCreated = true;
      }

      recordAudit(req, 'stub.preset.http_v3_pair', stubId, {
        port: stub.port,
        stubCreated,
        channelCreated,
      });

      res.status(stubCreated || channelCreated ? 201 : 200).json({
        stub,
        channel,
        stubCreated,
        channelCreated,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Session-level Ops & Chaos Injection
  router.post('/stub/instances/:id/sessions/:sessionId/kick', async (req, res) => {
    const mode = req.body?.mode === 'rst' ? 'rst' : 'graceful';
    try {
      const ok = await deps.mockManager.kickSession(req.params.id, req.params.sessionId, mode);
      recordAudit(req, 'stub.session.kick', `${req.params.id}/${req.params.sessionId}`, { mode, ok });
      res.json({ ok });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/instances/:id/sessions/:sessionId/blackhole', async (req, res) => {
    const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const ok = await deps.mockManager.setSessionBlackhole(
        req.params.id,
        req.params.sessionId,
        parsed.data.enabled
      );
      recordAudit(req, 'stub.session.blackhole', `${req.params.id}/${req.params.sessionId}`, {
        enabled: parsed.data.enabled,
        ok,
      });
      res.json({ ok, enabled: parsed.data.enabled });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/instances/:id/accounts/:account/kick', async (req, res) => {
    const mode = req.body?.mode === 'rst' ? 'rst' : 'graceful';
    try {
      const kickedCount = await deps.mockManager.kickAccount(
        req.params.id,
        req.params.account,
        mode
      );
      recordAudit(req, 'stub.account.kick', `${req.params.id}/${req.params.account}`, {
        mode,
        kickedCount,
      });
      res.json({ ok: true, kickedCount });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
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

  const parseTelemetryHistoryRange = (req: express.Request) => {
    const range = String(req.query.range ?? '').toLowerCase();
    let hours = 24;
    if (range === '6h') hours = 6;
    else if (range === '24h') hours = 24;
    else if (range === '7d') hours = 168;
    else if (range === '30d') hours = 720;
    else if (req.query.hours !== undefined) {
      const h = Number(req.query.hours);
      if (Number.isFinite(h) && h > 0) hours = Math.min(8760, h);
    }
    const from = typeof req.query.from === 'string' && req.query.from.trim() ? req.query.from.trim() : undefined;
    const to = typeof req.query.to === 'string' && req.query.to.trim() ? req.query.to.trim() : undefined;
    return { hours, from, to };
  };

  router.get('/stub/telemetry/history', (req, res) => {
    const { hours, from, to } = parseTelemetryHistoryRange(req);
    res.json(deps.mockManager.getTelemetryHistory(hours, { from, to }));
  });

  router.get('/stub/telemetry/history/export', (req, res) => {
    const { hours, from, to } = parseTelemetryHistoryRange(req);
    const rows = deps.mockManager.getTelemetryHistory(hours, { from, to });
    const format = String(req.query.format ?? 'csv').toLowerCase();
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="stub-telemetry-history.json"');
      res.send(JSON.stringify(rows, null, 2));
      return;
    }
    const header =
      'timestamp,deltaReceived,deltaFailed,deltaThrottled,deltaDropped,deltaReports,peakInboundTps,avgInboundTps,avgReportTps,avgReportRespMs,p95ReportRespMs,maxReportRespMs,activeSessions,totalReceived,totalFailed,totalBackpressure';
    const lines = rows.map((r) =>
      [
        r.timestamp,
        r.deltaReceived ?? 0,
        r.deltaFailed ?? 0,
        r.deltaThrottled ?? 0,
        r.deltaDropped ?? 0,
        r.deltaReports ?? 0,
        r.peakInboundTps,
        r.avgInboundTps,
        r.avgReportTps,
        r.avgReportRespMs ?? 0,
        r.p95ReportRespMs ?? 0,
        r.maxReportRespMs ?? 0,
        r.activeSessions,
        r.totalReceived,
        r.totalFailed,
        r.totalBackpressure,
      ]
        .map((v) => neutralizeCsvCell(v))
        .join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stub-telemetry-history.csv"');
    res.send(`\uFEFF${[header, ...lines].join('\n')}\n`);
  });

  // Stub Archives (Snapshots for Traceability)
  router.get('/stub/archives', (req, res) => {
    const limit = parseBoundedLimit(req.query.limit, 100);
    res.json(deps.mockManager.listArchives(limit));
  });

  router.post('/stub/archives', (req, res) => {
    const schema = z.object({
      name: z.string().max(120).optional(),
      note: z.string().max(500).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const rec = deps.mockManager.archiveSnapshot({
      name: parsed.data.name,
      note: parsed.data.note,
      trigger: 'manual',
    });
    if (!rec) {
      res.status(500).json({ error: '归档失败：数据库未初始化' });
      return;
    }
    recordAudit(req, 'stub.archive.create', rec.id, { name: rec.name });
    res.status(201).json(rec);
  });

  router.get('/stub/archives/:id', (req, res) => {
    const detail = deps.mockManager.getArchiveDetail(req.params.id);
    if (!detail) {
      res.status(404).json({ error: '未找到指定挡板归档记录' });
      return;
    }
    res.json(detail);
  });

  router.get('/stub/archives/:id/export', (req, res) => {
    const detail = deps.mockManager.getArchiveDetail(req.params.id);
    if (!detail) {
      res.status(404).json({ error: '未找到指定挡板归档记录' });
      return;
    }
    const format = String(req.query.format ?? 'json').toLowerCase();
    const safeId = detail.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (format === 'csv') {
      const header =
        'section,key,label,received,accepted,failed,throttled,dropped,reportsSent,peakInboundTps,acceptRatePct,activeSessions';
      const lines: string[] = [
        [
          'summary',
          detail.id,
          detail.name,
          detail.totalReceived,
          detail.totalAccepted,
          detail.totalFailed,
          detail.totalThrottled,
          detail.totalDropped,
          detail.totalReportsSent,
          detail.peakInboundTps,
          detail.acceptRatePct,
          detail.activeSessions,
        ]
          .map((v) => neutralizeCsvCell(v))
          .join(','),
      ];
      for (const c of detail.snapshot.carriers ?? []) {
        lines.push(
          [
            'carrier',
            c.carrier,
            c.label,
            c.totalReceived,
            c.totalAccepted,
            c.totalFailed,
            c.totalThrottled,
            c.totalDropped,
            c.totalReportsSent,
            c.peakInboundTps,
            c.acceptRatePct,
            c.activeSessions,
          ]
            .map((v) => neutralizeCsvCell(v))
            .join(',')
        );
      }
      for (const a of detail.snapshot.byAccount ?? []) {
        lines.push(
          [
            'account',
            a.account,
            (a.instances ?? []).join('/'),
            a.received,
            a.accepted,
            a.failed,
            a.throttled,
            0,
            a.reportsSent,
            a.inboundTps,
            a.acceptRatePct,
            a.activeSessions,
          ]
            .map((v) => neutralizeCsvCell(v))
            .join(',')
        );
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeId}.csv"`);
      res.send(`\uFEFF${[header, ...lines].join('\n')}\n`);
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeId}.json"`);
    res.send(JSON.stringify(detail, null, 2));
  });

  router.delete('/stub/archives/:id', (req, res) => {
    const ok = deps.mockManager.deleteArchive(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '未找到指定挡板归档记录' });
      return;
    }
    recordAudit(req, 'stub.archive.delete', req.params.id);
    res.json({ ok: true });
  });

  // Persisted Stub Records: MT Inbox, MO Messages & Session/Audit Events
  const parsePaging = (req: express.Request, maxLimit = 500, defaultLimit = 50) => {
    const rawLim = Number(req.query.limit);
    const rawOff = Number(req.query.offset);
    const limit = Number.isFinite(rawLim) && rawLim > 0 ? Math.min(maxLimit, Math.floor(rawLim)) : defaultLimit;
    const offset = Number.isFinite(rawOff) && rawOff >= 0 ? Math.floor(rawOff) : 0;
    return { limit, offset };
  };

  router.get('/stub/records/inbox', (req, res) => {
    const { limit, offset } = parsePaging(req, 500, 50);
    res.json(
      deps.mockManager.queryInboxHistory({
        protocol: req.query.protocol ? String(req.query.protocol) : undefined,
        phone: req.query.phone ? String(req.query.phone) : undefined,
        keyword: req.query.keyword ? String(req.query.keyword) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
        limit,
        offset,
      })
    );
  });

  router.get('/stub/records/inbox/export', (req, res) => {
    const result = deps.mockManager.queryInboxHistory({
      protocol: req.query.protocol ? String(req.query.protocol) : undefined,
      phone: req.query.phone ? String(req.query.phone) : undefined,
      keyword: req.query.keyword ? String(req.query.keyword) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      limit: 2000,
      offset: 0,
    });
    const format = String(req.query.format ?? 'csv').toLowerCase();
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="stub-inbox-records.json"');
      res.send(JSON.stringify(result.items, null, 2));
      return;
    }
    const header =
      'updatedAt,receivedAt,protocol,phone,spId,msgId,isLongSms,receivedParts,totalParts,completed,encodingName,text';
    const lines = result.items.map((item) =>
      [
        item.updatedAt,
        item.receivedAt,
        item.protocol,
        item.phone,
        item.spId,
        item.msgId,
        item.isLongSms ? 'true' : 'false',
        item.receivedParts,
        item.totalParts,
        item.completed ? 'true' : 'false',
        item.encodingName,
        item.text,
      ]
        .map((v) => neutralizeCsvCell(v))
        .join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stub-inbox-records.csv"');
    res.send(`\uFEFF${[header, ...lines].join('\n')}\n`);
  });

  router.get('/stub/records/mo', (req, res) => {
    const { limit, offset } = parsePaging(req, 500, 50);
    res.json(
      deps.mockManager.queryMoHistory({
        protocol: req.query.protocol ? String(req.query.protocol) : undefined,
        direction: req.query.direction ? String(req.query.direction) : undefined,
        phone: req.query.phone ? String(req.query.phone) : undefined,
        keyword: req.query.keyword ? String(req.query.keyword) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
        limit,
        offset,
      })
    );
  });

  router.get('/stub/records/mo/export', (req, res) => {
    const result = deps.mockManager.queryMoHistory({
      protocol: req.query.protocol ? String(req.query.protocol) : undefined,
      direction: req.query.direction ? String(req.query.direction) : undefined,
      phone: req.query.phone ? String(req.query.phone) : undefined,
      keyword: req.query.keyword ? String(req.query.keyword) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      limit: 2000,
      offset: 0,
    });
    const format = String(req.query.format ?? 'csv').toLowerCase();
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="stub-mo-records.json"');
      res.send(JSON.stringify(result.items, null, 2));
      return;
    }
    const header =
      'receivedAt,direction,protocol,instanceId,account,srcPhone,destId,msgId,isLongSms,text';
    const lines = result.items.map((item) =>
      [
        item.receivedAt,
        item.direction,
        item.protocol,
        item.instanceId ?? '',
        item.account ?? '',
        item.srcPhone,
        item.destId,
        item.msgId,
        item.isLongSms ? 'true' : 'false',
        item.text,
      ]
        .map((v) => neutralizeCsvCell(v))
        .join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stub-mo-records.csv"');
    res.send(`\uFEFF${[header, ...lines].join('\n')}\n`);
  });

  router.get('/stub/events', (req, res) => {
    const { limit, offset } = parsePaging(req, 500, 50);
    res.json(
      deps.mockManager.queryEvents({
        eventType: req.query.eventType ? String(req.query.eventType) : undefined,
        protocol: req.query.protocol ? String(req.query.protocol) : undefined,
        account: req.query.account ? String(req.query.account) : undefined,
        keyword: req.query.keyword ? String(req.query.keyword) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
        limit,
        offset,
      })
    );
  });

  router.get('/stub/events/export', (req, res) => {
    const result = deps.mockManager.queryEvents({
      eventType: req.query.eventType ? String(req.query.eventType) : undefined,
      protocol: req.query.protocol ? String(req.query.protocol) : undefined,
      account: req.query.account ? String(req.query.account) : undefined,
      keyword: req.query.keyword ? String(req.query.keyword) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      limit: 2000,
      offset: 0,
    });
    const format = String(req.query.format ?? 'csv').toLowerCase();
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="stub-events.json"');
      res.send(JSON.stringify(result.items, null, 2));
      return;
    }
    const header = 'id,createdAt,eventType,protocol,instanceId,account,sessionId,remoteIp,summary';
    const lines = result.items.map((ev) =>
      [
        ev.id,
        ev.createdAt,
        ev.eventType,
        ev.protocol,
        ev.instanceId,
        ev.account,
        ev.sessionId,
        ev.remoteIp,
        ev.summary,
      ]
        .map((v) => neutralizeCsvCell(v))
        .join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stub-events.csv"');
    res.send(`\uFEFF${[header, ...lines].join('\n')}\n`);
  });

  // Retention Policy & Storage Maintenance
  const StubRetentionConfigSchema = z.object({
    rollupRetentionDays: z.number().int().min(1).max(365).default(30),
    inboxRetentionDays: z.number().int().min(1).max(365).default(14),
    inboxMaxRows: z.number().int().min(500).max(500000).default(50000),
    moRetentionDays: z.number().int().min(1).max(365).default(14),
    moMaxRows: z.number().int().min(500).max(200000).default(20000),
    eventRetentionDays: z.number().int().min(1).max(365).default(30),
    eventMaxRows: z.number().int().min(500).max(500000).default(50000),
    archiveRetentionDays: z.number().int().min(7).max(3650).default(90),
    autoArchiveOnReset: z.boolean().default(true),
    autoArchiveOnShutdown: z.boolean().default(true),
  });

  router.get('/stub/retention', (_req, res) => {
    res.json({
      config: deps.mockManager.getRetentionConfig(),
      stats: deps.mockManager.getStorageStats(),
    });
  });

  router.put('/stub/retention', (req, res) => {
    const parsed = StubRetentionConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const saved = deps.mockManager.saveRetentionConfig(parsed.data);
    recordAudit(req, 'stub.retention.update', 'global', saved as unknown as Record<string, unknown>);
    res.json({
      config: saved,
      stats: deps.mockManager.getStorageStats(),
    });
  });

  router.post('/stub/retention/prune', (req, res) => {
    const deleted = deps.mockManager.pruneData();
    recordAudit(req, 'stub.retention.prune', 'global', deleted);
    res.json({
      deleted,
      stats: deps.mockManager.getStorageStats(),
    });
  });

  const StubAlertConfigSchema = z.object({
    enabled: z.boolean().default(false),
    webhookUrl: z.string().trim().max(1000).default('').refine(
      (v) => !v || isHttpUrl(v),
      { message: 'Webhook 地址必须是合法的 http:// 或 https:// URL' }
    ),
    cooldownSec: z.number().int().min(10).max(3600).default(60),
    maxErrorRatePct: z.number().min(0).max(100).default(20),
    maxBackpressureDrops: z.number().int().min(0).max(1000000).default(100),
    maxThrottlePerMin: z.number().int().min(0).max(10000000).default(500),
    alertOnSessionDrop: z.boolean().default(true),
  }).refine((v) => !v.enabled || !!v.webhookUrl, {
    message: '启用告警时须填写 Webhook 地址', path: ['webhookUrl'],
  });

  router.get('/stub/alert-config', (_req, res) => {
    res.json(deps.mockManager.getAlertConfig());
  });

  router.put('/stub/alert-config', (req, res) => {
    const parsed = StubAlertConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const saved = deps.mockManager.saveAlertConfig(parsed.data);
    recordAudit(req, 'stub.alert_config.update', 'global', { enabled: saved.enabled });
    res.json(saved);
  });

  router.post('/stub/alert-config/test', async (req, res) => {
    const url = typeof req.body?.webhookUrl === 'string' ? req.body.webhookUrl : undefined;
    if (url !== undefined && !isHttpUrl(url)) {
      res.status(400).json({ error: '无效的 Webhook 地址' });
      return;
    }
    const result = await deps.mockManager.testAlertWebhook(url);
    res.status(result.ok ? 200 : 400).json(result);
  });

  // Batch MO Generator
  router.get('/stub/mo-batch/status', (_req, res) => {
    res.json(deps.mockManager.getMoBatchStatus());
  });

  router.post('/stub/mo-batch/start', (req, res) => {
    const schema = z.object({
      idOrProtocol: z.string().min(1),
      srcPhonePrefix: z.string().regex(/^\d{1,7}$/).default('1380013'),
      destId: z.string().min(1).default('10690000'),
      content: z.string().min(1).max(16000),
      count: z.number().int().min(1).max(50000).default(50),
      ratePerSec: z.number().int().min(1).max(2000).default(10),
      targetAccount: z.string().max(64).optional(),
      targetSessionId: z.string().max(128).optional(),
      encodingMode: EncodingSchema.default('auto'),
      udhMode: UdhSchema.default('6byte'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const status = deps.mockManager.startMoBatch(parsed.data);
      recordAudit(req, 'stub.mo_batch.start', parsed.data.idOrProtocol, {
        count: parsed.data.count,
        ratePerSec: parsed.data.ratePerSec,
      });
      res.status(201).json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stub/mo-batch/stop', (_req, res) => {
    res.json(deps.mockManager.stopMoBatch());
  });

  const StubAccountSchema = z.object({
    id: z.string().min(1).optional(),
    instanceId: z.string().min(1).default('*'),
    account: z.string().trim().min(1).max(32),
    password: z.string().max(64).default(''),
    spId: z.string().max(32).optional(),
    maxConnections: z.number().int().min(0).max(512).default(0),
    maxTps: z.number().int().min(0).max(1000000).default(0),
    dailyQuota: z.number().int().min(0).max(1000000000).default(0),
    allowedIps: z.array(z.string().min(1)).default([]),
    sgipCallbackHost: z.string().optional(),
    sgipCallbackPort: z.number().int().min(0).max(65535).optional(),
    enabled: z.boolean().default(true),
    description: z.string().max(200).optional(),
  });

  router.get('/stub/accounts', (_req, res) => {
    res.json(deps.mockManager.listAccounts());
  });

  router.get('/stub/accounts/export', (req, res) => {
    const format = String(req.query.format ?? 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
    const list = deps.mockManager.listAccounts();
    if (format === 'csv') {
      const header = [
        'instanceId',
        'account',
        'password',
        'spId',
        'maxConnections',
        'maxTps',
        'dailyQuota',
        'allowedIps',
        'sgipCallbackHost',
        'sgipCallbackPort',
        'enabled',
        'description',
      ];
      const lines = [
        header.join(','),
        ...list.map((a) =>
          [
            a.instanceId,
            a.account,
            a.password,
            a.spId ?? '',
            a.maxConnections ?? 0,
            a.maxTps ?? 0,
            a.dailyQuota ?? 0,
            (a.allowedIps ?? []).join(';'),
            a.sgipCallbackHost ?? '',
            a.sgipCallbackPort ?? '',
            a.enabled ? 'true' : 'false',
            a.description ?? '',
          ]
            .map(neutralizeCsvCell)
            .join(',')
        ),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="sms-lab-stub-accounts.csv"');
      res.send('\uFEFF' + lines.join('\r\n'));
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sms-lab-stub-accounts.json"');
    res.send(JSON.stringify(list, null, 2));
  });

  function csvEnabled(value?: string) {
    if (!value || /^(true|1)$/i.test(value)) return true;
    if (/^(false|0)$/i.test(value)) return false;
    return value; // Let the per-row boolean schema report an invalid flag.
  }

  router.post('/stub/accounts/import', (req, res) => {
    let rawItems: unknown[] = [];
    if (Array.isArray(req.body?.items)) {
      rawItems = req.body.items;
    } else if (typeof req.body?.content === 'string') {
      const fmt = String(req.body.format ?? 'json').toLowerCase();
      if (fmt === 'csv') {
        let rows;
        try {
          rows = parseCsvText(req.body.content, true);
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : 'CSV 格式无效' });
          return;
        }
        rawItems = rows.map((r) => ({
          instanceId: r.instanceId || '*',
          account: r.account || '',
          password: r.password || '',
          spId: r.spId || undefined,
          maxConnections: Number(r.maxConnections || 0),
          maxTps: Number(r.maxTps || 0),
          dailyQuota: Number(r.dailyQuota || 0),
          allowedIps: r.allowedIps
            ? r.allowedIps
                .split(/[;|]/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
          sgipCallbackHost: r.sgipCallbackHost || undefined,
          sgipCallbackPort: r.sgipCallbackPort ? Number(r.sgipCallbackPort) : undefined,
          enabled: csvEnabled(r.enabled),
          description: r.description || undefined,
        }));
      } else {
        try {
          const parsedJson = JSON.parse(req.body.content);
          rawItems = Array.isArray(parsedJson) ? parsedJson : [];
        } catch {
          res.status(400).json({ error: '导入 JSON 格式无效' });
          return;
        }
      }
    } else {
      res.status(400).json({ error: '请提供 items 数组或 content 字符串' });
      return;
    }

    if (!rawItems.length) {
      res.status(400).json({ error: '没有可导入的记录，请提供非空 JSON 数组或含表头和数据行的 CSV' });
      return;
    }

    let imported = 0;
    const errors: string[] = [];
    for (let i = 0; i < rawItems.length; i++) {
      const check = StubAccountSchema.safeParse(rawItems[i]);
      if (!check.success) {
        errors.push(`第 ${i + 1} 条: 字段校验失败`);
        continue;
      }
      const id = check.data.id ?? `acc-${crypto.randomBytes(4).toString('hex')}`;
      deps.mockManager.upsertAccount({ ...check.data, id } as StubAccount);
      imported++;
    }
    recordAudit(req, 'stub.accounts.import', 'bulk', { imported, failed: errors.length });
    res.json({ ok: true, imported, failed: errors.length, errors: errors.slice(0, 20) });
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
    name: z.string().trim().min(1),
    instanceId: z.string().min(1).default('*'),
    priority: z.number().int().min(1).max(10000).default(100),
    enabled: z.boolean().default(true),
    phonePattern: safePatternField(120),
    contentKeyword: safePatternField(200),
    accountPattern: safePatternField(120),
    submitAction: z.enum(['accept', 'reject', 'timeout']).default('accept'),
    submitErrorCode: z.number().int().min(0).max(9999).optional(),
    submitDelayMs: z.number().int().min(0).max(10000).optional(),
    submitDelayJitterMs: z.number().int().min(0).max(5000).optional(),
    reportAction: z.enum(['deliver', 'fail', 'drop']).default('deliver'),
    reportStat: z.string().max(7).optional(),
    reportErrorCode: z.number().int().min(0).max(255).optional(),
    reportDelayMs: z.number().int().min(0).max(30000).optional(),
    reportDelayJitterMs: z.number().int().min(0).max(5000).optional(),
    description: z.string().max(200).optional(),
  }).refine(r => (r.submitErrorCode ?? 0) <= 255 || isTechownScope(r.instanceId), {
    path: ['submitErrorCode'], message: '四位提交错误码仅适用于 Techown 挡板',
  });

  router.get('/stub/rules', (_req, res) => {
    res.json(deps.mockManager.listRules());
  });

  router.get('/stub/rules/export', (req, res) => {
    const format = String(req.query.format ?? 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
    const list = deps.mockManager.listRules();
    if (format === 'csv') {
      const header = [
        'name',
        'instanceId',
        'priority',
        'enabled',
        'phonePattern',
        'contentKeyword',
        'accountPattern',
        'submitAction',
        'submitErrorCode',
        'submitDelayMs',
        'reportAction',
        'reportStat',
        'reportErrorCode',
        'reportDelayMs',
        'description',
      ];
      const lines = [
        header.join(','),
        ...list.map((r) =>
          [
            r.name,
            r.instanceId,
            r.priority,
            r.enabled ? 'true' : 'false',
            r.phonePattern ?? '',
            r.contentKeyword ?? '',
            r.accountPattern ?? '',
            r.submitAction,
            r.submitErrorCode ?? '',
            r.submitDelayMs ?? '',
            r.reportAction,
            r.reportStat ?? '',
            r.reportErrorCode ?? '',
            r.reportDelayMs ?? '',
            r.description ?? '',
          ]
            .map(neutralizeCsvCell)
            .join(',')
        ),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="sms-lab-stub-rules.csv"');
      res.send('\uFEFF' + lines.join('\r\n'));
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sms-lab-stub-rules.json"');
    res.send(JSON.stringify(list, null, 2));
  });

  router.post('/stub/rules/import', (req, res) => {
    let rawItems: unknown[] = [];
    if (Array.isArray(req.body?.items)) {
      rawItems = req.body.items;
    } else if (typeof req.body?.content === 'string') {
      const fmt = String(req.body.format ?? 'json').toLowerCase();
      if (fmt === 'csv') {
        let rows;
        try {
          rows = parseCsvText(req.body.content, true);
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : 'CSV 格式无效' });
          return;
        }
        rawItems = rows.map((r) => ({
          name: r.name || '',
          instanceId: r.instanceId || '*',
          priority: Number(r.priority || 100),
          enabled: csvEnabled(r.enabled),
          phonePattern: r.phonePattern || undefined,
          contentKeyword: r.contentKeyword || undefined,
          accountPattern: r.accountPattern || undefined,
          submitAction: (r.submitAction || 'accept') as 'accept' | 'reject' | 'timeout',
          submitErrorCode: r.submitErrorCode ? Number(r.submitErrorCode) : undefined,
          submitDelayMs: r.submitDelayMs ? Number(r.submitDelayMs) : undefined,
          reportAction: (r.reportAction || 'deliver') as 'deliver' | 'fail' | 'drop',
          reportStat: r.reportStat || undefined,
          reportErrorCode: r.reportErrorCode ? Number(r.reportErrorCode) : undefined,
          reportDelayMs: r.reportDelayMs ? Number(r.reportDelayMs) : undefined,
          description: r.description || undefined,
        }));
      } else {
        try {
          const parsedJson = JSON.parse(req.body.content);
          rawItems = Array.isArray(parsedJson) ? parsedJson : [];
        } catch {
          res.status(400).json({ error: '导入 JSON 格式无效' });
          return;
        }
      }
    } else {
      res.status(400).json({ error: '请提供 items 数组或 content 字符串' });
      return;
    }

    if (!rawItems.length) {
      res.status(400).json({ error: '没有可导入的记录，请提供非空 JSON 数组或含表头和数据行的 CSV' });
      return;
    }

    let imported = 0;
    const errors: string[] = [];
    for (let i = 0; i < rawItems.length; i++) {
      const check = StubRuleSchema.safeParse(rawItems[i]);
      if (!check.success) {
        errors.push(`第 ${i + 1} 条: 规则字段或正则校验失败`);
        continue;
      }
      const id = check.data.id ?? `rule-${crypto.randomBytes(4).toString('hex')}`;
      deps.mockManager.upsertRule({ ...check.data, id } as StubRule);
      imported++;
    }
    recordAudit(req, 'stub.rules.import', 'bulk', { imported, failed: errors.length });
    res.json({ ok: true, imported, failed: errors.length, errors: errors.slice(0, 20) });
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

  router.delete('/mock/inbox', (req, res) => {
    const includePersisted =
      String(req.query.persisted ?? '').toLowerCase() === 'true' ||
      String(req.query.persisted ?? '') === '1';
    deps.mockManager.clearInbox(includePersisted);
    res.json({ ok: true });
  });

  router.post('/mock/:protocol/push-mo', async (req, res) => {
    const protoParsed = ProtocolSchema.safeParse(req.params.protocol);
    if (!protoParsed.success) {
      res.status(400).json({ error: '不支持的协议' });
      return;
    }
    const bodySchema = z.object({
      srcPhone: phoneNumber,
      destId: z.string().min(1).default('10690000'),
      content: z.string().min(1).max(16000),
      encodingMode: EncodingSchema.default('auto'),
      udhMode: UdhSchema.default('6byte'),
      targetAccount: z.string().max(64).optional(),
      targetSessionId: z.string().max(128).optional(),
      instanceId: z.string().max(64).optional(),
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

  router.delete('/mo-inbox', (req, res) => {
    const includePersisted =
      String(req.query.persisted ?? '').toLowerCase() === 'true' ||
      String(req.query.persisted ?? '') === '1';
    deps.mockManager.clearMoInbox(includePersisted);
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

  // =========================================================================
  // HTTP V3 Integration Workbench (Diagnostics, Templates, Idempotency, Callback Receiver)
  // =========================================================================
  router.get('/http-v3/error-codes', (_req, res) => {
    res.json(listHttpV3ErrorCodes());
  });

  router.post('/http-v3/diagnose', async (req, res) => {
    const schema = z.object({
      channelId: z.string().min(1).optional(),
      host: z.string().min(1).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      account: z.string().optional(),
      password: z.string().optional(),
      httpBasePath: z.string().max(200).optional(),
      httpSendPath: z.string().max(200).optional(),
      httpAllowInsecureTls: z.boolean().optional(),
      httpV3SendMode: HttpV3SendModeSchema.optional(),
      httpV3TemplateCode: z.string().max(128).optional(),
      httpV3SignName: z.string().max(64).optional(),
      httpV3TemplateParamKey: z.string().max(64).optional(),
      httpV3SignFormat: HttpV3SignFormatSchema.optional(),
      httpV3TimestampFormat: HttpV3TimestampFormatSchema.optional(),
      httpV3BizProperties: z.string().max(256).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const base = parsed.data.channelId ? deps.db.getChannel(parsed.data.channelId) : undefined;
    if (parsed.data.channelId && !base) {
      res.status(404).json({ error: '通道不存在' });
      return;
    }
    const targetCfg = {
      id: base?.id ?? 'http-v3-diag',
      name: base?.name ?? 'HTTP V3 诊断',
      protocol: 'http_v3' as const,
      host: parsed.data.host ?? base?.host ?? '127.0.0.1',
      port: parsed.data.port ?? base?.port ?? 8089,
      account: parsed.data.account ?? base?.account ?? '',
      password: parsed.data.password ?? base?.password ?? '',
      spId: base?.spId ?? '10690000',
      serviceId: base?.serviceId ?? 'SMSV3',
      nodeId: base?.nodeId ?? 3000000001,
      sgipCallbackHost: base?.sgipCallbackHost ?? '127.0.0.1',
      sgipCallbackPort: base?.sgipCallbackPort ?? 0,
      windowSize: base?.windowSize ?? 32,
      heartbeatIntervalMs: base?.heartbeatIntervalMs ?? 15000,
      reconnectEnabled: false,
      isBuiltinMock: false,
      httpBasePath: parsed.data.httpBasePath ?? base?.httpBasePath,
      httpSendPath: parsed.data.httpSendPath ?? base?.httpSendPath,
      httpAllowInsecureTls: parsed.data.httpAllowInsecureTls ?? base?.httpAllowInsecureTls,
      httpV3SendMode: parsed.data.httpV3SendMode ?? base?.httpV3SendMode,
      httpV3TemplateCode: parsed.data.httpV3TemplateCode ?? base?.httpV3TemplateCode,
      httpV3SignName: parsed.data.httpV3SignName ?? base?.httpV3SignName,
      httpV3TemplateParamKey: parsed.data.httpV3TemplateParamKey ?? base?.httpV3TemplateParamKey,
      httpV3SignFormat: parsed.data.httpV3SignFormat ?? base?.httpV3SignFormat,
      httpV3TimestampFormat: parsed.data.httpV3TimestampFormat ?? base?.httpV3TimestampFormat,
      httpV3BizProperties: parsed.data.httpV3BizProperties ?? base?.httpV3BizProperties,
    };
    try {
      const result = await diagnoseHttpV3Channel(targetCfg);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/http-v3/channels/:id/templates', async (req, res) => {
    const ch = deps.db.getChannel(req.params.id);
    if (!ch || ch.protocol !== 'http_v3') {
      res.status(404).json({ error: '未找到对应的 HTTP V3 通道' });
      return;
    }
    const pageNum = Math.max(1, Number(req.body?.pageNum ?? 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.body?.pageSize ?? 20) || 20));
    const client = new HttpV3Client(ch);
    try {
      const result = await client.queryTemplates(pageNum, pageSize);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      await client.disconnect().catch(() => {});
    }
  });

  router.post('/http-v3/channels/:id/templates/:code', async (req, res) => {
    const ch = deps.db.getChannel(req.params.id);
    if (!ch || ch.protocol !== 'http_v3') {
      res.status(404).json({ error: '未找到对应的 HTTP V3 通道' });
      return;
    }
    const client = new HttpV3Client(ch);
    try {
      const result = await client.queryTemplateByCode(req.params.code);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      await client.disconnect().catch(() => {});
    }
  });

  router.post('/http-v3/channels/:id/idempotency-test', async (req, res) => {
    const ch = deps.db.getChannel(req.params.id);
    if (!ch || ch.protocol !== 'http_v3') {
      res.status(404).json({ error: '未找到对应的 HTTP V3 通道' });
      return;
    }
    const schema = z.object({
      phone: z.string().trim().min(6).max(20).refine(isPhoneNumber).default('13800138000'),
      content: z.string().min(1).max(1000).default('【SMS-Lab】HTTP V3 幂等与透传联调测试'),
      requestId: z.string().max(64).optional(),
      bizProperties: z.string().max(256).optional(),
      timer: z.string().max(32).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const cbStatus = deps.httpV3CallbackReceiver?.getStatus();
      const reportCallbackUrl =
        ch.httpCallbackUrl || (cbStatus?.running ? cbStatus.reportUrl : undefined);
      const result = await testHttpV3Idempotency(ch, {
        ...parsed.data,
        reportCallbackUrl,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/http-v3/callback-receiver', (_req, res) => {
    if (!deps.httpV3CallbackReceiver) {
      res.status(503).json({ error: '回调接收服务不可用' });
      return;
    }
    res.json(deps.httpV3CallbackReceiver.getStatus());
  });

  router.post('/http-v3/callback-receiver/start', async (req, res) => {
    if (!deps.httpV3CallbackReceiver) {
      res.status(503).json({ error: '回调接收服务不可用' });
      return;
    }
    const schema = z.object({
      listenHost: z.string().min(1).max(128).default('0.0.0.0'),
      listenPort: z.number().int().min(0).max(65535).default(9090),
      publicHost: z.string().max(200).optional(),
      verifySign: z.boolean().default(false),
      appKey: z.string().max(128).optional(),
      appSecret: z.string().max(128).optional(),
      strictTimestamp: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const status = await deps.httpV3CallbackReceiver.start(parsed.data);
      recordAudit(req, 'http_v3.callback_receiver.start', `${status.config.listenHost}:${status.actualPort}`, {
        verifySign: status.config.verifySign,
      });
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/http-v3/callback-receiver/stop', async (req, res) => {
    if (!deps.httpV3CallbackReceiver) {
      res.status(503).json({ error: '回调接收服务不可用' });
      return;
    }
    const status = await deps.httpV3CallbackReceiver.stop();
    recordAudit(req, 'http_v3.callback_receiver.stop', 'receiver', {});
    res.json(status);
  });

  router.post('/http-v3/callback-receiver/reset', (_req, res) => {
    if (!deps.httpV3CallbackReceiver) {
      res.status(503).json({ error: '回调接收服务不可用' });
      return;
    }
    res.json(deps.httpV3CallbackReceiver.resetStats());
  });

  router.use((_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  return router;
}
