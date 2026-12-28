import type { TestRunRecord } from '@sms-lab/shared';

export function isValidWebhookUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function sendRunWebhookNotification(
  webhookUrl: string,
  run: TestRunRecord
): Promise<void> {
  const url = webhookUrl.trim();
  if (!url) return;
  if (!isValidWebhookUrl(url)) {
    console.warn('[Webhook] Rejected non-HTTP(S) or invalid webhook URL:', url);
    return;
  }

  const s = run.summary;
  const slaText = s?.sla
    ? s.sla.passed
      ? '通过 (PASS)'
      : `未通过 (${s.sla.reasons.join('；')})`
    : '未启用';

  const summaryText =
    `[SMS-Lab 压测完成通知]\n` +
    `任务: ${run.name} (${run.status})\n` +
    (s?.failureReason ? `失败原因: ${s.failureReason}\n` : '') +
    `总 PDU / 逻辑短信: ${s?.totalPduSent ?? 0} / ${s?.totalLogicalSent ?? 0}\n` +
    `提交成功率: ${s?.submitSuccessRate ?? 100}% | P95: ${s?.submitLatency.p95 ?? 0}ms | P99: ${s?.submitLatency.p99 ?? 0}ms\n` +
    `回执送达率: ${s?.reportDeliveryRate ?? 100}% (${s?.totalReportsDelivered ?? 0} 条)\n` +
    `SLA 判定: ${slaText}`;

  let payload: unknown;
  const lower = url.toLowerCase();
  if (lower.includes('oapi.dingtalk.com') || lower.includes('qyapi.weixin.qq.com')) {
    payload = {
      msgtype: 'text',
      text: { content: summaryText },
    };
  } else if (lower.includes('open.feishu.cn')) {
    payload = {
      msg_type: 'text',
      content: { text: summaryText },
    };
  } else {
    payload = {
      event: 'load_test_finished',
      text: summaryText,
      run: {
        id: run.id,
        name: run.name,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        summary: s,
      },
    };
  }

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn('[Webhook] Failed to notify webhook:', err);
  }
}

export async function sendStubAlertWebhook(
  webhookUrl: string,
  title: string,
  lines: string[],
  meta?: Record<string, unknown>
): Promise<{ ok: boolean; error?: string }> {
  const url = webhookUrl.trim();
  if (!isValidWebhookUrl(url)) {
    return { ok: false, error: '无效的 Webhook URL（仅支持 http/https）' };
  }
  const content = `[SMS-Lab 挡板异常告警] ${title}\n${lines.join('\n')}`;
  const lower = url.toLowerCase();
  let payload: unknown;
  if (lower.includes('oapi.dingtalk.com') || lower.includes('qyapi.weixin.qq.com')) {
    payload = { msgtype: 'text', text: { content } };
  } else if (lower.includes('open.feishu.cn')) {
    payload = { msg_type: 'text', content: { text: content } };
  } else {
    payload = { event: 'stub_alert', title, text: content, meta: meta ?? {}, timestamp: new Date().toISOString() };
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
