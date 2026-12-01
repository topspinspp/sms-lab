import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createSmsLabApp } from '../index.js';
import {
  decodeCmppHeader,
  decodeCmppSubmitResp,
  encodeCmppConnect,
  encodeCmppDeliverResp,
  encodeCmppSubmit,
} from '../protocols/cmpp/codec.js';
import { CMPP_CMD } from '../protocols/cmpp/constants.js';
import { LengthPrefixedFrameParser } from '../protocols/frame-parser.js';
import {
  decodeSgipHeader,
  decodeSgipResultResp,
  encodeSgipBind,
  encodeSgipResultResp,
  encodeSgipSubmit,
} from '../protocols/sgip/codec.js';
import { SGIP_CMD } from '../protocols/sgip/constants.js';
import {
  decodeSmgpDeliver,
  decodeSmgpHeader,
  decodeSmgpSubmitResp,
  encodeSmgpDeliverResp,
  encodeSmgpLogin,
  encodeSmgpSubmit,
} from '../protocols/smgp/codec.js';
import { SMGP_CMD } from '../protocols/smgp/constants.js';

interface BenchResult {
  protocol: string;
  mode: string;
  totalSent: number;
  totalResps: number;
  totalReports: number;
  elapsedMs: number;
  submitTps: number;
  reportTps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

async function benchCmpp(port: number, conns: number, totalMsgs: number, mode: string): Promise<BenchResult> {
  const perConn = Math.floor(totalMsgs / conns);
  const actualTotal = perConn * conns;
  const latencies: number[] = [];
  let resps = 0;
  let reports = 0;

  const sockets: net.Socket[] = [];
  const parsers: LengthPrefixedFrameParser[] = [];
  const sentTimes: Map<number, number>[] = [];

  await Promise.all(
    Array.from({ length: conns }, (_, c) => {
      return new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.setNoDelay(true);
        const parser = new LengthPrefixedFrameParser(12, 65536);
        const map = new Map<number, number>();
        sockets[c] = sock;
        parsers[c] = parser;
        sentTimes[c] = map;

        let handshaken = false;
        sock.once('error', reject);
        sock.once('connect', () => {
          sock.write(
            encodeCmppConnect({
              sequenceId: 1,
              sourceAddr: '100001',
              sharedSecret: 'mock-secret',
              version: 'cmpp2',
            })
          );
        });
        sock.on('data', (chunk) => {
          parser.pushInto(chunk, (frame) => {
            const hdr = decodeCmppHeader(frame);
            if (!handshaken && hdr.commandId === CMPP_CMD.CONNECT_RESP) {
              handshaken = true;
              resolve();
              return;
            }
            if (hdr.commandId === CMPP_CMD.SUBMIT_RESP) {
              const r = decodeCmppSubmitResp(frame, 'cmpp2');
              const t0 = map.get(r.sequenceId);
              if (t0 !== undefined) {
                latencies.push(performance.now() - t0);
                map.delete(r.sequenceId);
              }
              resps++;
            } else if (hdr.commandId === CMPP_CMD.DELIVER) {
              reports++;
              sock.write(
                encodeCmppDeliverResp(
                  {
                    sequenceId: hdr.sequenceId,
                    msgId: frame.subarray(12, 20),
                    result: 0,
                  },
                  'cmpp2'
                )
              );
            }
          });
        });
      });
    })
  );

  // Pre-build submit packet templates per connection to avoid client-side encode bottleneck
  const payload = Buffer.from('Hello carrier stub benchmark!', 'ascii');
  const packets: Buffer[][] = Array.from({ length: conns }, () => {
    const arr: Buffer[] = new Array(perConn);
    for (let i = 0; i < perConn; i++) {
      arr[i] = encodeCmppSubmit(
        {
          sequenceId: i + 10,
          msgId: Buffer.alloc(8),
          pkTotal: 1,
          pkNumber: 1,
          registeredDelivery: 1,
          msgLevel: 1,
          serviceId: 'SMSLAB',
          feeUserType: 2,
          feeTerminalId: '',
          tpPid: 0,
          tpUdhi: 0,
          msgFmt: 0,
          msgSrc: '100001',
          feeType: '01',
          feeCode: '000000',
          validTime: '',
          atTime: '',
          srcId: '10690000',
          destTerminalIds: ['13800138000'],
          msgContent: payload,
          reserveOrLinkId: '',
        },
        'cmpp2'
      );
    }
    return arr;
  });

  const tStart = performance.now();
  const batchSize = 200;
  for (let offset = 0; offset < perConn; offset += batchSize) {
    const end = Math.min(perConn, offset + batchSize);
    for (let c = 0; c < conns; c++) {
      const now = performance.now();
      const map = sentTimes[c];
      for (let i = offset; i < end; i++) {
        map.set(i + 10, now);
      }
      sockets[c].write(Buffer.concat(packets[c].slice(offset, end)));
    }
    // Brief event-loop yield between chunks so sockets drain cleanly
    await new Promise<void>((r) => setImmediate(r));
  }

  const deadline = performance.now() + 15000;
  while ((resps < actualTotal || reports < actualTotal) && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const elapsedMs = performance.now() - tStart;

  for (const s of sockets) s.destroy();
  latencies.sort((a, b) => a - b);

  return {
    protocol: 'CMPP 2.0',
    mode,
    totalSent: actualTotal,
    totalResps: resps,
    totalReports: reports,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    submitTps: Math.round((resps / elapsedMs) * 1000),
    reportTps: Math.round((reports / elapsedMs) * 1000),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  };
}

