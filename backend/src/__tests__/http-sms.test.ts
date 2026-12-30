import { strict as assert } from 'node:assert';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { SMS_HTTP, type ChannelConfig, type SmsHttpProtocol } from '@sms-lab/shared';
import { createSmsLabApp } from '../index.js';
import { createSmsClient } from '../protocols/inspector.js';
import { acceptedPush } from '../protocols/http-sms/push.js';
import { parseReply } from '../protocols/http-sms/codec.js';
import type { DeliveryReportEvent, MoDeliverEvent } from '../protocols/common.js';

const host = '127.0.0.1';
const protocols = ['http_plain', 'http_techown'] as const;
const phone = '13800130001';
const second = '13800130002';
const message = '【联调】+&= 中文🙂' + '长短信'.repeat(40);
const port = (protocol: SmsHttpProtocol) => protocol === 'http_plain' ? 35690 : 35691;
const base = (protocol: SmsHttpProtocol) => 'http://' + host + ':' + port(protocol);
const push = (protocol: SmsHttpProtocol) => 'http://' + host + ':' + (port(protocol) + 10) + SMS_HTTP[protocol].callback;
const account = 'lab-user';
const password = 'secret%+&=pass';
const plain = { acctno: account, passwd: password };
const tech = { un: account, pw: password };
const post = (url: string, data: unknown) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
});
const form = (url: string, fields: Record<string, string>) => fetch(url, {
  method: 'POST', body: new URLSearchParams(fields),
});
async function until(condition: () => boolean | Promise<boolean>, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() >= end) assert.fail('condition timed out');
    await wait(20);
  }
}
const input = {
  destPhone: phone, destPhones: [phone, second], srcId: '1069', serviceId: 'A1',
  msgFmt: 8, tpUdhi: 0, pkNumber: 1, pkTotal: 1, rawText: message,
  payloadBytes: new Uint8Array(0),
};
const mo = { srcPhone: phone, destId: '106988', content: '上行+OK🙂', targetAccount: account };

