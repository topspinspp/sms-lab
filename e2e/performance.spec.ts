import { test, expect } from '@playwright/test';

test('performance dashboard, safe push controls and deep links work at desktop and phone widths', async ({
  page,
}) => {
  await page.goto('/#dashboard');
  await page.getByRole('button', { name: '系统性能' }).click();
  await expect(page).toHaveURL(/#dashboard\/performance$/);
  await expect(page.getByText('主线程延迟 P99')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '可靠推送' })).toBeVisible();
  for (const width of [1920, 1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByLabel('状态报告限速')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  await page.getByRole('button', { name: '暂停上行短信' }).click();
  await page.getByRole('alertdialog').getByText('取消').click();
  await expect(page.getByRole('button', { name: '暂停上行短信' })).toBeVisible();
  const save = async () => {
    await page.getByRole('button', { name: '应用限速' }).first().click();
    await page.getByRole('button', { name: '确认应用' }).click();
    await expect(page.getByRole('alertdialog')).toBeHidden();
  };
  await page.getByLabel('状态报告限速').fill('15');
  await save();
  await page.reload();
  await expect(page.getByLabel('状态报告限速')).toHaveValue('15');
  await page.getByLabel('状态报告限速').fill('0');
  await save();
  await page.getByRole('button', { name: '运行概览' }).click();
  await expect(page).toHaveURL(/#dashboard$/);
});

test('execution profiles preserve standard mode and disclose retention changes', async ({ page }) => {
  await page.goto('/#loadtest');
  const select = page.getByLabel('运行模式', { exact: true });
  await expect(select).toHaveValue('standard');
  await select.selectOption('performance');
  await expect(page.getByText(/不保留逐条提交关联/)).toBeVisible();
  await expect(page.getByRole('button', { name: '全量抓包' })).toBeDisabled();
  await select.selectOption('verification');
  await expect(page.getByText(/强制开启抓包/)).toBeVisible();
  await select.selectOption('standard');
  await expect(page.getByRole('button', { name: '全量抓包' })).toBeEnabled();
});
