import { test, expect } from '@playwright/test';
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

for (const [width, height] of [
  [320, 700],
  [390, 844],
  [768, 390],
  [1024, 768],
  [1366, 768],
  [1536, 864],
  [1920, 1080],
]) {
  test('workspace views and actions ' + width + 'x' + height, async ({ page }) => {
    test.setTimeout(55000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setViewportSize({ width, height });
    const check = async (label: string) => {
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      );
      const overflow = await page.evaluate(() => {
        if (document.documentElement.scrollWidth <= innerWidth + 1) return [];
        return Array.from(
          document.querySelectorAll(
            'main button,main input,main select, main section, main article, main aside'
          )
        )
          .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 4)
          .map((el) => [
            el.tagName,
            (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 28),
            Math.round(el.getBoundingClientRect().right),
          ]);
      });
      expect.soft(overflow, label).toEqual([]);
      expect
        .soft(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), label)
        .toBeLessThanOrEqual(1);
    };
    await page.goto('/#dashboard');
    const nav = page.getByRole('navigation', { name: '监控视图' });
    for (const label of ['通道监控', '失败分析', '系统性能', '推送监控', '运行概览']) {
      const btn = nav.getByRole('button', { name: label });
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'true');
      if (label === '系统性能') await page.getByLabel('趋势窗口').selectOption('60');
      if (label === '推送监控') {
        await page.getByLabel('调度范围').selectOption({ index: 1 });
        await page.getByLabel('推送状态').selectOption('failed');
        await page.getByLabel('状态报告限速').fill('9');
      }
      await check(label);
    }
    await page.evaluate(() => {
      location.hash = 'mock';
    });
    const mocks = page.getByRole('group', { name: '挡板功能' });
    for (const label of [
      '挡板实例',
      '短信收发',
      '响应规则引擎',
      'SP 鉴权账号',
      '异常告警',
      '数据留存与追溯',
      '实时监控',
    ]) {
      const btn = mocks.getByRole('button', { name: new RegExp(label) });
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'true');
      if (label === '挡板实例') {
        await page.getByLabel('筛选挡板实例').fill('plain');
        await page.getByLabel('Submit 延迟 (ms)', { exact: true }).fill('5');
      }
      await check(label);
    }
    for (const path of ['loadtest', 'lab', 'channels', 'packets', 'reports', 'receipts']) {
      await page.evaluate((h) => {
        location.hash = h;
      }, path);
      await expect(page.locator('#workspace')).toHaveAttribute('data-page', path);
      if (path === 'loadtest')
        await page.getByLabel('运行模式', { exact: true }).selectOption('verification');
      if (path === 'channels') await page.getByText('表格设置').click();
      if (path === 'reports') {
        await page.getByText('按日期、模式、协议和通道筛选').click();
        await page.getByLabel('历史运行模式').selectOption('standard');
        await check('历史筛选');
        await page.getByRole('button', { name: '挡板数据留存与追溯' }).click();
      }
      if (path === 'receipts') {
        await page.getByText('补关联旧任务 · 导入原始提交清单').click();
        await page.getByLabel('原始提交清单', { exact: true }).fill('test,13800000000');
      }
      await check(path);
    }
    await page.getByRole('button', { name: /快捷导航/ }).click();
    await check('快捷导航');
    await page.getByRole('button', { name: /通知中心/ }).click();
    await expect(page.getByRole('dialog', { name: '通知中心' })).toBeVisible();
    await page.keyboard.press('Escape');
    expect(errors).toEqual([]);
  });
}
