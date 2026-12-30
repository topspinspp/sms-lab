import { isSmsHttp, type ProtocolType } from '@sms-lab/shared';
import type { ISmsClient, DeliveryReportEvent, SubmitAck, SubmitSegmentInput } from '../protocols/common.js';

export function receiptPhone(value: string) {
  return value.trim().replace(/^\+|^00(?=\d{8,})/, '').replace(/^86(?=1\d{10}$)/, '');
}

export type ReceiptEvent =
  | { type: 'receipt'; at: string; report: DeliveryReportEvent }
  | { type: 'targets'; channelId: string; protocol: ProtocolType; category?: string;
      targets: NonNullable<SubmitAck['receiptTargets']> };

export function persistClient(client: ISmsClient, storage: import('../db/storage.js').StoragePipeline,
  seen?: Set<string>,runId?:string) {
  observeReceipts(client, event=>storage.track(storage.enqueue([event],runId),runId),seen);
  if(isSmsHttp(client.protocol)) {
    client.persistReports = reports => storage.enqueue(reports.map(report=>({
      type:'receipt' as const, report, at:new Date().toISOString()
    })),runId);
  }
}

export function observeReceipts(client: Pick<ISmsClient, 'protocol' | 'channelId' | 'onReport' | 'onReceipt'>, emit: (event: ReceiptEvent) => void, seen?: Set<string>) {
  const capture = (report: DeliveryReportEvent) => emit({ type: 'receipt', report, at: new Date().toISOString() });
  if (isSmsHttp(client.protocol)) {
    // The shared HTTP receiver also sees reports without a live submission owner.
    client.onReceipt = capture;
  } else {
    const live = client.onReport;
    client.onReport = report => {
      // Binary clients may receive the same report on multiple connections.
      if (seen && live && report.isDuplicate === undefined) {
        const key = JSON.stringify([client.channelId, report.protocol, report.smsId || report.msgId, receiptPhone(report.destPhone)]);
        report.isDuplicate = seen.has(key);
        if (seen.size >= 200_000 && !report.isDuplicate) seen.delete(seen.values().next().value!);
        seen.add(key);
      }
      capture(report);
      live?.(report);
    };
  }
}

export function submissionTargets(client: ISmsClient, ack: SubmitAck, input: SubmitSegmentInput, category?: string): ReceiptEvent {
  const phones = input.destPhones?.length ? input.destPhones : [input.destPhone];
  return { type: 'targets', protocol: client.protocol, channelId: client.channelId, category,
    targets: ack.receiptTargets ?? phones.map(phone => ({ id: ack.msgId, phone })) };
}
