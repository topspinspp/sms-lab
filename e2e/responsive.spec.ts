import { expect, test, type Locator, type Page } from '@playwright/test';

const labels = ['监控大盘', '压测编排', '场景实验室', '运营商挡板', '通道管理', '抓包审计', '历史报告', '回执中心'];
const paths = ['dashboard', 'loadtest', 'lab', 'mock', 'channels', 'packets', 'reports', 'receipts'];
const sizes = [
  [1920, 1080], [1440, 900], [1366, 768], [1280, 720], [1024, 768], [768, 1024],
  [768, 390], [390, 844], [375, 812], [360, 800], [320, 700],
];

function button(scope: Page | Locator, name: string | RegExp) {
  return scope.getByRole('button', { name, exact: typeof name === 'string' });
}

// A visible element may still be clipped by an ancestor's overflow.
async function checkWidth(control: Locator, label: string) {
  const actual = await control.evaluate(el => {
    const { left, right, width } = el.getBoundingClientRect();
    let low = 0, high = innerWidth;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (getComputedStyle(p).overflowX === 'visible') continue;
      const r = p.getBoundingClientRect();
      low = Math.max(low, r.left);
      high = Math.min(high, r.right);
    }
    return width > 0 && left >= low - 1 && right <= high + 1 ? 'ok' : { left, right, low, high };
  });
  expect.soft(actual, label).toEqual('ok');
}

async function capture(page: Page, name: string) {
  if (process.env.SMS_LAB_LAYOUT_DIR) {
    await page.screenshot({ path: process.env.SMS_LAB_LAYOUT_DIR + '/' + name + '.png', animations: 'disabled' });
  }
}

for (const [width, height] of sizes) {
  test('all navigation, layout and controls at ' + width + 'x' + height, async ({ page }) => {
    test.setTimeout(60000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setViewportSize({ width, height });
    await page.goto('/#dashboard');
    const header = page.locator('header');
    const settings = button(header, '选择主题风格');
    await settings.click();
    const menu = page.getByRole('menu', { name: '主题风格列表' });
    for (const label of ['测试', '联调', '生产']) {
      await button(menu, label).click();
      await expect(button(menu, label)).toBeInViewport();
    }
    const env = menu.getByLabel('自定义环境标签');
    await env.fill('本地联调测试环境');
    await expect(env).toBeInViewport();
    await checkWidth(env, 'environment');
    await capture(page, width + '-' + height + '-env');
    await settings.click();
    const compact = button(header, '打开导航菜单');
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      if (await compact.isVisible()) await compact.click();
      const nav = header.getByRole('navigation');
      await expect(nav.getByRole('button')).toHaveCount(8);
      const link = button(nav, labels[i]);
      await checkWidth(link, labels[i] + ' navigation');
      await link.click();
      await expect(page).toHaveURL(new RegExp('#' + path + '$'));
      if (await compact.isVisible()) await expect(compact).toContainText(labels[i]);
      else await expect(link).toHaveAttribute('aria-current', 'page');
      const main = page.getByRole('main');
      if (path === 'dashboard') {
        await expect(main.getByText(/实时协议示波器|最近一次压测/).first()).toBeVisible();
      } else if (path === 'loadtest') {
        await button(main, '仅内置 Mock').click();
        await expect(main.locator('label input[type=checkbox]:checked').first()).toBeVisible();
        await checkWidth(button(main, '启动压测'), 'start');
        await main.getByLabel('任务名称').fill('布局验证');
      } else if (path === 'lab') {
        await main.getByLabel('短信正文', { exact: true }).fill('测试正文');
        for (const name of ['模板管理', /展开全部.*套场景/, '一键全场景合规验收', '发送并核验']) {
          await checkWidth(button(main, name), 'lab ' + name);
        }
        await button(main, '模板管理').click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toBeHidden();
      } else if (path === 'mock') {
        await checkWidth(button(main, '新增挡板端口'), 'add stub');
        for (const label of ['实时监控', /挡板实例/, '短信收发']) {
          const item = button(main, label);
          await checkWidth(item, 'stub ' + label);
          await item.click();
          await expect(item).toHaveAttribute('aria-pressed', 'true');
        }
        await checkWidth(button(main, '推送上行 MO'), 'MO');
        await checkWidth(button(main, /下行收件箱 MT/), 'inbox');
        await button(main, /响应规则引擎/).click();
        await main.locator('#mock-ruleForm-name').fill('草稿');
        await button(main, /SP 鉴权账号/).click();
        const remove = main.locator('button[title="删除 SP 账号"]').first();
        if (await remove.isVisible()) await checkWidth(remove, 'SP actions');
        await button(main, /响应规则引擎/).click();
        await expect(main.locator('#mock-ruleForm-name')).toHaveValue('草稿');
      } else if (path === 'channels') {
        const row = main.locator('.channel-table tbody tr').first();
        await expect(row).toBeVisible();
        await checkWidth(row.getByTitle('编辑通道', { exact: true }), 'edit channel');
        await row.getByTitle('编辑通道', { exact: true }).click();
        await checkWidth(button(page, '保存通道'), 'save channel');
        await button(page.getByRole('dialog'), '取消').click();
      } else if (path === 'packets') {
        for (const protocol of ['CMPP2', 'CMPP3', 'SGIP1.2', 'SMGP3', 'SMPP3.4', 'HTTP', 'HTTP V3', '全部']) {
          const option = button(main, protocol).first();
          await checkWidth(option, 'packet ' + protocol);
          await option.click();
          await expect(option).toHaveAttribute('aria-pressed', 'true');
        }
        await button(main, '暂停刷新').click();
        await button(main, '恢复抓取').click();
      } else if (path === 'receipts') {
        await checkWidth(button(main, '查询回执'), 'query');
        await button(main, '待确认').click();
        await expect(button(main, '待确认')).toHaveAttribute('aria-pressed', 'true');
      } else {
        await main.getByTitle('刷新列表').click();
        await expect(main.getByText(/历史压测记录/)).toBeVisible();
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await capture(page, width + '-' + height + '-' + path);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect.soft(overflow, path + ' horizontal overflow').toBeLessThanOrEqual(1);
    }
    await page.keyboard.press('Alt+3');
    await expect(page).toHaveURL(/#lab$/);
    if (await compact.isVisible()) await expect(compact).toContainText('场景实验室');
    else await checkWidth(button(header, '场景实验室'), 'shortcut');
    if (width <= 390) {
      await page.evaluate(() => { document.documentElement.style.fontSize = '19px'; });
      await checkWidth(button(page, /展开全部.*套场景/), 'large text lab');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    expect(errors).toEqual([]);
  });
}
