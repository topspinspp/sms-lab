import { expect, test } from '@playwright/test';

test('登录卡片在手机和桌面均可完整输入和提交', async ({ page }) => {
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({
      json: { authRequired: true, authenticated: false },
    }),
  );
  await page.goto('/');
  const field = page.getByLabel('访问口令', { exact: true });
  await expect(field).toHaveAttribute('type', 'password');
  for (const [width, height] of [
    [320, 700],
    [390, 844],
    [768, 390],
    [1440, 900],
  ]) {
    await page.setViewportSize({ width, height });
    await field.fill('test');
    const button = page.getByRole('button', { name: '验证并进入' });
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport();
    const rect = await button.boundingBox();
    const arrow = await button.locator('svg').boundingBox();
    expect(Math.abs(rect!.y + rect!.height / 2 - arrow!.y - arrow!.height / 2)).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.getByRole('button', { name: '验证并进入' }).click();
  await expect(page.getByText(/口令无效/)).toBeVisible();
});

test('窄屏、主题切换及环境标记下均能进入交付和预览', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('sms-lab-env', 'prod');
    localStorage.setItem('sms-lab-env-label', '生产联调验证专用环境');
    localStorage.setItem('sms-lab-theme', 'midnight');
  });
  await page.goto('/#dashboard');
  await expect(page.getByLabel('关键压测指标').locator('.metric-box')).toHaveCount(4);
  for (const width of [320, 360, 390, 700, 768, 1024, 1180, 1201, 1280, 1381, 1440, 1536, 1920]) {
    await page.setViewportSize({ width, height: 850 });
    const menu = page.getByRole('button', { name: '打开导航菜单' });
    if (await menu.isVisible()) await menu.click();
    const entry = page.getByRole('link', { name: '测试交付', exact: true });
    await expect(entry).toBeInViewport();
    const overflow = await page.locator('header').evaluate((header) => {
      const items = Array.from(header.querySelectorAll('button,a'))
        .map((el) => el.getBoundingClientRect())
        .filter((b) => b.width);
      const last = header.querySelector('.workspace-nav a')!.getBoundingClientRect();
      const tools = header.querySelector('.lab-controls')!.getBoundingClientRect();
      return Math.max(
        header.scrollWidth - innerWidth,
        last.right - tools.left,
        ...items.map((b) => b.right - innerWidth),
      );
    });
    expect.soft(overflow, 'width ' + width).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
  }
  await page.getByRole('link', { name: '测试交付', exact: true }).click();
  await expect(page.locator('.st-preview')).toBeVisible();
  await page.getByLabel('项目名称', { exact: true }).fill('验收效果检查');
  await expect(page.locator('.document-face')).toContainText('验收效果检查');
  await expect(page.locator('.st-index li')).toHaveCount(7);
});
