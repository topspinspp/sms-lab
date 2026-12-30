// Synthetic data only. Never open SMS_LAB_DB_PATH or start a network listener.
import { SmsLabDatabase } from '../backend/dist/db/database.js';
import { mkdtempSync, statSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';

const count = Number(process.env.BENCH_ROWS || 200000);
assert(Number.isSafeInteger(count) && count >= 10000 && count <= 5000000);
const dir = mkdtempSync(join(tmpdir(), 'sms-storage-'));
const file = join(dir, 'bench.db');
const db = new SmsLabDatabase(file);
const run = 'bench';
const channelId = 'synthetic',
  protocol = 'http_plain';
const ledger = db.receipts;
function timed(fn, n = 9) {
  fn();
  const times = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    fn();
    times.push(performance.now() - t);
  }
  return +times.sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(3);
}
function insert(start, end, size) {
  const events = [];
  const t = performance.now();
  for (let i = start; i < end; i++) {
    const msgId = String(i).padStart(20, '0'),
      destPhone = '138' + String(i).padStart(8, '0');
    const at = new Date(1800000000000 + i).toISOString();
    events.push(
      { type: 'targets', protocol, channelId, targets: [{ id: msgId, phone: destPhone }] },
      {
        type: 'receipt',
        at,
        report: { channelId, protocol, msgId, destPhone, isDelivered: true, stat: 'DELIVRD', cost: 1 },
      }
    );
    while (events.length >= size) ledger.write(events.splice(0, size), run);
  }
  if (events.length) ledger.write(events, run);
  return Math.round(performance.now() - t);
}
try {
  const size = process.env.BENCH_SINGLE === '1' ? 1 : 256;
  const write10k = insert(0, 10000, size);
  const rest = insert(10000, count, 256);
  const list = (args) => ledger.list({ offset: 0, limit: 30, ...args });
  assert.equal(list({}).total, count);
  assert.equal(list({ protocol }).total, count);
  assert.equal(list({ state: 'pending' }).total, 0);
  const messageId = '00000000000000000111';
  assert.equal(list({ messageId }).total, 1);
  console.log(
    JSON.stringify({
      count,
      size,
      write10k,
      rest,
      all: timed(() => list({})),
      protocol: timed(() => list({ protocol })),
      id: timed(() => list({ messageId })),
      pending: timed(() => list({ state: 'pending' })),
      bytes: statSync(file).size,
    })
  );
} finally {
  db.close();
  for (const f of [file, file + '-wal', file + '-shm']) {
    try {
      unlinkSync(f);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  rmdirSync(dir);
}
