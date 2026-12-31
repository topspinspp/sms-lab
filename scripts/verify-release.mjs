// Verify the actual archives outside the checkout. In particular, missing
// production dependencies must not resolve from the development node_modules.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const releaseDir = path.join(root, 'release');
const json = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const { version } = json(path.join(root, 'package.json'));
const name = 'sms-lab-ant-edition-v' + version;
const sums = fs.readFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
assert.equal(sums.length, 2);

async function smoke(dir) {
  const info = json(path.join(dir, 'BUILD_INFO.json'));
  assert.equal(info.version, version);
  for (const workspace of ['', 'shared', 'backend', 'node_modules/@sms-lab/shared']) {
    assert.equal(json(path.join(dir, workspace, 'package.json')).version, version);
  }
  for (const item of [
    'start.bat', 'start.ps1', 'start.sh', 'status.sh', 'stop.sh', 'restart.sh', 'install-service.sh',
    'README.md', 'CHANGELOG.md', 'RELEASE_NOTES.md', 'docs/BUGS.md', 'docs/DEPLOYMENT.md',
    'docs/OPERATIONS.md', 'docs/UPGRADE.md', 'docs/USER_MANUAL.md', 'docs/HTTP_PLAIN_TECHOWN.md',
    'docs/DELIVERY-1.14.md', 'docs/ACCEPTANCE-1.14.md', 'docs/ACCEPTANCE-1.15.md', 'backend/dist/studio/outcomes.js', 'scripts/report-resources.mjs',
    'backend/dist/studio/render.js', 'backend/assets/LICENSE',
    'backend/assets/noto-sans-sc-chinese-simplified-400-normal.woff',
    'docs/UI-1.10.md', 'docs/ARCHITECTURE-1.9.md', 'docs/PERFORMANCE-1.9.md', 'backend/dist/db/storage-worker.js',
    'backend/dist/db/storage.js', 'backend/dist/db/receipt-index.js', 'backend/dist/api/system.js',
    'backend/dist/protocols/http-sms/journal.js',
    'docs/RECEIPT_POLICIES.md', 'backend/dist/db/receipt-policy.js', 'backend/dist/db/receipt-stats.js',
    'backend/dist/db/receipts.js', 'backend/dist/protocols/http-sms/client.js',
    ...['docx', 'pdf'].map(ext => 'docs/SMS-Lab-v' + version + '-用户使用操作手册.' + ext),
  ]) assert.ok(fs.statSync(path.join(dir, item)).size > 0, item);
  for (const ext of ['pdf','docx']) {
    const sample = 'docs/samples/SMS-Lab-Techown-Sample.' + ext;
    assert.deepEqual(fs.readFileSync(path.join(dir, sample)),fs.readFileSync(path.join(root, sample)));
  }
  const manuals=fs.readdirSync(path.join(dir,'docs')).filter(n=>n.startsWith('SMS-Lab-v'));
  assert.equal(manuals.length, 2);
  for (const name of manuals) {
    const manual = path.join('docs', name);
    assert.deepEqual(fs.readFileSync(path.join(dir, manual)), fs.readFileSync(path.join(root, manual)));
  }
  const names = fs.readdirSync(dir, { recursive: true });
  const unexpected = names.filter(file => /(^|[\\/])(\.env($|\.)|\.git$|__tests__$|playwright-report$|admin\.token$)|\.(db(-wal|-shm)?|log|sqlite|pem|key)$/i.test(file));
  assert.deepEqual(unexpected, []);
  const { createSmsLabApp } = await import(pathToFileURL(path.join(dir, info.entrypoint)).href);
  const authToken = randomUUID();
  const app = await createSmsLabApp({
    port: 0, mockHost: '127.0.0.1', dbPath: path.join(path.dirname(dir), 'smoke.db'), authToken, stubWorkers: true,
    basePortOffset: Number(process.env.RELEASE_TEST_OFFSET ?? 29000),
  });
  try {
    const origin = 'http://127.0.0.1:' + app.port;
    const get = (route, auth = false) => fetch(origin + route, {
      headers: auth ? { Authorization: 'Bearer ' + authToken } : {},
      signal: AbortSignal.timeout(10000),
    });
    const probe = await (await get('/api/health')).json();
    assert.equal(probe.ok, true);
    assert.equal(probe.mockGateways, undefined);
    const health = await (await get('/api/health', true)).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, version);
    assert.equal(health.mode, 'full');
    assert.equal(health.runningLoadTest, false);
    assert.equal(health.mockGateways.length, 4);
    assert.ok(health.mockGateways.every(m => m.running && m.host === '127.0.0.1'));
    assert.equal((await get('/api/channels')).status, 401);
    assert.equal((await (await get('/api/channels', true)).json()).length, 4);
    assert.equal((await get('/api/receipts')).status, 401);
    assert.equal((await get('/api/system/performance')).status, 401);
    const perf = await (await get('/api/system/performance', true)).json();
    assert.equal(perf.lanes.length, 2);
    assert.ok(perf.dbBytes > 0 && perf.storage.capacity > 0);
    assert.deepEqual(perf.pushes.failed, []);
    assert.ok(Array.isArray(perf.trend));
    assert.deepEqual(perf.pushes.overrides, []);
    assert.equal((await get('/api/load-tests?mode=standard&limit=51&offset=50', true)).status, 200);
    const post = (route, body) => fetch(origin + '/api/' + route, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    const inbox = await (await get('/api/receipts?state=unmatched&limit=1', true)).json();
    assert.equal(inbox.total, 0);
    assert.deepEqual(inbox.items, []);
    for (const protocol of ['http_plain', 'http_techown']) {
      const created = await fetch(origin + '/api/stub/instances', {
        method: 'POST', headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: protocol, protocol, host: '127.0.0.1',
          port: protocol === 'http_plain' ? 38090 : 38091, enabled: false }),
      });
      assert.equal(created.status, 201);
      const instance = await created.json();
      assert.equal(instance.protocol, protocol);
      const override = { op: 'mo', paused: true, tps: 13, instance: instance.id };
      assert.equal((await post('system/push/control', override)).status, 200);
      const scoped = await (await get('/api/system/performance?seconds=60&instance=' +
        encodeURIComponent(instance.id), true)).json();
      assert.ok(scoped.instances.some(i => i.id === instance.id));
      assert.ok(scoped.pushes.overrides.some(o => o.instance === instance.id && o.tps === 13 && o.paused));
      assert.deepEqual(scoped.pushes.jobs, []);
      assert.equal((await post('system/push/control', { ...override, inherit: true })).status, 200);
    }
    // Exercise the shipped code and the HTTP review contract in the disposable database.
    const db = app.db;
    const ch = db.upsertChannel({ ...db.listChannels()[0], id: 'release-review',
      protocol: 'http_techown', isBuiltinMock: false, enabled: false, receiptPolicy: 'latest' });
    const report = (stat) => ({ type: 'receipt', at: new Date().toISOString(), report: {
      protocol: ch.protocol, channelId: ch.id, msgId: '000001', destPhone: '13800000000',
      stat, isDelivered: stat === 'DELIVRD',
    } });
    await db.storage.enqueue([report('UNDELIV'), report('DELIVRD'), report('DELIVRD')]);
    db.upsertChannel({ ...ch, receiptPolicy: 'manual' });
    await db.storage.enqueue([report('UNDELIV')]);
    const after = await (await get('/api/system/performance', true)).json();
    assert.equal(after.storage.written, 4);
    const review = await (await get('/api/receipts?state=pending', true)).json();
    assert.deepEqual([review.pending, review.duplicates, review.conflicts, review.corrections], [1, 1, 2, 1]);
    const { receiptId, pendingId } = review.items[0];
    const base = '/api/receipts/' + receiptId;
    assert.equal((await get(base + '/history')).status, 401);
    const resolve = () => fetch(origin + base + '/resolve', {
      method: 'POST', headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: pendingId, approve: true }),
      signal: AbortSignal.timeout(10000),
    });
    const accepted = await resolve();
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).status, 'UNDELIV');
    assert.equal((await resolve()).status, 409);
    const history = await (await get(base + '/history', true)).json();
    assert.deepEqual(history.items.map(r => r.action), ['approved', 'duplicate', 'applied', 'initial']);
    await db.storage.enqueue([report('DELIVRD')]);
    const queue = await (await get('/api/receipts?state=pending&categories=1', true)).json();
    assert.equal(queue.categories.pending, 1);
    const batch = { items: [{ id: receiptId, eventId: queue.items[0].pendingId }], approve: true };
    assert.equal((await post('receipts/resolve-batch', batch)).status, 200);
    assert.equal((await post('receipts/resolve-batch', batch)).status, 409);
    assert.equal((await get('/metrics')).status, 401);
    assert.match(await (await get('/metrics', true)).text(), /sms_lab_storage_written_total 5\b/);
    // Load real production renderers, including the packaged CJK font and DOCX dependencies.
    const target = db.getChannel('ch-mock-cmpp2');
    const mock = health.mockGateways.find(m => m.protocol === 'cmpp2');
    assert.ok(mock && target && mock.host === '127.0.0.1');
    db.upsertChannel({ ...target, host: mock.host, port: mock.port });
    const started = await post('load-tests/start', {
      name:'Offline report verification', channelIds:[target.id], loadMode:'fixed_count',
      totalMessages:3, targetQps:5, drainTimeoutSec:2, connectionsPerChannel:1, windowSize:4,
      scenarios:[{templateId:'tpl-normal-otp',weight:1}],
    });
    assert.equal(started.status,201);
    const {id:run}=await started.json();
    for(let i=0;i<120 && !db.listTestRuns(1,{id:run})[0]?.finishedAt;i++){
      await new Promise(r=>setTimeout(r,150));
    }
    assert.equal(db.listTestRuns(1,{id:run})[0]?.status,'completed');
    const payload={run,options:{project:'离线包验证',minRate:95}};
    const preview=await (await post('studio/preview',payload)).json();
    assert.equal(preview.verdict,'约定项达标');
    assert.equal((await post('studio/freeze',{...payload,expected:preview.id})).status,200);
    for (const [type,signature] of [['pdf','%PDF-'],['docx','PK']]){
      const response=await post('studio/'+type,{run,archive:preview.id});
      assert.equal(response.status,200);
      const bytes=Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(0,signature.length).toString(),signature);
      assert.ok(bytes.length>5000);
    }
    const index = await (await get('/')).text();
    const assets = [...index.matchAll(/(?:href|src)="(\/assets\/[^"]+\.(?:js|css))"/g)];
    assert.ok(assets.length >= 2);
    for (const [, asset] of assets) {
      const res = await get(asset);
      assert.equal(res.status, 200, asset);
      assert.match(res.headers.get('content-type') ?? '', /javascript|css/);
      await res.arrayBuffer();
    }
  } finally {
    await app.shutdown();
  }
}

for (const ext of ['tar.gz', 'zip']) {
  const filename = name + '.' + ext;
  const file = path.join(releaseDir, filename);
  const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.ok(sums.includes(digest + '  ' + filename), 'Checksum mismatch for ' + filename);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-lab-release-'));
  try {
    if (ext === 'zip' && process.platform !== 'win32') {
      execFileSync('unzip', ['-q', file, '-d', temp]);
    } else {
      execFileSync('tar', ['-xf', file, '-C', temp]);
    }
    assert.deepEqual(fs.readdirSync(temp), [name]);
    await smoke(path.join(temp, name));
    console.log('[Verified]', filename, digest);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
