import { expect, test } from '@playwright/test';

test('receipt center has a keyboard route and combines state and protocol filters', async ({ page }) => {
  await page.goto('/#dashboard');
  await expect(page.getByRole('main')).toBeVisible();
  await page.keyboard.press('Alt+8');
  await expect(page).toHaveURL(/#receipts$/);
  await page.getByLabel('接收协议').selectOption('http_techown');
  const request = page.waitForRequest(r => {
    const u = new URL(r.url());
    return u.pathname === '/api/receipts' && u.searchParams.get('state') === 'pending'
      && u.searchParams.get('protocol') === 'http_techown';
  });
  await page.getByRole('button', { name: '待确认', exact: true }).click();
  await request;
  await page.getByRole('button', { name: '重置', exact: true }).click();
  await expect(page.getByLabel('接收协议')).toHaveValue('');
  await page.goBack();
  await expect(page).toHaveURL(/#dashboard$/);
  await page.goto('/#reports');
  await page.getByRole('button', { name: '状态报告收件箱' }).click();
  await expect(page).toHaveURL(/#receipts$/);
  await page.reload();
  await expect(page.getByRole('heading', { name: '状态报告收件箱' })).toBeVisible();
});

test('stub subpages can be bookmarked and back navigation retains unsent text', async ({ page }) => {
  await page.setViewportSize({width: 360, height: 760});
  await page.goto('/#mock/messages');
  const text = page.getByPlaceholder('输入上行回复内容...');
  await text.fill('未发送的测试上行');
  await page.getByRole('button', { name: /挡板实例/ }).click();
  await expect(page).toHaveURL(/#mock\/instances$/);
  const search = page.getByLabel('筛选挡板实例');
  await search.fill('no-such-stub');
  await expect(page.getByText(/没有匹配的挡板实例/)).toBeVisible();
  await page.goBack();
  await expect(text).toHaveValue('未发送的测试上行');
  await page.goForward();
  await expect(search).toHaveValue('no-such-stub');
  await page.reload();
  await expect(search).toBeVisible();
  await expect(text).toBeHidden();
});

test('channel filtering and drawer section navigation preserve a draft on a short screen', async ({ page }) => {
  await page.setViewportSize({width: 768, height: 390});
  await page.goto('/#channels');
  const list = page.locator('.channel-table tbody tr');
  await expect(list.first()).toBeVisible();
  await page.getByLabel('按协议筛选通道').selectOption('cmpp2');
  await page.getByLabel('按回执策略筛选通道').selectOption('latest');
  await expect(list.first()).toContainText('CMPP 2.0');
  await page.getByLabel('搜索通道').fill('no-such-channel');
  await expect(list).toHaveCount(0);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(list.first()).toBeVisible();
  await page.getByRole('button', { name: '新增外部通道' }).click();
  const form = page.getByRole('dialog');
  await form.locator('#channel-name').fill('未保存的通道');
  await form.getByRole('button', {name:'回执策略'}).click();
  await expect(form.locator('#channel-receipt-policy')).toBeInViewport();
  await form.getByRole('button', {name:'长连接',exact:true}).click();
  await expect(form.locator('#channel-heartbeat')).toBeInViewport();
  await form.getByRole('button', {name:'基本信息'}).click();
  await expect(form.locator('#channel-name')).toHaveValue('未保存的通道');
  await expect(form.getByRole('button', {name:'保存通道'})).toBeInViewport();
});

test('mobile load form shortcuts, preset search and packet reset stay independent', async ({ page }) => {
  await page.setViewportSize({width: 320, height: 700});
  await page.route('**/api/plans', route => route.fulfill({ json: [{id: 'long', name: '多协议回归压测任务'.repeat(10)}] }));
  await page.goto('/#loadtest');
  const plans = page.getByLabel('选择已存方案');
  await expect(plans.locator('option[value="long"]')).toHaveCount(1);
  expect(await plans.evaluate(el => el.getBoundingClientRect().right <= el.closest('section')!.getBoundingClientRect().right)).toBe(true);
  await page.getByLabel('任务名称').fill('新的压测草稿');
  const links = page.getByRole('group', {name: '编排分区'});
  for (const label of ['场景权重','抓包与引擎','预估与启动','施压参数']) {
    const button = links.getByRole('button', {name: label});
    await button.click();
    await expect(page.locator('#' + await button.getAttribute('aria-controls'))).toBeInViewport();
  }
  await expect(page.getByLabel('任务名称')).toHaveValue('新的压测草稿');
  await page.goto('/#lab');
  await page.getByRole('button', {name: /展开全部.*套场景/}).click();
  await page.getByLabel('搜索场景模板').fill('no-such-scenario');
  await page.getByRole('button', {name:'显示全部场景'}).click();
  await expect(page.getByLabel('搜索场景模板')).toHaveValue('');
  await page.goto('/#packets');
  await page.getByRole('button', {name:'Techown',exact:true}).click();
  await page.getByLabel('搜索报文').fill('no-such-packet');
  await page.getByRole('button', {name:'重置筛选'}).click();
  await expect(page.getByLabel('搜索报文')).toHaveValue('');
  await expect(page.getByRole('button', {name:'全部',exact:true}).first()).toHaveAttribute('aria-pressed','true');
});
