import { test, expect } from '@playwright/test';

test('Plain and Techown channels switch between pull and callback modes on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto('/#channels');
  await page.getByRole('button', { name: '新增外部通道' }).click();
  const dialog = page.getByRole('dialog');
  for (const [protocol, path, port] of [['http_plain', '/plain/SmsMt.php', 8090], ['http_techown', '/techown/mt.php', 8091]] as const) {
    await dialog.locator('#channel-protocol').selectOption(protocol);
    await expect(dialog.locator('#channel-port')).toHaveValue(String(port));
    await expect(dialog.locator('#channel-httpSendPath')).toHaveValue(path);
    const policy = dialog.getByLabel('回执覆盖策略');
    await expect(policy).toHaveValue('latest');
    await expect(dialog.getByLabel('优先按报告时间排序')).toBeChecked();
    for (const key of ['first', 'success', 'manual', 'latest']) {
      await policy.selectOption(key);
      await expect(policy).toHaveValue(key);
    }
    const mode = dialog.getByRole('combobox', { name: '接收方式' });
    await expect(mode).toHaveValue('poll');
    await mode.selectOption('push');
    await expect(dialog).toContainText('http://127.0.0.1:' + (port + 10000) + '/' + protocol.slice(5) + '/callback');
    await expect(dialog).toContainText('仅限同机推送');
    const bind = dialog.locator('#channel-httpCallbackHost');
    for (const host of ['0.0.0.0', '::']) {
      await bind.fill(host);
      await expect(dialog).toContainText('不能作为网关推送目标');
      await expect(dialog).not.toContainText('http://' + host);
      await expect(dialog).toContainText('<网关可达的压测端IP>:' + (port + 10000));
    }
    await bind.fill('192.0.2.15');
    await expect(dialog).toContainText('http://192.0.2.15:' + (port + 10000) + '/' + protocol.slice(5) + '/callback');
    await dialog.getByLabel('空闲时也保持接收状态与上行').check();
    await expect(dialog.getByLabel('空闲时也保持接收状态与上行')).toBeChecked();
    await expect(dialog.locator('#channel-password')).toHaveAttribute('type', 'password');
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await mode.selectOption('poll');
    await expect(dialog.locator('#channel-httpCallbackPort')).toHaveCount(0);
  }
});

test('Plain and Techown stub presets fill the correct protocol and port', async ({ page }) => {
  await page.goto('/#mock');
  await page.getByRole('button', { name: '新增挡板端口', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新增自定义运营商挡板端口' });
  for (const [name, port] of [['Plain', 8090], ['Techown', 8091]] as const) {
    await dialog.getByRole('button', { name: name + ' (:' + port + ')' }).click();
    await expect(dialog.locator('#mock-newInstForm-protocol')).toHaveValue('http_' + name.toLowerCase());
    await expect(dialog.locator('#mock-newInstForm-port')).toHaveValue(String(port));
  }
});

test('Plain push credentials stay masked and the batch and method settings persist', async ({ page, request }) => {
  const endpoint = '/api/stub/instances';
  const created = await request.post(endpoint, { data: {
    name: 'Plain UI fixture', protocol: 'http_plain', host: '127.0.0.1', port: 38470, enabled: false,
  } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  try {
    await page.setViewportSize({ width: 390, height: 850 });
    await page.goto('/#mock');
    await page.getByRole('button', { name: /挡板实例/ }).click();
    const panel = page.locator('section').filter({ has: page.getByLabel('单条状态报告推送方式') }).last();
    const target = panel.getByLabel('状态报告推送地址', { exact: true });
    await target.fill('http://0.0.0.0:18090/plain/callback');
    await panel.getByRole('button', { name: '应用模拟参数' }).click();
    await expect(page.getByText(/不能指向 0\.0\.0\.0/).first()).toBeVisible();
    await target.fill('');
    await panel.getByLabel('单条状态报告推送方式').selectOption('p');
    await panel.getByLabel(/批量回执条数/).fill('20');
    await panel.getByLabel('推送账号 IUser').fill('push-test');
    const password = panel.getByLabel('Plain 推送密码', { exact: true });
    await expect(password).toHaveAttribute('type', 'password');
    await password.fill('push-only-demo');
    const saved = page.waitForResponse(res => res.url().endsWith(endpoint + '/' + id) && res.request().method() === 'PUT');
    await panel.getByRole('button', { name: '应用模拟参数' }).click();
    const result = await (await saved).json();
    expect(result).toMatchObject({ httpSmsPushMethod: 'p', httpPlainBatchSize: 20, httpPlainPushPasswordSet: true });
    expect(result.httpPlainPushPassword).toBeUndefined();
    await expect(password).toHaveValue('');
    await expect(page).toHaveURL(/#mock\/instances$/);
    await page.reload();
    await expect(panel.getByLabel('单条状态报告推送方式')).toHaveValue('p');
    await expect(panel.getByLabel(/批量回执条数/)).toHaveValue('20');
    await expect(password).toHaveValue('');
    await expect(panel.getByLabel('保存时清除推送密码')).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  } finally {
    await request.delete(endpoint + '/' + id);
  }
});
