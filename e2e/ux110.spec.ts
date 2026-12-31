import { test, expect, type Page } from '@playwright/test';
let instance: string;
test.beforeAll(async ({ request }) => {
  const res = await request.post('/api/stub/instances', {
    data: { name: 'Plain local UX', protocol: 'http_plain', host: '127.0.0.1', port: 38471, enabled: false },
  });
  expect(res.status()).toBe(201);
  instance = (await res.json()).id;
});
test.afterAll(async ({ request }) => {
  if (instance) await request.delete('/api/stub/instances/' + instance);
});
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const go = async (page: Page, to: string) => {
  await page.evaluate((hash) => {
    location.hash = hash;
  }, to);
  await expect(page.locator('#workspace')).toHaveAttribute('data-page', to.split('/')[0]);
};

test('instance and original manifest drafts survive navigation and never enter web storage', async ({
  page,
}) => {
  await page.goto('/#mock/instances');
  const delay = page.getByLabel('Submit 延迟 (ms)', { exact: true });
  await delay.fill('827');
  await expect(button(page, '放弃草稿')).toBeVisible();
  const choices = page.getByRole('navigation', { name: '实例列表' });
  await choices.locator('button[aria-pressed=false]').first().click();
  await choices.getByText(/草稿/).first().click();
  await expect(delay).toHaveValue('827');
  await go(page, 'receipts');
  await page.getByText('补关联旧任务 · 导入原始提交清单').click();
  const manifest = page.getByLabel('原始提交清单', { exact: true });
  const sample = 'draft-ux110,13800000000';
  await manifest.fill(sample);
  await go(page, 'mock/instances');
  await expect(delay).toHaveValue('827');
  await button(page, '放弃草稿').click();
  await button(page, '取消').click();
  await expect(delay).toHaveValue('827');
  await button(page, '放弃草稿').click();
  await button(page, '确认放弃').click();
  await expect(delay).not.toHaveValue('827');
  await go(page, 'receipts');
  await expect(manifest).toHaveValue(sample);
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain(
    'draft-ux110'
  );
  await button(page, '放弃草稿').click();
  await button(page, '确认放弃').click();
  await expect(manifest).toHaveValue('');
});

test('standard mode keeps custom tracking and capture after forced modes and tab changes', async ({
  page,
}) => {
  await page.goto('/#loadtest');
  const mode = page.getByLabel('运行模式', { exact: true });
  const tracking = page.getByLabel('追踪异步状态回执');
  await tracking.uncheck();
  await button(page, '按比例抽样').click();
  await mode.selectOption('performance');
  await tracking.check();
  await mode.selectOption('verification');
  await expect(tracking).toBeDisabled();
  await expect(tracking).toBeChecked();
  await go(page, 'channels');
  await go(page, 'loadtest');
  await mode.selectOption('standard');
  await expect(tracking).not.toBeChecked();
  await expect(page.getByLabel('启动前核查')).toContainText('抽样');
  await expect(page.getByLabel('启动前核查')).toContainText('未追踪');
});

test('shortcut pins and non-sensitive notifications remain usable, instance overrides reset', async ({
  page,
}) => {
  await page.goto('/#dashboard/performance');
  await page.getByLabel('趋势窗口').selectOption('3600');
  await page.getByText(/告警阈值/).click();
  await button(page, '保存阈值').click();
  await page.getByRole('button', { name: /通知中心/ }).click();
  await expect(page.getByRole('dialog', { name: '通知中心' })).toContainText('成功');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /快捷导航/ }).click();
  await button(page, '固定回执中心').click();
  await page.locator('#quick-menu').getByText('推送监控', { exact: true }).click();
  const scope = page.getByLabel('调度范围');
  await expect(scope.locator('option').nth(1)).toBeAttached();
  await scope.selectOption({ index: 1 });
  await expect(page.getByText(/继承全局/).first()).toBeVisible();
  await page.getByLabel('状态报告限速').fill('14');
  await button(page, '应用限速').first().click();
  await button(page, '确认应用').click();
  await button(page, '恢复继承').click();
  await button(page, '确认应用').click();
  await expect(button(page, '恢复继承')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.utility-bar').getByText('回执中心')).toBeVisible();
});

