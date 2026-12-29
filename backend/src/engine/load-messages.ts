import { isSmsHttp, isPhoneNumber, csvPhone, validateCsvRecipients, RefNumGenerator, type ChannelConfig, type LoadTestConfig, type ScenarioCategory } from '@sms-lab/shared';
import {
  decodeSmsBody,
  materializePreparedSms,
  prepareSmsSegmentsFast,
  type FastPreparedSms,
} from '../protocols/codec-helper.js';
import type { SubmitSegmentInput } from '../protocols/common.js';

export interface LoadScenario {
  weight: number;
  content: string;
  category?: ScenarioCategory;
  batchSize?: number;
}

interface Scenario extends LoadScenario {
  pickWeight: number;
  personalized: boolean;
  hasPlaceholders: boolean;
  precompiled?: FastPreparedSms;
}

interface Batch {
  scenario: Scenario;
  seq: number;
  first: number;
  phones: string[];
}

export function validateRecipients(config: LoadTestConfig, channels: ChannelConfig[]): void {
  if ((config.phoneMode === 'sequence' || config.phoneMode === 'random') && !/^\d{7}$/.test(config.phonePrefix)) {
    throw new Error('号段前缀须为 7 位数字');
  }
  if (config.phoneMode === 'pool' && config.phonePool?.some((n) => !isPhoneNumber(n))) {
    throw new Error('号码池中含无效号码');
  }
  if (config.phoneMode === 'csv') validateCsvRecipients(config.csvDataPool ?? []);
  if (config.phoneMode === 'pool' && !config.phonePool?.length) {
    throw new Error('自定义号码池不能为空');
  }
  if (
    channels.some((ch) => ch.protocol === 'smpp34') &&
    config.scenarios.some((s) => (s.batchSize ?? config.batchPhonesPerSubmit ?? 1) > 1)
  ) {
    throw new Error('SMPP 通道每次只能提交一个号码，请将单包群发人数和各场景批量设为 1');
  }
}

