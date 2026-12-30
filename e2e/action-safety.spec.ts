import { expect, test, type Page } from '@playwright/test';

function inputByCaption(page: Page, caption: string) {
  return page.getByText(caption, { exact: true }).locator('..').locator('input');
}

async function cancelAction(page: Page, title: string, detail: string) {
  const box = page.getByRole('alertdialog', { name: title });
  await expect(box).toContainText(detail);
  await expect(box.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();
}

test('channel secret hides on blur and deletion requires confirmation with failure and retry feedback', async ({ page, request }) => {
  const channel = {
    id: 'safety-channel', name: '通道保护测试', protocol: 'http_v3', account: 'local',
    host: '127.0.0.1', port: 35557, password: 'temporary-test-only',
  };
  const url = '/api/channels/' + channel.id;
  expect((await request.post('/api/channels', { data: channel })).status()).toBe(201);
  try {
    let deletes = 0;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**' + url, async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deletes++;
      if (deletes === 1) return route.fulfill({ json: { ok: false } });
      await wait;
      return route.continue();
    });
    await page.goto('/#channels');
    const row = page.locator('tr', { hasText: channel.name });
    await row.getByTitle('编辑通道').click();
    const key = page.getByLabel('通道鉴权密钥', { exact: true });
    await expect(key).toHaveAttribute('type', 'password');
    await page.getByRole('button', { name: '显示通道鉴权密钥' }).click();
    await expect(key).toHaveAttribute('type', 'text');
    await expect(key).toHaveValue(channel.password);
    await inputByCaption(page, '通道名称').first().focus();
    await expect(key).toHaveAttribute('type', 'password');
    await page.keyboard.press('Escape');
    const remove = row.getByTitle('删除通道');
    await remove.click();
    await cancelAction(page, '删除通道', channel.name);
    expect(deletes).toBe(0);
    const confirm = page.getByRole('alertdialog').getByRole('button', { name: '确认删除' });
    await remove.click();
    await confirm.click();
    await expect(page.getByText(/删除未成功/)).toBeVisible();
    await expect(row).toBeVisible();
    await remove.click();
    await confirm.click();
    await expect(page.getByRole('button', { name: '处理中…' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toBeVisible();
    release();
    await expect(row).toHaveCount(0);
    expect(deletes).toBe(2);
  } finally {
    await request.delete(url);
  }
});

test('invalid recipient blocks sending, and cancelling template deletion keeps the editor open', async ({ page, request }) => {
  const data = { id: 'safety-template', name: '删除保护模板', category: 'normal', content: '保留这条内容' };
  expect((await request.post('/api/templates', { data })).status()).toBe(201);
  try {
    let sends = 0;
    await page.route('**/api/send-single', (route) => { sends++; return route.abort(); });
    await page.goto('/#lab');
    await inputByCaption(page, '目标手机号').fill('not-a-phone');
    await page.getByRole('button', { name: '发送并核验' }).click();
    await expect(page.getByText(/目标手机号只能包含/)).toBeVisible();
    expect(sends).toBe(0);
    await page.getByRole('button', { name: '模板管理' }).click();
    const drawer = page.getByRole('dialog', { name: '短信场景模板管理' });
    const row = drawer.getByText(data.name, { exact: true }).locator('../../..');
    await row.getByTitle('删除模板').click();
    await cancelAction(page, '删除模板', data.name);
    await expect(drawer).toBeVisible();
    await row.getByTitle('删除模板').click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认删除' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await request.delete('/api/templates/' + data.id);
  }
});

test('demo never falls back to an enabled external channel', async ({ page }) => {
  let starts = 0;
  await page.route('**/api/channels', async (route) => {
    const channels = await (await route.fetch()).json();
    const inactive = channels.map((c: object) => ({ ...c, enabled: false }));
    const external = { ...channels[0], id: 'external-only', isBuiltinMock: false, enabled: true, host: 'example.invalid' };
    await route.fulfill({ json: [...inactive, external] });
  });
  await page.route('**/api/load-tests/start', (route) => { starts++; return route.abort(); });
  await page.goto('/#dashboard');
  await page.getByRole('button', { name: '一键 10 秒体验压测' }).click();
  await expect(page.getByText(/没有可用的本机模拟通道/)).toBeVisible();
  expect(starts).toBe(0);
});

test('invalid prefixes and callback URLs block plan saves without erasing edits', async ({ page }) => {
  let writes = 0;
  await page.route('**/api/plans', (route) => {
    if (route.request().method() === 'GET') return route.continue();
    writes++;
    return route.abort();
  });
  await page.goto('/#loadtest');
  await page.getByRole('button', { name: '一键选中全协议全场景混压' }).click();
  const prefix = inputByCaption(page, '号段前缀 (7位)');
  const save = page.getByRole('button', { name: '保存当前方案' });
  await prefix.fill('13wrong');
  await save.click();
  await expect(page.getByRole('alert')).toContainText('7 位数字');
  await prefix.fill('1380013');
  await page.getByText('SLA 熔断、探针与 Webhook').click();
  const webhook = page.getByLabel('压测完成 Webhook 地址', { exact: true });
  await expect(webhook).toHaveAttribute('type', 'password');
  await webhook.fill('ftp://invalid.test');
  await save.click();
  await expect(page.getByRole('alert')).toContainText('Webhook');
  await expect(webhook).toHaveValue('ftp://invalid.test');
  expect(writes).toBe(0);
});

test('mixed plan roundtrip preserves custom message bodies, categories and batch sizes', async ({ page, request }) => {
  let id = '';
  const channel = { id: 'plan-v3', name: 'V3 混压测试', protocol: 'http_v3', host: '127.0.0.1', port: 35556 };
  expect((await request.post('/api/channels', { data: channel })).status()).toBe(201);
  try {
    await page.goto('/#loadtest');
    await expect(page.getByText(channel.name, { exact: true }).first()).toBeVisible();
    await page.locator('label', { hasText: channel.name }).locator('input[type=checkbox]').check();
    await page.getByRole('button', { name: /场景三 · 主容量全混/ }).click();
    const name = '混合场景还原测试';
    await page.getByPlaceholder('方案名称（默认同任务名）').fill(name);
    const created = page.waitForResponse((r) => r.url().endsWith('/api/plans') && r.request().method() === 'POST');
    await page.getByRole('button', { name: '保存当前方案' }).click();
    const plan = await (await created).json();
    id = plan.id;
    expect(plan.config.scenarios.map((s: { batchSize: number }) => s.batchSize)).toEqual([500, 10, 1]);
    await page.reload();
    await page.locator('select').filter({ hasText: '选择已存方案' }).selectOption(id);
    const updated = page.waitForResponse((r) => r.url().endsWith('/api/plans') && r.request().method() === 'POST');
    await page.getByRole('button', { name: '更新方案' }).click();
    expect((await (await updated).json()).config.scenarios).toEqual(plan.config.scenarios);
    await page.getByTitle('删除所选方案').click();
    await cancelAction(page, '删除压测方案', name);
    await expect(page.getByTitle('删除所选方案')).toBeVisible();
  } finally {
    if (id) await request.delete('/api/plans/' + id);
    await request.delete('/api/channels/' + channel.id);
  }
});

test('SP credentials and exports require deliberate disclosure and invalid limits stay editable', async ({ page }) => {
  await page.goto('/#mock');
  await page.getByRole('button', { name: /SP 鉴权账号/ }).click();
  const row = page.locator('tbody tr', { hasText: '100001' });
  await expect(row).toContainText('••••');
  await expect(row).not.toContainText('mock-secret');
  await row.getByRole('button', { name: /显示.*密钥/ }).click();
  await expect(row).not.toContainText('••••');
  await page.getByRole('button', { name: '导出 JSON', exact: true }).click();
  await cancelAction(page, '导出 SP 账号', '明文鉴权密钥');
  await expect(row).toContainText('••••');
  await page.getByPlaceholder('例如：ext_client_01').fill('bad-limit');
  const key = page.getByPlaceholder('例如：prod-secret-123');
  await expect(key).toHaveAttribute('type', 'password');
  await key.fill('keep-this-value');
  await inputByCaption(page, '最大连接数 (0=不限)').fill('-1');
  await page.getByRole('button', { name: '保存 SP 账号' }).click();
  await expect(page.getByText(/日配额须为非负整数/)).toBeVisible();
  await expect(key).toHaveValue('keep-this-value');

  await page.getByRole('button', { name: '批量导入', exact: true }).click();
  const text = page.getByLabel('账号导入内容', { exact: true });
  const content = '[{"account":"test","password":"private-data"}]';
  await text.fill(content);
  await expect(text).toHaveCSS('opacity', '0');
  await page.getByRole('button', { name: '显示账号导入内容' }).click();
  await expect(text).toHaveCSS('opacity', '1');
  await expect(text).toHaveValue(content);
  await page.getByRole('button', { name: '隐藏账号导入内容' }).click();
  await expect(text).toHaveCSS('opacity', '0');
});

test('mock alerts, counter resets and failed downloads give actionable feedback', async ({ page }) => {
  await page.route('**/api/stub/rules/export?format=json', (route) => route.fulfill({ status: 500 }));
  await page.goto('/#mock');
  await page.getByRole('button', { name: /异常告警/ }).first().click();
  const url = page.getByLabel('告警 Webhook 地址', { exact: true });
  await expect(url).toHaveAttribute('type', 'password');
  await url.fill('invalid');
  await page.getByRole('button', { name: '保存告警策略' }).click();
  await expect(page.getByText(/请填写有效的 HTTP 或 HTTPS 告警/)).toBeVisible();
  await page.getByRole('button', { name: /响应规则引擎/ }).click();
  await page.getByRole('button', { name: '清空命中计数' }).click();
  await cancelAction(page, '清空命中计数', '规则');
  await page.getByRole('button', { name: '导出JSON', exact: true }).click();
  await expect(page.getByText('导出失败 (HTTP 500)')).toBeVisible();
});

test('MT confirmation cannot be reused to clear MO and refresh failures are reported', async ({ page }) => {
  const deleted: string[] = [];
  await page.route(/\/api\/(mock\/inbox|mo-inbox)(?:\?.*)?$/, (route) => {
    const request = route.request();
    if (request.method() === 'DELETE') {
      deleted.push(new URL(request.url()).pathname);
      return route.fulfill({ json: { ok: true } });
    }
    if (deleted.length && request.url().includes('mo-inbox')) return route.fulfill({ status: 503 });
    return route.continue();
  });
  await page.goto('/#mock');
  await page.getByRole('button', { name: '短信收发' }).click();
  await page.getByRole('button', { name: '清空收件箱' }).click();
  await cancelAction(page, '清空下行收件箱', '所有协议');
  await page.getByRole('button', { name: /上行 MO 记录/ }).click();
  await page.getByRole('button', { name: '清空 MO' }).click();
  const box = page.getByRole('alertdialog', { name: '清空上行 MO 记录' });
  await expect(box).toContainText('上行 MO 记录');
  expect(deleted).toEqual([]);
  await box.getByRole('button', { name: '确认清空' }).click();
  await expect(page.getByText(/上行记录刷新失败/)).toBeVisible();
  expect(deleted).toEqual(['/api/mo-inbox']);
});

test('retention validates days and distinguishes saved policy before pruning', async ({ page }) => {
  await page.goto('/#mock');
  await page.getByRole('button', { name: '数据留存与追溯' }).click();
  await page.getByRole('button', { name: /留存策略与趋势导出/ }).click();
  const days = inputByCaption(page, '归档快照留存（天）');
  await days.fill('1');
  await page.getByRole('button', { name: '保存留存策略' }).click();
  await expect(page.getByText(/归档留存天数须为/)).toBeVisible();
  await page.getByRole('button', { name: '立即清理过期数据' }).click();
  await cancelAction(page, '清理过期数据', '未保存的设置不会生效');
  await expect(days).toHaveValue('1');
});

test('packet credentials stay hidden until revealed and raw exports and clearing require confirmation', async ({ page }) => {
  const packet = {
    id: 'test-bind', protocol: 'smpp34', source: 'client', commandName: 'SMPP_BIND_TRANSCEIVER',
    timestamp: new Date().toISOString(), direction: 'outbound', sequenceId: 1, length: 6, rawHex: '736563726574',
    summary: 'private-summary', fields: [{ name: 'Password', value: 'private-value', length: 6, rawHex: '736563726574' }],
  };
  await page.route('**/api/packets?*', (route) => route.fulfill({ json: [packet] }));
  await page.goto('/#packets');
  await page.locator('tr', { hasText: packet.commandName }).click();
  await expect(page.getByText('private-value')).toHaveCount(0);
  await expect(page.getByText('private-summary')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '复制 Hex' })).toBeDisabled();
  await page.getByRole('button', { name: '显示敏感报文' }).click();
  await expect(page.getByText('private-value')).toBeVisible();
  await page.getByRole('button', { name: '隐藏报文' }).click();
  await expect(page.getByText('private-value')).toHaveCount(0);
  await page.getByRole('button', { name: /^json$/i }).click();
  await cancelAction(page, '导出原始抓包', '鉴权凭据');
  await page.getByRole('button', { name: '清空缓存' }).click();
  await cancelAction(page, '清空抓包缓存', '所有通道');
});
