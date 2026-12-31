import { test, expect } from '@playwright/test';
test('交付工作台 · 实测任务、预览与两种交付文件', async ({ page, request }) => {
  const start = await request.post('/api/load-tests/start', {
    data: {
      name: '交付报告测试',
      channelIds: ['ch-mock-cmpp2'],
      loadMode: 'fixed_count',
      totalMessages: 6,
      targetQps: 10,
      connectionsPerChannel: 1,
      windowSize: 4,
      drainTimeoutSec: 2,
      scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
    },
  });
  expect(start.ok()).toBeTruthy();
  const { id } = await start.json();
  await expect
    .poll(async () => {
      const r = await request.post('/api/studio/state', { data: {} });
      return (await r.json()).runs.find((v: { id: string }) => v.id === id)?.status;
    })
    .toBe('completed');
  await page.goto('/#studio?run=' + id);
  const ui = page.locator('.studio');
  await ui.getByLabel('最低提交成功率').fill('95');
  await expect(ui.getByLabel('最低端到端成功率')).toBeVisible();
  await ui.getByRole('button', { name: '生成预览' }).click();
  await expect(ui.getByText('约定项达标', { exact: true })).toBeVisible();
  await expect(ui.getByText('数据完整性', { exact: true })).toBeVisible();
  await ui.getByRole('button', { name: '4 业务漏斗与补记对照' }).click();
  await expect(ui.getByText('业务漏斗 · 各阶段占提交号码人次的比例')).toBeVisible();
  await expect(ui.getByText('运行快照与导出汇总')).toBeVisible();
  for (const [name, suffix] of [
    ['Word', '.docx'],
    ['PDF', '.pdf'],
  ]) {
    const download = page.waitForEvent('download');
    await ui.getByRole('button', { name: '下载 ' + name }).click();
    expect((await download).suggestedFilename()).toContain(suffix);
  }
  await ui.getByLabel('最低端到端成功率').fill('99');
  await expect(ui.getByText('下载 PDF')).toHaveCount(0);
  await ui.getByRole('button', { name: '生成预览' }).click();
  await expect(ui.getByText('>= 99%')).toBeVisible();
  await ui.getByLabel('文档版本').fill('R2');
  await expect(ui.getByText('下载 PDF')).toHaveCount(0);
  for (const width of [1440, 768, 375]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of [
      '交付报告',
      '业务核验',
      '计划编排',
      '专项与数据',
      '监测告警',
      '配置版本',
      '项目权限',
    ]) {
      await ui.getByRole('button', { name, exact: true }).click();
      await expect(ui.locator('article').first()).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2),
        name + ' ' + width,
      ).toBeTruthy();
    }
  }
  await ui.getByText('业务核验', { exact: true }).click();
  await ui.getByText('运行演练').click();
  await expect(ui.getByText('REJECTD').first()).toBeVisible();
});