async function benchSmgp(port: number, conns: number, totalMsgs: number, mode: string): Promise<BenchResult> {
  const perConn = Math.floor(totalMsgs / conns);
  const actualTotal = perConn * conns;
  const latencies: number[] = [];
  let resps = 0;
  let reports = 0;

  const sockets: net.Socket[] = [];
  const sentTimes: Map<number, number>[] = [];

  await Promise.all(
    Array.from({ length: conns }, (_, c) => {
      return new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.setNoDelay(true);
        const parser = new LengthPrefixedFrameParser(12, 65536);
        const map = new Map<number, number>();
        sockets[c] = sock;
        sentTimes[c] = map;

        let handshaken = false;
        sock.once('error', reject);
        sock.once('connect', () => {
          sock.write(
            encodeSmgpLogin({
              sequenceId: 1,
              clientId: '100004',
              sharedSecret: 'mock-secret',
            })
          );
        });
        sock.on('data', (chunk) => {
          parser.pushInto(chunk, (frame) => {
            const hdr = decodeSmgpHeader(frame);
            if (!handshaken && hdr.requestId === SMGP_CMD.LOGIN_RESP) {
              handshaken = true;
              resolve();
              return;
            }
            if (hdr.requestId === SMGP_CMD.SUBMIT_RESP) {
              const r = decodeSmgpSubmitResp(frame);
              const t0 = map.get(r.sequenceId);
              if (t0 !== undefined) {
                latencies.push(performance.now() - t0);
                map.delete(r.sequenceId);
              }
              resps++;
            } else if (hdr.requestId === SMGP_CMD.DELIVER) {
              reports++;
              const d = decodeSmgpDeliver(frame);
              sock.write(
                encodeSmgpDeliverResp({
                  sequenceId: d.sequenceId,
                  msgId: d.msgId,
                  status: 0,
                })
              );
            }
          });
        });
      });
    })
  );

  const payload = Buffer.from('Hello SMGP stub benchmark!', 'ascii');
  const packets: Buffer[][] = Array.from({ length: conns }, () => {
    const arr: Buffer[] = new Array(perConn);
    for (let i = 0; i < perConn; i++) {
      arr[i] = encodeSmgpSubmit({
        sequenceId: i + 10,
        msgType: 6,
        needReport: 1,
        priority: 1,
        serviceId: 'SMSLAB',
        feeType: '00',
        feeCode: '000000',
        fixedFee: '000000',
        msgFormat: 0,
        validTime: '',
        atTime: '',
        srcTermId: '10690000',
        chargeTermId: '',
        destTermIds: ['13800138000'],
        msgContent: payload,
        reserve: '',
        tlvs: [],
      });
    }
    return arr;
  });

  const tStart = performance.now();
  const batchSize = 200;
  for (let offset = 0; offset < perConn; offset += batchSize) {
    const end = Math.min(perConn, offset + batchSize);
    for (let c = 0; c < conns; c++) {
      const now = performance.now();
      const map = sentTimes[c];
      for (let i = offset; i < end; i++) {
        map.set(i + 10, now);
      }
      sockets[c].write(Buffer.concat(packets[c].slice(offset, end)));
    }
    await new Promise<void>((r) => setImmediate(r));
  }

  const deadline = performance.now() + 15000;
  while ((resps < actualTotal || reports < actualTotal) && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const elapsedMs = performance.now() - tStart;

  for (const s of sockets) s.destroy();
  latencies.sort((a, b) => a - b);

  return {
    protocol: 'SMGP 3.0',
    mode,
    totalSent: actualTotal,
    totalResps: resps,
    totalReports: reports,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    submitTps: Math.round((resps / elapsedMs) * 1000),
    reportTps: Math.round((reports / elapsedMs) * 1000),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  };
}