// The two cursors count logical messages and recipients independently. Reserve a
// contiguous range before expansion, including when consecutive batch sizes differ.
export function createMessageSource(
  config: LoadTestConfig,
  scenarios: LoadScenario[],
  cursors?: BigInt64Array
) {
  const refNums = new RefNumGenerator();
  const rows = config.phoneMode === 'csv' ? config.csvDataPool! : [];
  const pool = rows.length ? rows.map(csvPhone) : config.phoneMode === 'pool' ? config.phonePool : [];
  const prefix = (config.phonePrefix || '1380013').replace(/\D/g, '').slice(0, 7) || '1380013';
  const mixed = config.rateLimitUnit === 'sms' || scenarios.some((s) => s.batchSize);
  const compiled: Scenario[] = scenarios.map((s) => {
    const hasPlaceholders = /(?<!\{)\{[a-zA-Z0-9_]+\}(?!\})/.test(s.content);
    let precompiled: FastPreparedSms | undefined;
    if (!hasPlaceholders) {
      try {
        precompiled = prepareSmsSegmentsFast(s.content, config);
      } catch {
        // Let the dispatch loop record encoding failures with the recipient.
      }
    }
    return {
      ...s,
      pickWeight: mixed ? s.weight / (s.batchSize ?? config.batchPhonesPerSubmit ?? 1) : s.weight,
      hasPlaceholders,
      personalized: hasPlaceholders && (rows.length > 0 || /(?<!\{)\{phone\}(?!\})/.test(s.content)),
      precompiled,
    };
  });
  const total = compiled.reduce((sum, s) => sum + s.pickWeight, 0);
  function pick(): Scenario {
    if (compiled.length === 1) return compiled[0];
    let r = Math.random() * total;
    for (const s of compiled) {
      if ((r -= s.pickWeight) <= 0) return s;
    }
    return compiled[compiled.length - 1];
  }

  let localSeq = 0;
  let localRecipient = 0;
  function next(channel: ChannelConfig): Batch {
    const scenario = pick();
    const count = Math.min(channel.protocol === 'http_v3' || isSmsHttp(channel.protocol) ? 1000 : 100,
      scenario.batchSize ?? config.batchPhonesPerSubmit ?? 1);
    const seq = cursors ? Number(Atomics.add(cursors, 0, 1n)) + 1 : ++localSeq;
    const first = cursors ? Number(Atomics.add(cursors, 1, BigInt(count))) : localRecipient;
    if (!cursors) localRecipient += count;
    const phones: string[] = [];
    for (let i = first; i < first + count; i++) {
      if (pool.length) phones.push(pool[i % pool.length]);
      else {
        const suffix = config.phoneMode === 'random' ? Math.floor(Math.random() * 10000) : (i + 1) % 10000;
        phones.push(prefix + String(suffix).padStart(4, '0'));
      }
    }
    return { scenario, seq, first, phones };
  }

  let cachedSec = -1;
  let time = '';
  function expand(batch: Batch, index: number): string {
    const { scenario, first, seq, phones } = batch;
    if (!scenario.hasPlaceholders) return scenario.content;
    const row = rows.length ? rows[(first + index) % rows.length] : undefined;
    const rand6 = String(Math.floor(100000 + Math.random() * 900000));
    return scenario.content.replace(/(?<!\{)\{([a-zA-Z0-9_]+)\}(?!\})/g, (full, key: string) => {
      if (key === 'seq') return String(seq);
      if (key === 'rand6') return rand6;
      if (key === 'phone') return phones[index];
      if (key === 'time') {
        const sec = Math.floor(Date.now() / 1000);
        if (sec !== cachedSec) {
          cachedSec = sec;
          time = new Date(sec * 1000).toISOString().slice(11, 19);
        }
        return time;
      }
      return row && Object.hasOwn(row, key) ? row[key] : full;
    });
  }

  function prepare(batch: Batch, channel: ChannelConfig): SubmitSegmentInput[] {
    const { phones, scenario } = batch;
    const individual = scenario.personalized && phones.length > 1;
    const v3 = channel.protocol === 'http_v3';
    const submissions: SubmitSegmentInput[] = [];
    for (let i = 0; i < (individual ? phones.length : 1); i++) {
      const destPhone = phones[i];
      const refNum = refNums.next(destPhone, config.udhMode);
      const text = expand(batch, i);
      const unsplit = isSmsHttp(channel.protocol) || (v3 && channel.httpV3NoSplitLongSms && text.length <= 1000);
      const chunks = unsplit
        ? [{ index: 1, msgFmt: 8, payloadBytes: Buffer.alloc(0) }]
        : scenario.precompiled
          ? materializePreparedSms(scenario.precompiled, refNum)
          : prepareSmsSegmentsFast(text, {
              encodingMode: config.encodingMode, udhMode: config.udhMode,
              normalizeCrlf: config.normalizeCrlf, refNum,
            }).chunks;
      for (const chunk of chunks) {
        submissions.push({
          destPhone,
          destPhones: !individual && phones.length > 1 ? phones : undefined,
          srcId: channel.spId,
          serviceId: channel.serviceId,
          msgFmt: chunk.msgFmt,
          tpUdhi: chunks.length > 1 ? 1 : 0,
          pkTotal: chunks.length,
          pkNumber: chunk.index,
          payloadBytes: chunk.payloadBytes,
          rawText: unsplit ? (config.normalizeCrlf ? text.replace(/\r\n?/g, '\n') : text) : undefined,
        });
      }
    }
    // V3 supports a different body per phone. Other protocols, and multipart
    // messages with distinct UDH headers, must keep their own submissions.
    if (individual && v3 && submissions.every((s) => s.pkTotal === 1)) {
      const recipientTexts = submissions.map((s) => s.rawText ?? decodeSmsBody(s.payloadBytes, s.msgFmt));
      return [{ ...submissions[0], destPhones: phones, recipientTexts }];
    }
    return submissions;
  }
  return { next, prepare };
}
