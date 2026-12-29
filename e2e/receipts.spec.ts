import { test, expect } from '@playwright/test';

test('idle HTTP receipts can be queried without a running task on a narrow screen', async ({ page, request }) => {
  const host = '127.0.0.1';
  const id = 'receipt-idle-plain';
  const stub = await request.post('/api/stub/instances', { data: {
    protocol: 'http_plain', name: 'Receipt fixture', host, port: 38476, enabled: true,
  } });
  expect(stub.status()).toBe(201);
  const stubId = (await stub.json()).id;
  try {
    const channel = await request.post('/api/channels', { data: {
      id, name: 'Receipt channel', protocol: 'http_plain', host, port: 38476, account: 'lab', password: 'testpass',
      httpCallbackHost: host, httpCallbackPort: 38477, connections: 1,
    } });
    expect(channel.status()).toBe(201);
    expect((await request.post('/api/channels/' + id + '/connect')).ok()).toBeTruthy();
    const fields = { MsgId: '00000000000000997302', Mobile: '13812345678', Stat: 'DELIVRD' };
    for (const Stat of ['DELIVRD','DELIVRD','UNDELIV']) {
      const ack = await request.get('http://127.0.0.1:38477/plain/callback', { params: { ...fields, Stat } });
      expect(await ack.text()).toBe('0');
    }
    await page.setViewportSize({ width: 375, height: 780 });
    await page.goto('/#reports');
    await page.getByRole('button', { name: '状态报告收件箱' }).click();
    await page.getByLabel('回执分类').selectOption('unmatched');
    await page.getByLabel('消息 ID', { exact: true }).fill(fields.MsgId);
    await page.getByRole('button', { name: '查询回执' }).click();
    const row = page.getByRole('article').filter({ hasText: fields.MsgId });
    await expect(row).toContainText('138****5678');
    await expect(row).toContainText('收到 3 次');
    await expect(row).toContainText('冲突 1 次');
    await expect(row).toContainText('未匹配');
    await expect(page.getByText('筛选结果 1 条唯一回执')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.getByLabel('完整手机号').fill('13812345679');
    await page.getByRole('button', { name: '查询回执' }).click();
    await expect(page.getByText('没有符合条件的回执')).toBeVisible();
    await page.getByRole('button', { name: '重置', exact:true }).click();
    await expect(row).toBeVisible();
  } finally {
    await request.delete('/api/channels/' + id);
    await request.delete('/api/stub/instances/' + stubId);
  }
});