async function benchSgip(
  port: number,
  cbPort: number,
  conns: number,
  totalMsgs: number,
  mode: string
): Promise<BenchResult> {
  const perConn = Math.floor(totalMsgs / conns);
  const actualTotal = perConn * conns;
  const latencies: number[] = [];
  let resps = 0;
  let reports = 0;

  const cbServer = net.createServer((sock) => {
    sock.setNoDelay(true);
    const parser = new LengthPrefixedFrameParser(20, 65536);
    sock.on('data', (chunk) => {
      sock.cork();
      try {
        parser.pushInto(chunk, (frame) => {
          const hdr = decodeSgipHeader(frame);
          if (hdr.commandId === SGIP_CMD.BIND) {
            sock.write(
              encodeSgipResultResp(SGIP_CMD.BIND_RESP, { seq: hdr.seq, result: 0, reserve: '' })
            );
          } else if (hdr.commandId === SGIP_CMD.REPORT) {
            reports++;
            sock.write(
              encodeSgipResultResp(SGIP_CMD.REPORT_RESP, { seq: hdr.seq, result: 0, reserve: '' })
            );
          }
        });
      } finally {
        if (!sock.destroyed) sock.uncork();
      }
    });
  });

  await new Promise<void>((resolve) => cbServer.listen(cbPort, '127.0.0.1', resolve));

  const sockets: net.Socket[] = [];
  const sentTimes: Map<number, number>[] = [];

  await Promise.all(
    Array.from({ length: conns }, (_, c) => {
      return new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.setNoDelay(true);
        const parser = new LengthPrefixedFrameParser(20, 65536);
        const map = new Map<number, number>();
        sockets[c] = sock;
        sentTimes[c] = map;

        let handshaken = false;
        sock.once('error', reject);
        sock.once('connect', () => {
          sock.write(
            encodeSgipBind({
              seq: { nodeId: 3000000001, timestamp: 1201120000, seqId: 1 },
              loginType: 1,
              loginName: '10003',
              loginPassword: 'mock-secret',
              reserve: '',
            })
          );
        });
        sock.on('data', (chunk) => {
          parser.pushInto(chunk, (frame) => {
            const hdr = decodeSgipHeader(frame);
            if (!handshaken && hdr.commandId === SGIP_CMD.BIND_RESP) {
              handshaken = true;
              resolve();
              return;
            }
            if (hdr.commandId === SGIP_CMD.SUBMIT_RESP) {
              const r = decodeSgipResultResp(frame);
              const t0 = map.get(r.seq.seqId);
              if (t0 !== undefined) {
                latencies.push(performance.now() - t0);
                map.delete(r.seq.seqId);
              }
              resps++;
            }
          });
        });
      });
    })
  );

  const payload = Buffer.from('Hello SGIP stub benchmark!', 'ascii');
  const packets: Buffer[][] = Array.from({ length: conns }, () => {
    const arr: Buffer[] = new Array(perConn);
    for (let i = 0; i < perConn; i++) {
      arr[i] = encodeSgipSubmit({
        seq: { nodeId: 3000000001, timestamp: 1201120000, seqId: i + 10 },
        spNumber: '10690000',
        chargeNumber: '000000000000000000000',
        userNumbers: ['13800138000'],
        corpId: '10003',
        serviceType: 'SMSLAB',
        feeType: 1,
        feeValue: '0',
        givenValue: '0',
        agentFlag: 0,
        morelatetoMTFlag: 2,
        priority: 1,
        expireTime: '',
        scheduleTime: '',
        reportFlag: 1,
        tpPid: 0,
        tpUdhi: 0,
        messageCoding: 0,
        messageType: 0,
        messageContent: payload,
        reserve: '',
      });
    }
    return arr;
  });

  const tStart = performance.now();
  const batchSize = 200;
  for (let offset = 0; offset < perConn; offset += batchSize) {
    const end = Math.min(perConn, offset + batchSize);
    for (let c = 0; c < conns; c++) {
      const now = performance.now();
      const map = sentTimes[c];
      for (let i = offset; i < end; i++) {
        map.set(i + 10, now);
      }
      sockets[c].write(Buffer.concat(packets[c].slice(offset, end)));
    }
    await new Promise<void>((r) => setImmediate(r));
  }

  const deadline = performance.now() + 15000;
  while ((resps < actualTotal || reports < actualTotal) && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const elapsedMs = performance.now() - tStart;

  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => cbServer.close(() => resolve()));
  latencies.sort((a, b) => a - b);

  return {
    protocol: 'SGIP 1.2',
    mode,
    totalSent: actualTotal,
    totalResps: resps,
    totalReports: reports,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    submitTps: Math.round((resps / elapsedMs) * 1000),
    reportTps: Math.round((reports / elapsedMs) * 1000),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  };
}