describe('Plain and Techown HTTP submit, push and pull', () => {
  let app: Awaited<ReturnType<typeof createSmsLabApp>>;
  let api: string;
  const channel = (protocol: SmsHttpProtocol) => app.db.getChannel(protocol)!;

  before(async () => {
    app = await createSmsLabApp({ port: 0, dbPath: ':memory:', mockHost: host, basePortOffset: 27400, stubWorkers: true });
    api = 'http://' + host + ':' + app.port + '/api';
    for (const protocol of protocols) {
      app.mockManager.upsertAccount({ id: 'sp-' + protocol, account, password, allowedIps: [],
        instanceId: protocol, maxConnections: 0, enabled: true });
      const stub = await post(api + '/stub/instances', {
        id: 'test-' + protocol, protocol, name: protocol, host, port: port(protocol), authMode: 'strict',
        submitDelayMs: 0, reportDelayMs: 0,
      });
      assert.equal(stub.status, 201, await stub.text());
      const res = await post(api + '/channels', { id: protocol, protocol, name: protocol, host, port: port(protocol),
        account, password, extCode: '888', serviceId: 'A1', connections: 2 });
      assert.equal(res.status, 201, await res.text());
      assert.equal(channel(protocol).protocol, protocol);
    }
  });
  after(async () => { await app?.shutdown(); });

  it('validates credentials, callback host and the submit path', async () => {
    for (const patch of [{ password: '' }, { httpCallbackHost: 'bad host' }, { httpSendPath: 'http://other/' }]) {
      const res = await post(api + '/channels', { protocol: 'http_plain', name: 'bad', host, port: 8080, account, password, ...patch });
      assert.equal(res.status, 400);
    }
    const res = await form(base('http_plain') + '/plain/SmsMt.php', { ...plain, passwd: 'wrong', mobile: phone, msg: message });
    assert.equal((await res.json()).RetCode, '102');
    const wrong = await form(base('http_techown') + '/techown/mt.php', { ...tech, pw: 'wrong', tf: '3', da: phone, sm: message, rf: '2' });
    assert.deepEqual(await wrong.json(), { success: false, r: '9101' });
    assert.equal((await fetch(base('http_plain') + '/techown/mt.php')).status, 404);
    assert.equal((await form(base('http_plain') + '/plain/SmsMt.php', { ...plain, mobile: phone, msg: 'A' })).status, 400);
  });

  it('rejects wildcard push destinations on create and update without blocking wildcard listeners', async () => {
    for (const protocol of protocols) {
      for (const target of ['0.0.0.0', '[::]', '[0:0:0:0:0:0:0:0]', '0']) {
        const url = 'http://' + target + ':18090' + SMS_HTTP[protocol].callback;
        const create = await post(api + '/stub/instances', { protocol, name: 'invalid push', host, port: 35699,
          enabled: false, httpReportCallbackUrl: url });
        assert.equal(create.status, 400);
        const edited = await fetch(api + '/stub/instances/test-' + protocol, { method: 'PUT',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ httpMoCallbackUrl: url }) });
        assert.equal(edited.status, 400);
      }
      const c = createSmsClient({ ...channel(protocol), httpCallbackHost: '0.0.0.0', httpCallbackPort: port(protocol) + 10 });
      const stored:string[]=[];
      c.persistReports=async batch=>{stored.push(...batch.map(r=>r.msgId));};
      try {
        await c.connect();
        const res = await fetch(push(protocol) + '?' + new URLSearchParams(protocol === 'http_plain'
          ? { Mobile: phone, MsgId: '0000123', Stat: 'DELIVRD', ChnlNo: '00000', RptTime: '20261228224000000' }
          : { op: 'dr', sa: phone, id: '0000123', su: 'DELIVRD', di: '1' }));
        assert.equal(res.status, 200);
        assert.equal(await res.text(), '0');
        assert.deepEqual(stored,['0000123']);
      } finally { await c.disconnect(); }
    }
  });

  it('Plain returns per-number results, isolates pull queues, respects maxcnt, needstat and JSON submits', async () => {
    const url = base('http_plain') + '/plain/';
    const data = await (await post(url + 'SmsJson.php', { ...plain, mobile: [phone, 'bad', second].join(','),
      msg: message, needstat: 1, extrano: '888', serialno: 'order-一' })).json();
    assert.equal(data.SerialNo, 'order-一');
    assert.deepEqual(data.Rets.map((r: { RetCode: string }) => r.RetCode), ['0', '107', '0']);
    assert.match(data.Rets[0].MsgId, /^\d{20}$/);
    assert.notEqual(data.Rets[0].MsgId, data.Rets[2].MsgId);
    assert.equal((await post(api + '/mock/http_plain/push-mo', mo)).status, 200);
    const denied = await (await form(url + 'rpt.php', { ...plain, passwd: 'wrong' })).json();
    assert.equal(denied.success, false);
    const pull = async (file: string) => (await (await form(url + file, { ...plain, maxcnt: '1' })).json()).data;
    assert.equal((await pull('mo.php'))[0].cont, mo.content);
    assert.deepEqual(await pull('mo.php'), []);
    for (const index of [0, 2]) {
      const rows = await pull('rpt.php');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, data.Rets[index].MsgId);
      assert.equal(rows[0].phone, data.Rets[index].Mobile);
      assert.equal(rows[0].stat, 'DELIVRD');
      assert.equal(rows[0].serialno, 'order-一');
    }
    const noRpt = await fetch(url + 'SmsMt.php?' + new URLSearchParams({ ...plain, mobile: phone, msg: message, needstat: '0' }));
    assert.equal((await noRpt.json()).RetCode, '0');
    assert.deepEqual(await pull('rpt.php'), []);
  });

  it('Techown supports UTF-8, GBK hex and binary UTF-16BE, text and JSON replies, mixed DR/MO and fs', async () => {
    const url = base('http_techown') + '/techown/';
    const reply = await form(url + 'mt.php', { ...tech, da: phone + ';' + second, dc: '15', sm: 'D6D0CEC4', ex: 'ext' });
    const result = await reply.text();
    assert.match(result, /^id=\d{20}$/);
    await app.mockManager.pushMockMo('http_techown', mo);
    const pull = async () => (await (await form(url + 'mo.php', { ...tech, fs: '2' })).json()).data;
    const rows = await pull();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].di, '2');
    assert.equal(rows[1].su, 'DELIVRD');
    assert.equal(rows[1].sa, second);
    assert.equal(rows[1].ex, 'ext');
    assert.equal(rows[1].id, result.slice(3));
    assert.equal((await pull())[0].sm, mo.content);
    const binary = await fetch(url + 'mt.php', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...tech, da: phone, dc: '8', tf: '2', rf: '2', rd: '0' }) + '&sm=%4e%2d%65%87' });
    assert.equal((await binary.json()).success, true);
    await until(() => app.mockManager.getInbox('http_techown').filter(x => x.text === '中文').length === 3);
    assert.deepEqual(await pull(), []);
    const tooMany = await form(url + 'mt.php', { ...tech, sm: 'hi', tf: '3', da: Array(1001).fill(phone).join(';') });
    assert.equal(await tooMany.text(), 'r=9030');
    assert.equal(parseReply('http_techown', 200, '{"success":true,"id":20261228123456780001}').ids[0], '20261228123456780001');
    assert.equal(parseReply('http_techown', 200, 'r=9013').code, 9013);
    assert.notEqual(parseReply('http_plain', 200, '{"RetCode":"0","Rets":[]}').code, 0);
  });

  it('accepts a Techown reject code and retains failed pushes for authenticated recovery', async () => {
    const endpoint = api + '/stub/instances/test-http_techown';
    const url = base('http_techown') + '/techown/';
    const update = (patch: Record<string, unknown>) => fetch(endpoint, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    const fields = { ...tech, da: phone, tf: '3', sm: 'retry', rf: '2' };
    assert.equal((await update({ submitFailRate: 1, submitErrorCode: 9419 })).status, 200);
    assert.deepEqual(await (await form(url + 'mt.php', fields)).json(), { success: false, r: '9419' });
    const badCallback = base('http_plain') + '/missing';
    assert.equal((await update({ submitFailRate: 0, httpReportCallbackUrl: badCallback, httpMoCallbackUrl: badCallback })).status, 200);
    const ack = await (await form(url + 'mt.php', fields)).json();
    assert.equal(ack.success, true);
    await app.mockManager.pushMockMo('http_techown', mo);
    const recovered: { op: string; id?: string; sm?: string }[] = [];
    await until(async () => {
      const reply = await (await form(url + 'mo.php', tech)).json();
      recovered.push(...reply.data);
      return recovered.length >= 2;
    });
    assert.equal(recovered.find(r => r.op === 'dr')?.id, ack.id);
    assert.equal(recovered.find(r => r.op === 'mo')?.sm, mo.content);
    assert.deepEqual((await (await form(url + 'mo.php', tech)).json()).data, []);
  });

  it('matches the per-handler ACK rules, including success prefix and HTTP errors', () => {
    for (const protocol of protocols) for (const op of ['mo', 'dr'] as const) {
      assert.equal(acceptedPush(protocol, op, 200, 48), true);
      for (const status of [201, 204, 301, 400, 500]) assert.equal(acceptedPush(protocol, op, status, 48), false);
      for (const byte of [undefined, 32, 49, 83]) {
        assert.equal(acceptedPush(protocol, op, 200, byte), protocol !== 'http_plain' || op !== 'dr');
      }
    }
  });

  it('emits actual GET and POST parameters to an independent receiver and reads the first response byte', async () => {
    const received: { method: string; fields: Record<string, string>; raw: string; type: string }[] = [];
    let answer = '0 OK';
    const server = http.createServer(async (req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      for await (const c of req) raw += c;
      const query = new URL(req.url!, 'http://localhost').searchParams;
      const fields = Object.fromEntries(req.method === 'GET' ? query : new URLSearchParams(raw));
      received.push({ method: req.method!, raw, fields, type: req.headers['content-type'] ?? '' });
      res.end(answer);
    });
    await new Promise<void>(resolve => server.listen(0, host, resolve));
    const url = 'http://' + host + ':' + (server.address() as { port: number }).port + '/callback?keep=1';
    const update = async (protocol: SmsHttpProtocol, data: Record<string, unknown>) =>
      fetch(api + '/stub/instances/test-' + protocol, { method: 'PUT',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const dest = { httpReportCallbackUrl: url, httpMoCallbackUrl: url };
    const plainSend = (mobile = phone) => form(base('http_plain') + '/plain/SmsMt.php',
      { ...plain, mobile, msg: message, serialno: 'batch +&=单' });
    const key = 'push-only +&=';
    try {
      const saved = await update('http_plain', { ...dest, httpSmsPushMethod: 'p', httpPlainPushUser: 'push-user',
        httpPlainPushPassword: key });
      assert.equal(saved.status, 200);
      const cfg = await saved.json();
      assert.equal(cfg.httpPlainPushPasswordSet, true);
      assert.equal(cfg.httpPlainPushPassword, undefined);
      assert.ok(!JSON.stringify(app.mockManager.getStatuses()).includes(key));
      assert.equal((await update('http_plain', { httpMoCallbackUrl: url + '&other=1' })).status, 400);

      const ack = await (await plainSend()).json();
      await until(() => received.length === 1);
      const dr = received[0];
      assert.equal(dr.method, 'POST');
      assert.match(dr.type, /^application\/x-www-form-urlencoded/);
      assert.match(dr.fields.RptTime, /^\d{14,17}$/);
      assert.deepEqual(dr.fields, { IUser: 'push-user', IPass: key, MsgId: ack.Rets[0].MsgId,
        Mobile: phone, RptTime: dr.fields.RptTime, Stat: 'DELIVRD', StatLst: 'DELIVRD', SerialNo: 'batch +&=单' });
      await app.mockManager.pushMockMo('http_plain', mo);
      await until(() => received.length === 2);
      const m = received[1];
      assert.equal(m.method, 'GET');
      assert.match(m.fields.MsgId, /^\d{20}$/);
      assert.deepEqual(m.fields, { keep: '1', IUser: 'push-user', IPass: key, MsgId: m.fields.MsgId, Mobile: phone,
        MoTime: m.fields.MoTime, ServiceNo: mo.destId, MsgCont: mo.content });
      const multi = [phone, second, '13800130003'].join(',');
      await update('http_plain', { httpPlainBatchSize: 2 });
      const multiAck = await (await plainSend(multi)).json();
      await until(() => received.length === 4);
      const packets = received.slice(2).map(p => JSON.parse(p.raw)).sort((a, b) => b.TtlCnt - a.TtlCnt);
      assert.deepEqual(packets.map(p => p.TtlCnt), [2, 1]);
      assert.equal(packets[0].IPass, key);
      assert.deepEqual(packets.flatMap(p => p.Lists.map((r: Record<string, string>) => r.MsgId)),
        multiAck.Rets.map((r: Record<string, string>) => r.MsgId));
      assert.equal(packets[1].Lists[0].SerialNo, 'batch +&=单');
      assert.equal(packets[0].Lists[0].StatLst, undefined);
      await update('http_plain', { httpPlainBatchSize: 0, httpSmsPushMethod: 'gp' });
      answer = 'SUCCESS';
      const failed = await (await plainSend()).json();
      await until(() => received.length === 5);
      assert.equal(received[4].method, 'GET');
      const fallback: Record<string, string>[] = [];
      await until(async () => {
        fallback.push(...(await (await form(base('http_plain') + '/plain/rpt.php', plain)).json()).data);
        return fallback.length > 0;
      });
      assert.deepEqual(fallback.map(r => r.id), [failed.Rets[0].MsgId]);

      await update('http_techown', { ...dest, httpSmsPushMethod: 'p' });
      const t = await (await form(base('http_techown') + '/techown/mt.php', { ...tech, rf: '2', tf: '3',
        da: phone + ';' + second, sa: '88', ex: 'ext-1', sm: '中文' })).json();
      await until(() => received.length === 7);
      const batch = received.slice(5);
      assert.deepEqual(batch.map(p => p.fields.sa).sort(), [phone, second]);
      for (const p of batch) {
        assert.equal(p.method, 'POST');
        assert.match(p.fields.sd, /^\d{14}$/);
        assert.deepEqual(p.fields, { op: 'dr', id: t.id, ex: 'ext-1', stlst: 'DELIVRD', da: '88',
          sa: p.fields.sa, sd: p.fields.sd, dd: p.fields.sd, su: 'DELIVRD', di: '1', rp: '0' });
      }
      await app.mockManager.pushMockMo('http_techown', { ...mo, content: '中文🙂' });
      await until(() => received.length === 8);
      const up = received[7];
      assert.equal(up.method, 'POST');
      assert.match(up.fields.id, /^\d{20}$/);
      assert.deepEqual(up.fields, { op: 'mo', dc: '8', id: up.fields.id, sd: up.fields.sd, da: mo.destId,
        sa: phone, sm: '4e2d6587d83dde42' });
      await update('http_techown', { httpSmsPushMethod: 'g' });
      const intl = await (await form(base('http_techown') + '/techown/mt.php', { ...tech,
        rf: '2', tf: '3', da: '0086' + phone, sm: '测试' })).json();
      assert.equal(intl.success, true);
      await until(() => received.length === 9);
      const international = received[8];
      assert.equal(international.method, 'GET');
      assert.equal(international.fields.keep, '1');
      assert.equal(international.fields.sa, '86' + phone);
      assert.equal(international.fields.id, intl.id);
      assert.equal(international.fields.ex, undefined);
      assert.ok(!(await (await fetch(api + '/packets?limit=100')).text()).includes(key));
    } finally {
      for (const protocol of protocols) await update(protocol, { httpReportCallbackUrl: '', httpMoCallbackUrl: '',
        httpSmsPushMethod: 'g', httpPlainPushUser: '', httpPlainPushPassword: '', httpPlainBatchSize: 0 });
      server.closeAllConnections();
      server.close();
    }
  });

  for (const mode of ['pull', 'push']) {
    for (const protocol of protocols) {
      it(protocol + ' receives batched reports and MO via ' + mode + ', once across pooled clients', async () => {
        const callback = mode === 'push' ? push(protocol) : '';
        await app.mockManager.updateConfig('test-' + protocol, { httpReportCallbackUrl: callback, httpMoCallbackUrl: callback });
        const cfg = app.db.upsertChannel({ ...channel(protocol), httpCallbackPort: callback ? port(protocol) + 10 : 0 });
        const clients = [createSmsClient(cfg), createSmsClient(cfg)];
        const reports: DeliveryReportEvent[] = [];
        const messages: MoDeliverEvent[] = [];
        const packets: string[] = [];
        try {
          for (const c of clients) {
            c.onReport = event => reports.push(event);
            c.onDeliver = event => messages.push(event);
            c.onPacket = p => packets.push(p.frame.toString());
          }
          await Promise.all(clients.map(c => c.connect()));
          const ack = await clients[1].submit(input);
          assert.equal(ack.result, 0);
          assert.equal(ack.returnedSmsCount, 2);
          await app.mockManager.pushMockMo(protocol, mo);
          await until(() => reports.length >= 2 && messages.length >= 1);
          assert.deepEqual(reports.map(r => r.destPhone).sort(), [phone, second]);
          assert.ok(reports.every(r => r.msgId === ack.msgId && r.isDelivered && !r.isDuplicate));
          assert.equal(messages[0].text, mo.content);
          assert.equal(messages[0].channelId, cfg.id);
          assert.equal(messages.length, 1);
          assert.ok(packets.every(packet => !packet.includes(password)));
          if (callback) {
            assert.equal((await post(callback, { op: 'dr', id: 'bad' })).status, 400);
            const rpt = reports.find(r => r.destPhone === phone)!;
            const dupe = protocol === 'http_plain' ? { op: 'dr', id: rpt.smsId, stat: 'DELIVRD', phone }
              : { op: 'dr', id: rpt.smsId, su: 'DELIVRD', sa: phone, di: '1' };
            assert.equal(await (await post(callback, [dupe])).text(), '0');
            assert.equal(reports.at(-1)?.isDuplicate, true);
          }
        } finally {
          await Promise.all(clients.map(c => c.disconnect()));
        }
      });
    }
  }

  it('accepts independent Plain Lists, rejects malformed batches atomically and answers native GET with 0', async () => {
    const client = createSmsClient(channel('http_plain'));
    const reports: DeliveryReportEvent[] = [];
    const messages: MoDeliverEvent[] = [];
    const frames: string[] = [];
    client.onReport = event => reports.push(event);
    client.onDeliver = event => messages.push(event);
    client.onPacket = p => frames.push(p.frame.toString());
    const cb = push('http_plain');
    try {
      await app.mockManager.updateConfig('test-http_plain', { reportDelayMs: 300, httpPlainBatchSize: 10 });
      await client.connect();
      const ack = await client.submit(input);
      const ids = frames.map(f => JSON.parse(f)).find(p => p.commandName.endsWith('SUBMIT_RESP')).body.ids;
      const Lists = ids.map((MsgId: string, i: number) => ({
        MsgId, Mobile: i ? second : phone, Stat: i ? 'UNDELIV' : 'DELIVRD', RptTime: '20261228131415001',
      }));
      assert.equal((await post(cb, { TtlCnt: 3, Lists })).status, 400);
      assert.equal((await post(cb, { TtlCnt: 2, Lists: [Lists[0], {}] })).status, 400);
      assert.equal(reports.length, 0);
      const result = await fetch(cb, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: JSON.stringify({ IUser: 'client', IPass: 'hidden-secret', TtlCnt: 2, Lists }) });
      assert.equal(await result.text(), '0');
      assert.deepEqual(reports.map(r => [r.msgId, r.isDelivered]), [[ack.msgId, true], [ack.msgId, false]]);
      const up = await fetch(cb + '?' + new URLSearchParams({ IUser: 'client', IPass: 'hidden-secret',
        ServiceNo: '1069', Mobile: phone, MsgId: '0000123', MsgCont: 'OK + 中文&🙂', MoTime: '20261228131415001' }));
      assert.equal(await up.text(), '0');
      assert.equal(messages[0].msgId, '0000123');
      assert.equal(messages[0].text, 'OK + 中文&🙂');
      assert.ok(frames.every(f => !f.includes('hidden-secret')));
      await until(() => reports.length >= 4);
      assert.deepEqual(reports.slice(2).map(r => r.isDuplicate), [true, true]);
    } finally {
      await client.disconnect();
      await app.mockManager.updateConfig('test-http_plain', { reportDelayMs: 0, httpPlainBatchSize: 0 });
    }
  });

  it('decodes native Techown MO regardless of the pull option and rejects invalid hex and UTF-16', async () => {
    const client = createSmsClient({ ...channel('http_techown'), httpTechownMoHex: false });
    const messages: MoDeliverEvent[] = [];
    client.onDeliver = event => messages.push(event);
    const cb = push('http_techown');
    const fields = { op: 'mo', id: '01023', sd: '20261228131415', sa: phone, da: '1069', dc: '8' };
    try {
      await client.connect();
      for (const sm of ['123', 'ABXZ', 'd800']) {
        assert.equal((await form(cb, { ...fields, sm })).status, 400);
      }
      assert.equal(messages.length, 0);
      assert.equal(await (await form(cb, { ...fields, sm: '4E2D6587D83DDE42' })).text(), '0');
      assert.equal(messages[0].text, '中文🙂');
      assert.equal(messages[0].msgId, '01023');
      assert.equal((await fetch(cb + '/wrong')).status, 404);
    } finally { await client.disconnect(); }
  });

  it('sends long content unsplit, matches the inbox and tracks failed reports', async () => {
    for (const protocol of protocols) {
      await app.mockManager.updateConfig('test-' + protocol, { reportFailRate: 1, reportDelayMs: 80 });
      const res = await post(api + '/send-single', { channelId: protocol, phone, content: message, waitReportMs: 3000 });
      const result = await res.json();
      assert.equal(result.success, true, JSON.stringify(result.error));
      assert.equal(result.segmentResults.length, 1);
      assert.equal(result.segmentResults[0].reportStatus, 'UNDELIV');
      assert.equal(result.exactMatch, true);
      await app.mockManager.updateConfig('test-' + protocol, { reportFailRate: 0, reportDelayMs: 10 });
    }
  });

  it('tracks both HTTP channels in a multi-worker load test, including MO and per-recipient delivery', async () => {
    const run = await post(api + '/load-tests/start', {
      channelIds: protocols, loadMode: 'constant', targetQps: 30, durationSec: 2, loadWorkers: 2,
      connectionsPerChannel: 3, drainTimeoutSec: 3, batchPhonesPerSubmit: 3,
      scenarios: [{ templateId: 'tpl-normal-otp', customContent: message, weight: 1 }],
    });
    assert.equal(run.status, 201);
    const id = (await run.json()).id;
    await wait(350);
    for (const protocol of protocols) await app.mockManager.pushMockMo(protocol, mo);
    await until(async () => !(await (await fetch(api + '/load-tests/active')).json()).running, 12000);
    const { run: detail } = await (await fetch(api + '/load-tests/' + id)).json();
    const s = detail.summary;
    assert.equal(detail.status, 'completed');
    assert.equal(s.submitSuccessRate, 100);
    assert.ok(s.totalReturnedSmsIds > 0);
    assert.equal(s.totalReportsDelivered, s.totalReturnedSmsIds);
    assert.equal(s.totalReportsUnique, s.totalReportsDelivered);
    const inbox = await (await fetch(api + '/receipts?runId=' + id)).json();
    assert.equal(inbox.total, s.totalReportsUnique);
    assert.equal(inbox.late, 0);
    for (const protocol of protocols) assert.ok(app.mockManager.getMoInbox(protocol).some(m => m.text === mo.content));
  });

  it('joins late Plain callbacks after closing all submit sockets, independently of packet capture', async () => {
    const protocol = 'http_plain';
    const cb = push(protocol);
    const config = app.db.upsertChannel({ ...channel(protocol), httpCallbackPort: port(protocol) + 10 });
    const stub = 'test-' + protocol;
    await app.mockManager.updateConfig(stub, { httpReportCallbackUrl: '', reportDelayMs: 0 });
    const pull = async () => (await (await form(base(protocol) + '/plain/rpt.php', plain)).json()).data;
    await pull();
    const run = await post(api + '/load-tests/start', {
      channelIds: [protocol], loadMode: 'fixed_count', targetQps: 10, totalMessages: 1,
      connectionsPerChannel: 1, drainTimeoutSec: 0, enableReportTracking: true, loadWorkers: 1,
      batchPhonesPerSubmit: 2, packetCaptureMode: 'off',
      scenarios: [{ templateId: 'tpl-normal-otp', customContent: '测试补记', weight: 1 }],
    });
    assert.equal(run.status, 201);
    const id = (await run.json()).id;
    await until(async () => !(await (await fetch(api + '/load-tests/active')).json()).running);
    const detail = () => app.db.getTestRunDetail(id)!;
    assert.equal(detail().run.summary?.totalReportsReceived, 0);
    const originals = JSON.stringify(detail().snapshots);
    const [a,b] = await pull();
    assert.ok(a && b);
    const send = async (MsgId: string, Mobile: string, Stat = 'DELIVRD') => {
      const res = await fetch(cb + '?' + new URLSearchParams({ MsgId, Mobile, Stat, IPass: 'never-logged' }));
      assert.equal(await res.text(), '0');
    };
    try {
      await app.channelPool.connectChannel(config);
      await send(a.id, '123456');
      const unmatched = await (await fetch(api + '/receipts?state=unmatched&messageId=' + a.id)).json();
      assert.equal(unmatched.total, 1);
      assert.equal(unmatched.items[0].runId, null);
      assert.ok(!JSON.stringify(unmatched).includes('never-logged'));
      assert.equal(detail().run.summary?.totalReportsReceived, 0);
      await send(a.id, a.phone);
      await send(a.id, a.phone);
      await send(a.id, a.phone, 'UNDELIV');
      await send(b.id, b.phone, 'UNDELIV');
      const after = detail();
      const summary = after.run.summary!;
      assert.deepEqual([summary.totalReportsReceived, summary.totalReportsUnique, summary.totalReportsDuplicate,
        summary.totalReportsDelivered, summary.totalReportsFailed, summary.pendingReports, summary.totalBilledCost,
        summary.lateReports, summary.reportRecoveryRate, summary.duplicateReportRate, summary.reportDeliveryRate],
        [4,2,1,0,2,0,2,2,100,25,0]);
      assert.equal(summary.totalReportCorrections, 1);
      assert.equal(summary.totalReportConflicts, 1);
      assert.equal(summary.errorCodes['http_plain:RPT_UNDELIV'], 2);
      assert.equal(summary.channelMetrics[0].reportsReceived, 2);
      const exportUrl = api + '/load-tests/' + id + '/export?format=';
      const csv = await (await fetch(exportUrl + 'csv')).text();
      assert.match(csv, /唯一回执,重复推送,待回收,迟到补记/);
      assert.match(csv, /,2,1,0,2,\d{4}-/);
      assert.match(await (await fetch(exportUrl + 'html')).text(), /迟到补记 2/);
      assert.equal(JSON.stringify(after.snapshots), originals);
      const matches = await (await fetch(api + '/receipts?state=late&runId=' + id + '&limit=1')).json();
      assert.deepEqual([matches.total, matches.duplicates, matches.items.length], [2,1,1]);
      const conflicts = await (await fetch(api + '/receipts?state=conflict&runId=' + id)).json();
      assert.equal(conflicts.items[0].hits, 3);
      assert.equal(conflicts.items[0].status, 'UNDELIV');
      assert.match(csv, /状态冲突,状态修正/);
      assert.match(csv, /http_plain:RPT_UNDELIV,2/);
      assert.match(await (await fetch(exportUrl + 'html')).text(), /修正 1/);
      const history = await (await fetch(api + '/receipts/' + conflicts.items[0].receiptId + '/history')).json();
      assert.deepEqual(history.items.map((x: {action: string}) => x.action), ['applied','duplicate','initial']);
      assert.ok(!JSON.stringify(history).includes(a.phone));
      assert.equal((await fetch(api + '/receipts?limit=0')).status, 400);
      assert.equal((await post(api + '/receipts/associate', { runId: id, channelId: protocol,
        targets: [{ id: a.id, phone: a.phone }] })).status, 409);
    } finally {
      await app.channelPool.disconnectChannel(protocol);
      await app.mockManager.updateConfig(stub, { httpReportCallbackUrl: cb });
    }
  });

  it('backfills an old run via explicit message IDs, without taking over another run or leaking numbers', async () => {
    const previous = app.db.listTestRuns().find(r => r.config.enableReportTracking && r.summary?.totalReturnedSmsIds);
    assert.ok(previous?.summary);
    const original = previous.summary;
    const runId = 'legacy-receipts';
    app.db.insertTestRun({ ...previous, id: runId, summary: { ...original, totalReportsUnique: 0, totalReportsReceived: 0,
      totalReportsFailed: 0, totalReportsDelivered: 0, totalReportsDuplicate: 0, lateReports: 0, pendingReports: 2 } });
    const target = { id: '00001200009990000001', phone };
    const payload = { runId, channelId: 'http_plain', targets: [target] };
    app.db.receipts.write([{ type: 'receipt', at: new Date().toISOString(), report: {
      protocol: 'http_plain', channelId: 'http_plain', msgId: target.id, destPhone: phone, stat: 'DELIVRD',
      srcId: '', errCode: 0, isDelivered: true,
    } }]);
    const endpoint = api + '/receipts/associate';
    assert.equal((await post(endpoint, { ...payload, targets:[{ ...target, id: 123 }] })).status, 400);
    assert.equal((await post(endpoint, { ...payload, channelId:'wrong' })).status, 409);
    assert.deepEqual(await (await post(endpoint, payload)).json(), { registered: 1, credited: 1 });
    assert.deepEqual(await (await post(endpoint, payload)).json(), { registered: 0, credited: 0 });
    const details = await (await fetch(api + '/receipts?runId=' + runId + '&phone=' + phone)).json();
    assert.equal(details.total, 1);
    assert.equal(details.items[0].phone,'138****0001');
    assert.equal(app.db.getTestRunDetail(runId)?.run.summary?.lateReports, 1);
  });

  it('buffers an early push until the HTTP response, decodes optional Techown MO hex', async () => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'HEAD') return res.end();
      req.resume();
      const cb = push('http_techown');
      await post(cb, { data: [{ op: 'dr', sa: phone, su: 'DELIVRD', id: 'first', di: 1 },
        { op: 'mo', sa: phone, da: '1069', sm: '4e2d6587' }] });
      res.end('id=first');
    });
    await new Promise<void>(resolve => server.listen(0, host, resolve));
    const cfg: ChannelConfig = { ...channel('http_techown'), port: (server.address() as { port: number }).port, httpTechownMoHex: true };
    const client = createSmsClient(cfg);
    const reports: string[] = [];
    const mos: string[] = [];
    client.onReport = r => reports.push(r.msgId);
    client.onDeliver = m => mos.push(m.text);
    try {
      await client.connect();
      const ack = await client.submit({ ...input, destPhones: undefined });
      assert.equal(ack.msgId, 'first');
      await until(() => reports.length > 0);
      assert.deepEqual(reports, ['first']);
      assert.deepEqual(mos, ['中文']);
    } finally {
      await client.disconnect();
      server.closeAllConnections();
      server.close();
    }
  });
});