test('receipt cursor returns to list top, filter and page size persist, stale decisions clear', async ({
  page,
}) => {
  const mock = Array.from({ length: 23 }, (_, i) => ({
    receiptId: i + 1,
    messageId: 'trace-' + i,
    phone: '138****0000',
    channelId: 'a',
    protocol: 'http_plain',
    status: 'FAIL',
    hits: 1,
    conflicts: 0,
    firstAt: '2026-01-01T00:00:00Z',
    lastAt: '2026-01-01T00:00:00Z',
    pendingId: i + 1,
    pendingStatus: 'DELIVRD',
    pendingDelivered: true,
  }));
  await page.route('**/api/receipts?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const start = Number(query.get('offset'));
    return route.fulfill({
      json: {
        total: 23,
        channels: [],
        categories: { total: 23, pending: 23 },
        items: mock.slice(start, start + Number(query.get('limit'))),
      },
    });
  });
  await page.goto('/#receipts');
  const size = page.getByLabel('每页回执数');
  await size.selectOption('20');
  await expect(page.locator('article')).toHaveCount(20);
  await page.getByLabel('勾选候选 trace-0', { exact: true }).check();
  await button(page, '采用勾选项').click();
  await button(page, '取消').click();
  await button(page, '下一页').last().click();
  await expect(page.locator('article')).toHaveCount(3);
  await expect(button(page, '上一页').first()).toBeInViewport();
  await expect(button(page, '采用勾选项')).toHaveCount(0);
  await go(page, 'reports');
  await go(page, 'receipts');
  await expect(size).toHaveValue('20');
  await expect(page.locator('article')).toHaveCount(3);
  await button(page, '上一页').first().click();
  await expect(page.locator('article')).toHaveCount(20);
});

test('packet chain does not join other channels or zero sequences, masks comparisons', async ({ page }) => {
  const rows = ['SUBMIT', 'SUBMIT_RESP', 'REPORT', 'REPORT', 'MO'].map((name, i) => ({
    id: 'p' + i,
    channelId: i === 3 ? 'else' : 'a',
    protocol: 'http_plain',
    sequenceId: i < 2 ? 4 : 0,
    direction: i ? 'inbound' : 'outbound',
    source: 'client',
    timestamp: new Date().toISOString(),
    commandName: 'HTTP_PLAIN_' + name,
    length: 3,
    summary: 'private-raw',
    rawHex: '616263',
    fields: [
      { name: 'smsId', value: i > 0 && i < 4 ? 'x-123' : '0' },
      { name: 'Password', value: 'secret-' + i },
    ],
  }));
  await page.route('**/api/packets?*', (r) => r.fulfill({ json: rows }));
  await page.goto('/#packets');
  await page.getByText('HTTP_PLAIN_SUBMIT_RESP', { exact: true }).first().click();
  await expect(page.getByText('关联候选 · 2')).toBeVisible();
  await button(page, '字段对比').first().click();
  await expect(page.getByText(/值不同（隐藏）/).first()).toBeVisible();
  await expect(page.getByText(/secret-/)).toHaveCount(0);
  await button(page, '显示敏感报文').click();
  await page.getByLabel('报文解码').selectOption('utf');
  await expect(
    page
      .locator('pre')
      .getByText('abc', { exact: true })
      .or(page.locator('pre').filter({ hasText: /^abc$/ }))
      .first()
  ).toBeVisible();
});

test('channel selection limits bulk actions and column settings do not hide controls', async ({ page }) => {
  await page.goto('/#channels');
  await page.getByText('表格设置').click();
  await page.getByLabel('通道排序').selectOption('port');
  await page.getByLabel('紧凑', { exact: true }).check();
  await page.getByLabel('账号', { exact: true }).uncheck();
  await expect(page.locator('.channel-table th').nth(3)).toBeHidden();
  await page
    .getByLabel(/^勾选通道/)
    .first()
    .check();
  await button(page, '批量停用').click();
  await expect(page.getByRole('alertdialog')).toContainText('共 1 条');
  await button(page, '取消').click();
  await button(page, '取消选择').click();
  await expect(button(page, '巡检勾选通道')).toBeDisabled();
});

test('legacy reports without samples never invent percentages, date and mode are server filters', async ({
  page,
}) => {
  const runs = ['older', 'latest'].map((id) => ({
    name: id,
    id,
    startedAt: '2026-01-01T01:00:00Z',
    status: 'completed',
    config: { name: id, channelIds: ['a'], durationSec: 30, scenarios: [] },
  }));
  await page.route(/\/api\/load-tests(?:\?.*)?$/, (r) =>
    r.fulfill({ json: r.request().url().includes('mode=performance') ? [] : runs })
  );
  await page.route(/\/api\/load-tests\/(older|latest)$/, (r) =>
    r.fulfill({ json: { run: runs.find((item) => r.request().url().endsWith(item.id)), snapshots: [] } })
  );
  await page.goto('/#reports');
  await expect(page.getByText('成功率 —', { exact: true })).toHaveCount(2);
  for (const c of await page.getByTitle('勾选加入双报告对比').all()) await c.check();
  await expect(page.getByText('双报告并排对比')).toBeVisible();
  await expect(page.getByText('样本不足').first()).toBeVisible();
  await expect(page.locator('main')).not.toContainText(/NaN|undefined/);
  await page.getByText('按日期、模式、协议和通道筛选').click();
  await page.getByLabel('起始日期').fill('2026-01-01');
  const sent = page.waitForRequest((r) => r.url().includes('mode=performance') && r.url().includes('since='));
  await page.getByLabel('历史运行模式').selectOption('performance');
  await sent;
  await expect(page.getByText(/没有匹配的任务/)).toBeVisible();
  await button(page, '清除筛选').click();
  await expect(page.getByTitle('勾选加入双报告对比')).toHaveCount(2);
});