async function runSuite(stubWorkers: boolean, portOffset: number, sgipCbPort: number): Promise<BenchResult[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-lab-bench-'));
  const app = await createSmsLabApp({
    port: 0,
    dbPath: path.join(dir, 'bench.sqlite'),
    mockHost: '127.0.0.1',
    basePortOffset: portOffset,
    sgipCallbackPort: sgipCbPort,
    stubWorkers,
  });

  const modeLabel = stubWorkers ? 'worker-isolated' : 'in-process';
  try {
    app.mockManager.setAllPerformanceMode(true);
    for (const st of app.mockManager.getStatuses()) {
      await app.mockManager.updateInstance(st.id!, {
        submitDelayMs: 0,
        reportDelayMs: 10,
        sgipCallbackPoolSize: 2,
      });
    }

    const cmppPort = app.mockManager.getStatuses().find((s) => s.protocol === 'cmpp2')!.port;
    const sgipPort = app.mockManager.getStatuses().find((s) => s.protocol === 'sgip12')!.port;
    const smgpPort = app.mockManager.getStatuses().find((s) => s.protocol === 'smgp3')!.port;

    const results: BenchResult[] = [];
    results.push(await benchCmpp(cmppPort, 4, 20_000, modeLabel));
    results.push(await benchSmgp(smgpPort, 4, 20_000, modeLabel));
    results.push(await benchSgip(sgipPort, sgipCbPort, 2, 10_000, modeLabel));
    return results;
  } finally {
    await app.shutdown();
  }
}

async function main() {
  console.log('[bench:stub] Running real TCP pipelined stub benchmark (performanceMode=ON, submit+report)...');
  const inProc = await runSuite(false, 25000, 33802);
  const workerIso = await runSuite(true, 26000, 34802);
  console.table([...inProc, ...workerIso]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
