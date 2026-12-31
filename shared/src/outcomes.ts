import type { MetricsSnapshot } from './types.js';
import type { ReportBlock } from './studio.js';

const count = (v?: number): v is number => v != null && Number.isSafeInteger(v) && v >= 0;
const percent = (n: number, d: number) => (d > 0 && count(n) && n <= d ? (100 * n) / d : undefined);

// The denominator is the submitted recipient count, never the number of HTTP requests.
// A batch can contain several recipients. A multipart message can contribute several submissions.
export function outcomes(s: MetricsSnapshot, tracking: boolean) {
  const phones = s.totalSubmittedPhones,
    ids = s.totalReturnedSmsIds,
    unique = s.totalReportsUnique;
  const received = tracking || !!unique || s.totalReportsReceived > 0;
  const final = s.totalReportsDelivered + s.totalReportsFailed;
  const mismatch =
    (count(ids) && count(phones) && ids > phones) ||
    (count(unique) && count(ids) && unique > ids) ||
    (count(unique) && count(final) && final !== unique);
  const recovery = received && count(unique) && count(ids) && !mismatch ? percent(unique, ids) : undefined;
  const end =
    received && count(phones) && count(unique) && count(final) && !mismatch
      ? percent(s.totalReportsDelivered, phones)
      : undefined;
  const delivery = received && !mismatch ? percent(s.totalReportsDelivered, final) : undefined;
  return { recovery, end, delivery, mismatch, received };
}

export function businessFunnel(s: MetricsSnapshot, result: ReturnType<typeof outcomes>): ReportBlock {
  const { end, mismatch, received } = result;
  const { totalSubmittedPhones: phones, totalReturnedSmsIds: ids, totalReportsUnique: unique } = s;
  const stages = [
    ['提交号码人次', phones],
    ['返回消息标识', ids],
    ['去重回执', received ? unique : undefined],
    ['最终送达', received ? s.totalReportsDelivered : undefined],
  ] as const;
  const funnel: ReportBlock = {
    kind: 'funnel',
    title: '业务漏斗 · 各阶段占提交号码人次的比例',
    stages: stages.map(([name, n], i) => {
      const value =
        i === 3 ? end : count(n) && count(phones) && (!mismatch || i === 0) ? percent(n, phones) : undefined;
      return {
        name,
        count: count(n) ? n.toLocaleString('en-US') : '无数据',
        share: value == null ? '无数据' : value.toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%',
        ratio: value == null ? null : value / 100,
      };
    }),
  };
  return funnel;
}
