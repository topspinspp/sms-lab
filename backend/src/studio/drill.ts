import type { ReceiptPolicy } from '@sms-lab/shared';
import { SmsLabDatabase } from '../db/database.js';
export function drill(policy: ReceiptPolicy): Record<string, unknown>[] {
  const lab = new SmsLabDatabase(':memory:');
  try {
    const c = lab.listChannels()[0];
    if (!c) throw Error('缺少演练通道');
    lab.upsertChannel({ ...c, receiptPolicy: policy, receiptTimeOrder: true });
    const seq = ['FAIL', 'FAIL', 'DELIVRD', 'OLD', 'REJECTD'];
    return seq.map((stat, i) => {
      const doneTime = '2026010112000' + [1, 1, 3, 2, 4][i];
      lab.receipts.write([
        {
          type: 'receipt',
          at: new Date(Date.now() + 1000 * i).toISOString(),
          report: {
            channelId: c.id,
            protocol: c.protocol,
            msgId: 'DEMO',
            stat,
            doneTime,
            destPhone: '12345',
            srcId: '',
            errCode: 0,
            cost: 1,
            isDelivered: stat === 'DELIVRD',
          },
        },
      ]);
      return {
        stat,
        doneTime,
        ...lab.studioConnection
          .prepare(
            'SELECT status,hits,conflicts,corrections,cost,pendingId FROM delivery_receipts WHERE messageId=?',
          )
          .get('DEMO'),
      };
    });
  } finally {
    lab.close();
  }
}
