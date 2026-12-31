import express from 'express';
import { z } from 'zod';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { dispatchTarget, type ChannelConfig } from '@sms-lab/shared';
import { scheduler, type Context } from './scheduler.js';
import { observe } from './monitor.js';
import { drill } from './drill.js';
import { putEvidence } from './review.js';
import { dossier, options } from './model.js';
import { profile } from './wire.js';
const name = z.string().trim().min(1).max(55);
const project = z.object({ name, environment: name, channels: z.array(z.string().min(1)).min(1).max(200) });
const user = z.object({ name, role: z.enum(['viewer', 'analyst', 'agent']), project: z.string().min(1) });
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const select = (c: ChannelConfig) => ({
  receiptPolicy: c.receiptPolicy ?? 'latest',
  receiptTimeOrder: c.receiptTimeOrder !== false,
  windowSize: c.windowSize,
  connections: c.connections ?? 1,
  wireProfile: c.wireProfile,
});
const policy = z.enum(['first', 'latest', 'success', 'manual']);
const revision = z.object({
  receiptPolicy: policy,
  receiptTimeOrder: z.boolean(),
  windowSize: z.number().int().min(1).max(10000),
  connections: z.number().int().min(1).max(200),
  wireProfile: profile.optional(),
});
export function studio(
  ctx: Context,
  admin: (v: string) => boolean,
  token: (req: express.Request) => string,
  secured: boolean,
) {
  const router = express.Router(),
    { db, mockManager } = ctx,
    s = db.studioConnection;
  s.exec(`CREATE TABLE IF NOT EXISTS lab_projects(id TEXT PRIMARY KEY,name TEXT,environment TEXT,channels TEXT);
CREATE TABLE IF NOT EXISTS lab_users(id TEXT PRIMARY KEY,name TEXT,role TEXT,project TEXT,digest TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS lab_versions(id TEXT PRIMARY KEY,channel TEXT,stamp INTEGER,comment TEXT,data TEXT);
CREATE TABLE IF NOT EXISTS lab_proof(runId TEXT,channelId TEXT,messageId TEXT,phone TEXT,payload TEXT,PRIMARY KEY(runId,channelId,messageId,phone));
CREATE TABLE IF NOT EXISTS lab_archives(id TEXT PRIMARY KEY,run TEXT,created TEXT,revision TEXT,body TEXT);
CREATE TRIGGER IF NOT EXISTS clear_lab_archive AFTER DELETE ON test_runs BEGIN DELETE FROM lab_archives WHERE run=old.id; END;
CREATE TABLE IF NOT EXISTS lab_jobs(id TEXT PRIMARY KEY,updated INTEGER,data TEXT);`);
  function lookup(v: string) {
    if (!secured || !v || admin(v)) return;
    return s
      .prepare(
        'SELECT u.id,u.name,u.role,u.project,p.channels FROM lab_users u JOIN lab_projects p ON p.id=u.project WHERE digest=?',
      )
      .get(hash(v)) as
      | { id: string; name: string; role: string; project: string; channels: string }
      | undefined;
  }
  const issued = new Map<string, string>();
  const jobs = scheduler(ctx),
    monitor = observe(ctx);
  router.post('/:action', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const v = token(req),
        root = admin(v),
        member = lookup(v);
      if (!root && !member) return res.status(401).json({ error: '访问口令无效' });
      const role = member?.role || 'admin',
        action = req.params.action,
        b = req.body || {};
      const read = ['state', 'preview', 'pdf', 'docx'];
      if (
        !root &&
        !(role === 'agent'
          ? action === 'metrics'
          : read.includes(action) ||
            (role === 'analyst' && ['review', 'evidence', 'drill', 'inspect'].includes(action)))
      )
        return res.status(403).json({ error: '角色没有该操作权限' });
      const permitted: string[] = member ? JSON.parse(member.channels) : [];
      const allowed = (ids: string[]) =>
        root || (ids.length > 0 && ids.every((id) => permitted.includes(id)));
      const get = (id: unknown) => {
        const r = db.listTestRuns(1, { id: z.string().min(1).parse(id) })[0];
        if (!r || !allowed(r.config.channelIds)) throw Error('任务不可用或超出项目范围');
        return r;
      };
      const audit = (target: string) =>
        db.appendAuditLog({
          action: 'studio.' + action,
          target,
          actorIp: req.ip,
          detail: { actor: member?.id || 'admin' },
        });
      const projects = s
        .prepare('SELECT * FROM lab_projects')
        .all()
        .filter((p) => root || member?.project === p.id)
        .map((p) => ({ ...p, id: p.id, channels: JSON.parse(String(p.channels)) }));
      const mocks = mockManager.getStatuses();
      if (action === 'state') {
        const rows = s
          .prepare(
            "SELECT id,name,started_at,status,json_extract(config_json,'$.channelIds') channels FROM test_runs ORDER BY started_at DESC LIMIT 1000",
          )
          .all();
        if (typeof b.run === 'string' && b.run && !rows.some((r) => r.id === b.run)) {
          const r = get(b.run);
          rows.unshift({
            id: r.id,
            name: r.name,
            channels: JSON.stringify(r.config.channelIds),
            started_at: r.startedAt,
            status: r.status,
          });
        }
        return res.json({
          role,
          secured,
          projects,
          runs: rows
            .map((r) => ({ ...r, id: r.id, name: r.name, channels: JSON.parse(String(r.channels)) }))
            .filter((r) => allowed(r.channels))
            .map((r) => ({ ...r, name: root ? r.name : r.id })),
          channels: db
            .listChannels()
            .filter((c) => allowed([c.id]))
            .map((c) =>
              root
                ? {
                    ...dispatchTarget(c, mocks),
                    name: c.name,
                    enabled: c.enabled !== false,
                    config: select(c),
                    callback: !!(c.httpCallbackPort || c.httpCallbackUrl),
                    mock: mocks.find((m) => m.port === c.port && m.protocol === c.protocol)?.id,
                  }
                : { id: c.id, name: c.id },
            ),
          ...(root
            ? {
                users: s.prepare('SELECT id,name,role,project FROM lab_users').all(),
                versions: s
                  .prepare('SELECT * FROM lab_versions ORDER BY stamp DESC,rowid DESC LIMIT 150')
                  .all(),
                plans: db.listPlans().map((p) => ({
                  id: p.id,
                  name: p.name,
                  channels: p.config.channelIds,
                  qps: p.config.targetQps,
                  seconds: p.config.durationSec,
                  mode: p.config.loadMode,
                })),
                jobs: jobs.list(),
                monitor: monitor.status(),
              }
            : {}),
        });
      }
      if (action === 'metrics') {
        if (!allowed([b.channel])) return res.sendStatus(403);
        return res.json(monitor.metrics(b));
      }
      if (action === 'project') {
        const p = project.parse(b);
        if (p.channels.some((id) => !db.getChannel(id))) throw Error('通道不存在');
        const id = randomUUID();
        s.prepare('INSERT INTO lab_projects VALUES(?,?,?,?)').run(
          id,
          p.name,
          p.environment,
          JSON.stringify(p.channels),
        );
        audit(id);
        return res.json({ id });
      }
      if (action === 'user') {
        if (!secured) throw Error('请先启用 SMS_LAB_AUTH_TOKEN');
        const a = user.parse(b);
        if (!projects.some((p) => p.id === a.project)) throw Error('项目不存在');
        const key = randomBytes(32).toString('base64url'),
          id = randomUUID();
        s.prepare('INSERT INTO lab_users VALUES(?,?,?,?,?)').run(id, a.name, a.role, a.project, hash(key));
        audit(id);
        return res.json({ key });
      }
      if (action === 'revoke') {
        const id = z.string().parse(b.id);
        s.prepare('DELETE FROM lab_users WHERE id=?').run(id);
        audit(id);
        return res.json({ ok: true });
      }
      if (action === 'version') {
        const c = db.getChannel(z.string().parse(b.channel));
        if (!c || b.updatedAt !== c.updatedAt) throw Error('通道已变化，请刷新再操作');
        if (
          ctx.loadRunner
            .getActiveState({ includeSnapshots: false })
            .runs.some((r) => r.run.config.channelIds.includes(c.id))
        )
          throw Error('运行中禁止变更');
        const next = revision.parse(
          b.restore
            ? JSON.parse(
                String(
                  s
                    .prepare('SELECT data FROM lab_versions WHERE id=? AND channel=?')
                    .get(z.string().parse(b.restore), c.id)?.data,
                ),
              )
            : b.config,
        );
        if (next.wireProfile && c.protocol !== 'http_gw') throw Error('仅适用于 HTTP GW');
        const save = (label: string, data: unknown) =>
          s
            .prepare('INSERT INTO lab_versions VALUES(?,?,?,?,?)')
            .run(randomUUID(), c.id, Date.now(), label, JSON.stringify(data));
        const comment = name.parse(b.comment);
        s.exec('BEGIN IMMEDIATE');
        try {
          save('变更前', select(c));
          db.upsertChannel({ ...c, ...next, wireProfile: next.wireProfile });
          save(comment, next);
          s.exec('COMMIT');
        } catch (e) {
          s.exec('ROLLBACK');
          throw e;
        }
        audit(c.id);
        return res.json({ ok: true });
      }
      if (action === 'wireMock') {
        const m = mocks.find((m) => m.id === b.id && m.protocol === 'http_gw');
        if (!m || !m.id) throw Error('未找到 HTTP GW 挡板');
        await mockManager.updateConfig(m.id, {
          wireProfile: b.profile ? profile.parse(b.profile) : undefined,
        });
        audit(m.id);
        return res.json({ ok: true });
      }
      if (action === 'schedule') {
        const ids = jobs.create(b, 'admin');
        audit(ids.join(','));
        return res.json({ ids });
      }
      if (action === 'cancel') {
        const id = z.string().parse(b.id);
        await jobs.cancel(id);
        audit(id);
        return res.json({ ok: true });
      }
      if (action === 'limits') {
        const data = monitor.configure(b);
        audit('limits');
        return res.json(data);
      }
      if (action === 'drill') return res.json(drill(policy.parse(b.policy)));
      const run = get(b.run);
      if (action === 'mo') {
        const data = monitor.start(run, b);
        audit(run.id);
        return res.json(data);
      }
      if (action === 'inspect') return res.json(monitor.inspect(run));
      if (action === 'evidence') {
        const data = putEvidence(s, run, b.rows, b.rules);
        audit(run.id);
        return res.json(data);
      }
      if (action === 'review')
        return res.json(
          await db.storage.adapter.call(
            'studioReview',
            run.id,
            z.string().max(180).default('').parse(b.query),
            !!b.diff,
            z.number().int().nonnegative().default(0).parse(b.offset),
          ),
        );
      if (action === 'archives')
        return res.json(
          s
            .prepare('SELECT id,created,revision FROM lab_archives WHERE run=? ORDER BY created DESC')
            .all(run.id),
        );
      if (!['preview', 'pdf', 'docx', 'freeze'].includes(action)) return res.sendStatus(404);
      async function output(d: import('@sms-lab/shared').Dossier) {
        const { pdf, word } = await import('./render.js');
        const data = action === 'pdf' ? await pdf(d) : await word(d);
        audit(d.id);
        return res.attachment(d.id + '.' + action).send(data);
      }
      if (b.archive) {
        if (!root || !['pdf', 'docx'].includes(action)) return res.sendStatus(403);
        const archive = s
          .prepare('SELECT body FROM lab_archives WHERE run=? AND id=?')
          .get(run.id, z.string().parse(b.archive));
        if (!archive) throw Error('归档版本不存在');
        return await output(JSON.parse(String(archive.body)));
      }
      const opts = options.parse(b.options || {}),
        base = opts.baseline ? get(opts.baseline) : undefined;
      if (base && (!base.finishedAt || base.id === run.id)) throw Error('请选择另一份已结束的基线');
      const snapshot = await db.storage.adapter.call('reportSnapshot', run.id);
      const detail = snapshot?.detail;
      if (!detail || !allowed(detail.run.config.channelIds)) throw Error('任务不可用');
      const extra = monitor.inspect(run);
      const d = dossier(
        detail,
        opts,
        snapshot.audit,
        base,
        extra.resources,
        extra.network,
        extra.mo,
        extra.batches[0],
        issued.get(b.expected),
      );
      if (action === 'preview') {
        if (issued.size >= 500) issued.delete(issued.keys().next().value!);
        issued.set(d.id, d.date);
        return res.json(d);
      }
      if (b.expected && b.expected !== d.id)
        return res.status(409).json({ error: '回执或核对数据发生变化，请重新预览报告' });
      if (action === 'freeze') {
        if (!b.expected) throw Error('请先预览');
        const saved = s
          .prepare('INSERT OR IGNORE INTO lab_archives VALUES(?,?,?,?,?)')
          .run(d.id, run.id, d.date, d.revision, JSON.stringify(d));
        if (!saved.changes) throw Error('同一数据版本已经定稿');
        audit(d.id);
        return res.json({ id: d.id });
      }
      return await output(d);
    } catch (e) {
      res.status(400).json({
        error:
          e instanceof z.ZodError
            ? e.issues[0].path.join('.') + ' ' + e.issues[0].message
            : e instanceof Error
              ? e.message
              : '操作未完成',
      });
    }
  });
  return { router, lookup };
}
