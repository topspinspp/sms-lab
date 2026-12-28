import { expect, test, type Page } from '@playwright/test';

async function openChannel(page: Page) {
  await page.goto('/#channels');
  await page.getByRole('button', { name: '新增外部通道' }).click();
  const drawer = page.getByRole('dialog', { name: '新增运营商协议通道' });
  const name = drawer.getByPlaceholder('例如：生产移动 CMPP 3.0 通道');
  const port = drawer.locator('div:has(> label:text-is("端口 Port")) input');
  return { drawer, name, port };
}

test('channel drafts survive a selection ending outside, IME Escape and navigation', async ({ page }) => {
  const { drawer, name, port } = await openChannel(page);
  await name.fill('华东短信网关');
  await port.fill('29001');
  const box = await name.boundingBox();
  expect(box).toBeTruthy();
  await page.mouse.move(box!.x + 100, box!.y + 12);
  await page.mouse.down();
  await page.mouse.move(box!.x - 140, box!.y + 12, { steps: 10 });
  await page.mouse.up();
  await expect(name).toHaveValue('华东短信网关');
  await page.mouse.click(30, 250);
  await expect(drawer).toBeVisible();
  await name.focus();
  await name.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true });
  await expect(page.getByRole('alertdialog')).toBeHidden();
  await name.press('Alt+1');
  await expect(page).toHaveURL(/#channels$/);
  await drawer.locator('select').first().selectOption('http_v3');
  await expect(port).toHaveValue('29001');
  const secret = drawer.getByPlaceholder('客户分配 appSecret');
  await secret.fill('temporary-test-secret');
  await page.goto('/#dashboard');
  await expect(drawer).toBeHidden();
  await page.goBack();
  await expect(name).toHaveValue('华东短信网关');
  await expect(secret).toHaveValue('temporary-test-secret');
  await expect(port).toHaveValue('29001');
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain('temporary-test-secret');
});

test('explicit close asks before discarding a channel and clean forms close immediately', async ({ page }) => {
  const { drawer, name, port } = await openChannel(page);
  const warnOnExit = () => page.evaluate(() => !window.dispatchEvent(
    new Event('beforeunload', { cancelable: true })
  ));
  await expect.poll(warnOnExit).toBe(false);
  await drawer.locator('select').first().selectOption('smpp34');
  await expect(port).toHaveValue('2775');
  const heartbeat = drawer.locator('input[max="120000"]');
  await heartbeat.fill('');
  await expect(heartbeat).toHaveValue('');
  await heartbeat.pressSequentially('12500');
  await expect(heartbeat).toHaveValue('12500');
  await name.fill('仅测试');
  await expect.poll(warnOnExit).toBe(true);
  await name.press('Escape');
  const prompt = page.getByRole('alertdialog');
  await expect(prompt).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(prompt).toBeHidden();
  await expect(name).toHaveValue('仅测试');
  await drawer.getByRole('button', { name: '关闭通道编辑抽屉' }).click();
  await prompt.getByRole('button', { name: '继续编辑' }).click();
  await expect(name).toHaveValue('仅测试');
  await drawer.getByRole('button', { name: '取消' }).click();
  await prompt.getByRole('button', { name: '放弃更改' }).click();
  await expect(drawer).toBeHidden();
  await expect.poll(warnOnExit).toBe(false);
  const trigger = page.getByRole('button', { name: '新增外部通道' });
  await trigger.click();
  await expect(name).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('saving locks channel input, preserves it on failure and clears it only on success', async ({ page }) => {
  const { drawer, name } = await openChannel(page);
  await name.fill('保存重试');
  const save = drawer.getByRole('button', { name: '保存通道' });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  await page.route('**/api/channels', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    attempts++;
    await pending;
    if (attempts === 1) return route.fulfill({ status: 400, json: { error: '模拟保存失败' } });
    return route.fulfill({ status: 201, json: route.request().postDataJSON() });
  });
  await save.click();
  await expect(name).toBeDisabled();
  await expect(drawer.getByRole('button', { name: '正在保存…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();
  release();
  await expect(name).toBeEnabled();
  await expect(name).toHaveValue('保存重试');
  await save.click();
  await expect(drawer).toBeHidden();
  expect(attempts).toBe(2);
  await page.getByRole('button', { name: '新增外部通道' }).click();
  await expect(name).toHaveValue('');
});

test('editing an existing channel preserves custom limits and supports safe cancellation', async ({ page }) => {
  await page.goto('/#channels');
  const edit = page.getByTitle('编辑通道', { exact: true }).first();
  await edit.click();
  const drawer = page.getByRole('dialog', { name: '编辑协议通道' });
  const port = drawer.locator('div:has(> label:text-is("端口 Port")) input');
  const original = await port.inputValue();
  await drawer.locator('select').first().selectOption('http_v3');
  await expect(port).toHaveValue(original);
  const connections = drawer.locator('input[max="2000"]');
  await connections.fill('');
  await expect(connections).toHaveValue('');
  await connections.pressSequentially('1234');
  await drawer.locator('select').first().selectOption('cmpp3');
  await drawer.getByRole('button', { name: '保存通道' }).click();
  await expect(page.getByText('当前协议的连接数需为 1 到 200 之间的整数')).toBeVisible();
  await drawer.locator('select').first().selectOption('http_v3');
  await expect(connections).toHaveValue('1234');
  await page.mouse.click(50, 200);
  await drawer.getByRole('button', { name: '取消' }).click();
  await page.getByRole('button', { name: '放弃更改' }).click();
  await edit.click();
  await expect(port).toHaveValue(original);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
});

test('HTTP V3 telemetry refresh does not replace the callback configuration being typed', async ({ page, request }) => {
  const channel = { id: 'temp-edit-v3', name: '回调编辑测试', protocol: 'http_v3', host: '127.0.0.1', port: 35534 };
  const created = await request.post('/api/channels', { data: channel });
  expect(created.status()).toBe(201);
  try {
    await page.route('**/api/http-v3/callback-receiver', async (route) => {
      const current = await route.fetch();
      const body = await current.json();
      await route.fulfill({ json: {
        ...body, running: true, actualPort: 9090,
        config: { ...body.config, publicHost: 'first.example.test', listenPort: 9090, listenHost: '127.0.0.1' },
      } });
    });
    await page.goto('/#channels');
    await page.locator('tr', { hasText: channel.name }).getByText('V3 联调台').click();
    const dialog = page.getByRole('dialog', { name: 'HTTP V3 客户联调工作台' });
    await dialog.getByRole('button', { name: /常驻回调接收器/ }).click();
    const host = dialog.getByPlaceholder('如 10.10.1.20 或公网域名');
    await expect(host).toHaveValue('first.example.test');
    await host.fill('changed.example.test');
    await page.waitForResponse('**/api/http-v3/callback-receiver');
    await page.mouse.click(30, 100);
    await expect(host).toHaveValue('changed.example.test');
    await dialog.getByRole('button', { name: '关闭联调工作台' }).click();
    await page.getByRole('button', { name: '继续编辑' }).click();
    await expect(host).toHaveValue('changed.example.test');
  } finally {
    await request.delete('/api/channels/' + channel.id);
  }
});

test('bulk import keeps failed input and refreshing rules preserves pending alert changes', async ({ page }) => {
  await page.goto('/#mock');
  await page.getByRole('button', { name: /异常告警/ }).first().click();
  const webhook = page.getByPlaceholder(/https:\/\/oapi.dingtalk.com/);
  await webhook.fill('https://example.test/draft');
  await page.getByRole('button', { name: /响应规则引擎/ }).click();
  await page.getByRole('button', { name: '批量导入', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '批量导入' });
  const input = dialog.locator('textarea');
  const draft = '[{"name":"测试"},{}]';
  await input.fill(draft);
  await page.mouse.click(30, 150);
  await expect(input).toHaveValue(draft);
  await page.route('**/api/stub/rules/import', (route) =>
    route.fulfill({ json: { ok: true, imported: 1, failed: 1, errors: ['第 2 条字段校验失败'] } }));
  const reload = page.waitForResponse('**/api/stub/alert-config');
  await dialog.getByRole('button', { name: '执行批量导入' }).click();
  await reload;
  await expect(dialog.getByRole('alert')).toContainText('失败 1 条');
  await expect(dialog.getByRole('alert')).toContainText('第 2 条字段校验失败');
  await expect(input).toHaveValue(draft);
  await expect(dialog.getByRole('button', { name: '执行批量导入' })).toBeDisabled();
  await input.press('Escape');
  await page.getByRole('button', { name: '放弃更改' }).click();
  await page.getByRole('button', { name: /异常告警/ }).first().click();
  await expect(webhook).toHaveValue('https://example.test/draft');
});

test('stub and template editors ignore the backdrop and keep same-page drafts after closing', async ({ page }) => {
  for (const [tab, open, title] of [
    ['mock', '新增挡板端口', '新增自定义运营商挡板端口'],
    ['lab', '模板管理', '短信场景模板管理'],
  ]) {
    await page.goto('/#' + tab);
    const trigger = page.getByRole('button', { name: open, exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: title });
    const name = dialog.locator('input').first();
    await name.fill('暂存的名称');
    await page.mouse.click(10, 80);
    await expect(name).toHaveValue('暂存的名称');
    if (tab === 'lab') {
      let message = '';
      page.once('dialog', async (prompt) => {
        message = prompt.message();
        await prompt.dismiss();
      });
      await dialog.getByTitle('编辑模板').first().click();
      expect(message).toContain('未保存');
      await expect(name).toHaveValue('暂存的名称');
    }
    await name.press('Escape');
    await expect(dialog).toBeHidden();
    await trigger.click();
    await expect(name).toHaveValue('暂存的名称');
    await page.keyboard.press('Escape');
  }
});
