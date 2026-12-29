import { expect, test, type Page } from '@playwright/test';

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

test('external and redirected targets require explicit selection and confirmation', async ({ page }) => {
  let sends = 0;
  await page.route(/\/api\/(send-single|load-tests\/start|conformance\/run)$/, route => {
    sends++;
    return route.fulfill({ status: 400, json: { error: 'test guard' } });
  });
  await page.route('**/api/channels', async route => {
    const [c] = await (await route.fetch()).json();
    await route.fulfill({ json: [
      { ...c, name: 'changed-host', host: 'example.invalid' },
      { ...c, name: 'changed-port', id: 'port', port: 65000 },
      ...['one', 'two'].map(id => ({ ...c, id, name: 'v3-' + id, isBuiltinMock: false, protocol: 'http_v3', host: id + '.invalid' })),
    ] });
  });
  await page.goto('/#lab');
  const destination = page.locator('select').filter({ hasText: 'v3-one' });
  await expect(destination).toHaveValue('');
  await expect(button(page, '一键全场景合规验收')).toBeDisabled();
  await destination.selectOption('one');
  const dialog = page.getByRole('alertdialog');
  for (const name of ['一键全场景合规验收', '发送并核验']) {
    await button(page, name).click();
    await expect(dialog).toContainText('one.invalid');
    await expect(dialog).toContainText('示例号码');
    await button(page, '取消').click();
  }
  await page.goto('/#loadtest');
  const check = (name: string) => page.locator('label').filter({ hasText: name }).locator('input[type=checkbox]');
  await button(page, '仅内置 Mock').click();
  for (const name of ['changed-host', 'changed-port', 'v3-one', 'v3-two']) await expect(check(name)).not.toBeChecked();
  await button(page, /场景三 · 主容量全混/).click();
  await expect(page.getByText(/只勾选要测试/)).toBeVisible();
  await check('v3-one').check();
  await button(page, /场景三 · 主容量全混/).click();
  await expect(check('v3-one')).toBeChecked();
  await expect(check('v3-two')).not.toBeChecked();
  await button(page, '启动压测').click();
  await expect(dialog).toContainText('one.invalid');
  await expect(dialog).not.toContainText('two.invalid');
  await button(page, '取消').click();
  expect(sends).toBe(0);
});

test('history ignores late responses, resets pagination and refuses reversed dates', async ({ page }) => {
  const requests: URL[] = [];
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/stub/records/**', async route => {
    const url = new URL(route.request().url());
    requests.push(url);
    const phone = url.searchParams.get('phone') || '';
    if (phone === '111') await slow;
    const total = url.pathname.endsWith('/mo') ? 0 : phone ? 2 : 31;
    const items = Array.from({ length: Math.min(2, total) }, (_, i) => ({
      id: i, phone, protocol: 'cmpp2', updatedAt: Date.now(), text: 'record-' + phone + '-' + i, segments: [],
    }));
    await route.fulfill({ json: { items, total } });
  });
  await page.goto('/#mock');
  await button(page, '数据留存与追溯').click();
  await button(page, /MT \/ MO 短信留存/).click();
  await button(page, '下一页').click();
  await expect.poll(() => requests.at(-1)?.searchParams.get('offset')).toBe('30');
  const input = page.getByPlaceholder('按手机号/特服号筛选');
  await input.fill('111');
  await expect.poll(() => requests.some(r => r.searchParams.get('phone') === '111')).toBeTruthy();
  await input.fill('222');
  await button(page, '检索').click();
  await expect(page.getByText('record-222-1')).toBeVisible();
  expect(requests.at(-1)?.searchParams.get('offset') ?? '0').toBe('0');
  const late = page.waitForResponse(r => r.url().includes('phone=111'));
  release();
  await late;
  await expect(page.getByText('record-222-1')).toBeVisible();
  expect(requests.filter(r => r.searchParams.get('phone') === '222')).toHaveLength(1);
  await button(page, /MO 上行推送\/接收留存/).click();
  await expect(page.getByText('未检索到符合条件的 MO 上行留存记录')).toBeVisible();
  const count = requests.length;
  const dates = page.locator('input[type=datetime-local]');
  await dates.nth(0).fill('2026-01-03T12:00');
  await dates.nth(1).fill('2026-01-01T12:00');
  await button(page, '检索').click();
  await expect(page.getByRole('alert')).toContainText('开始时间不能晚于');
  await expect(button(page, '导出 CSV')).toBeDisabled();
  await page.waitForTimeout(300);
  expect(requests).toHaveLength(count);
});

test('lab expands the same template regardless of navigation, and restores hand edits with selection', async ({ page }) => {
  await page.route('**/api/templates', async route => {
    const [tpl] = await (await route.fetch()).json();
    await route.fulfill({ json: [{ ...tpl, name: '变量演示', content: '{seq}/{rand6}/{phone}/{time}' }] });
  });
  const text = page.getByLabel('短信正文', { exact: true });
  const sample = '10001/682914/13800138000/14:30:00';
  await page.goto('/#lab');
  await expect(text).toHaveValue(sample);
  await page.reload();
  await expect(text).toHaveValue(sample);
  await button(page, '变量演示').click();
  await expect(text).toHaveValue(sample);
  await button(page, /使用模板原文/).click();
  await expect(text).toHaveValue('{seq}/{rand6}/{phone}/{time}');
  await text.fill('未保存的手写正文');
  await page.getByLabel('目标手机号').fill('13900000009');
  await button(page, 'UCS-2').click();
  await button(page, /7字节/).click();
  await text.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(2, 4));
  await button(page, '变量演示').click();
  await button(page, '撤销替换').click();
  await expect(text).toBeFocused();
  expect(await text.evaluate(el => [(el as HTMLTextAreaElement).selectionStart, (el as HTMLTextAreaElement).selectionEnd])).toEqual([2, 4]);
  await button(page, '通道管理').click();
  await button(page, '场景实验室').click();
  await expect(text).toHaveValue('未保存的手写正文');
  await expect(page.getByLabel('目标手机号')).toHaveValue('13900000009');
  for (const name of ['UCS-2', /7字节/]) await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true');
});

test('a delayed template never replaces input, and delivery statuses stay bound to the sent draft', async ({ page }) => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/templates', async route => { await ready; await route.continue(); });
  let statuses: string[] = [];
  await page.route('**/api/send-single', async route => {
    const body = route.request().postDataJSON();
    await route.fulfill({ json: { ...body, success: true, protocol: 'cmpp2',
      segmentResults: statuses.map((stat, i) => ({
        index: i + 1, total: statuses.length, msgId: 'msg' + i, resultCode: 0, latencyMs: 2,
        reportStatus: stat, reportLatencyMs: 15,
      })),
    } });
  });
  await page.goto('/#lab');
  const text = page.getByLabel('短信正文', { exact: true });
  await text.fill('加载期间手写');
  release();
  await expect(button(page, '发送并核验')).toBeEnabled();
  await expect(text).toHaveValue('加载期间手写');
  for (const [reports, expected] of [
    [[''], '已提交，待回执'],
    [['UNDELIV'], '回执未送达'],
    [['DELIVRD', 'UNDELIV'], '部分送达'],
    [['DELIVRD'], '实发与回执核验完成'],
  ] as const) {
    statuses = [...reports];
    await button(page, '发送并核验').click();
    await expect(page.getByText(expected, { exact: true })).toBeVisible();
  }
  await page.getByLabel('目标手机号').fill('13900000001');
  await expect(page.getByText(/上次发送结果/)).toBeVisible();
  await page.getByLabel('目标手机号').fill('13800138000');
  await text.fill('修改之后');
  await expect(page.getByText('实发与回执核验完成', { exact: true })).toBeHidden();
  await expect(page.getByText(/上次发送结果/)).toBeVisible();
});

test('rule and account drafts survive navigation in memory until discarded', async ({ page }) => {
  await page.goto('/#mock');
  const rules = button(page, /响应规则引擎/);
  const accounts = button(page, /SP 鉴权账号/);
  const name = page.locator('#mock-ruleForm-name');
  const secret = page.locator('#mock-accountForm-password');
  await rules.click();
  await name.fill('规则草稿');
  await accounts.click();
  await secret.fill('test-only-draft-secret');
  await page.locator('#mock-accountForm-account').fill('unsaved-account');
  await button(page, '通道管理').click();
  await page.goBack();
  await rules.click();
  await expect(name).toHaveValue('规则草稿');
  await accounts.click();
  await expect(secret).toHaveValue('test-only-draft-secret');
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain('test-only-draft-secret');
  await button(page, '放弃填写').click();
  await button(page, '确认放弃').click();
  await expect(secret).toHaveValue('');
  await page.goto('/#channels');
  await page.goto('/#mock');
  await accounts.click();
  await expect(secret).toHaveValue('');
});

test('repeated invalid starts refocus the rate, with accessible inputs and no request', async ({ page }) => {
  let sends = 0;
  await page.route('**/api/load-tests/start', route => { sends++; return route.abort(); });
  await page.goto('/#loadtest');
  await button(page, '一键选中全协议全场景混压').click();
  const rate = page.getByLabel(/目标速率/);
  await page.locator('label[for=load-targetQps]').click();
  await expect(rate).toBeFocused();
  await rate.fill('100001');
  for (let n = 0; n < 2; n++) {
    await button(page, '启动压测').click();
    await expect(rate).toBeFocused();
    await expect(rate).toBeInViewport();
    await expect(rate).toHaveAccessibleDescription(/目标速率需在/);
  }
  await rate.fill('1');
  await expect(page.getByRole('alert')).toBeHidden();
  const prefix = page.getByLabel(/号段前缀/);
  await prefix.fill('12');
  await button(page, '启动压测').click();
  await expect(prefix).toBeFocused();
  await prefix.fill('1390000');
  expect(sends).toBe(0);
  const missing = await page.locator('main input:visible,main select:visible,main textarea:visible').evaluateAll(els =>
    els.filter(el => !el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby') && !(el as HTMLInputElement).labels?.length)
      .map(el => el.outerHTML.slice(0, 120)));
  expect(missing).toEqual([]);
});

test('new channels start blank for every protocol and invalid saves focus the right field', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  const payloads: Record<string, string>[] = [];
  await page.route('**/api/channels', route => {
    if (route.request().method() !== 'POST') return route.continue();
    payloads.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: '保留草稿供检查' } });
  });
  await page.goto('/#channels');
  await button(page, '新增外部通道').click();
  const name = page.locator('#channel-name');
  const host = page.locator('#channel-host');
  await button(page, '按模拟示例填充').click();
  await expect(page.locator('#channel-password')).not.toHaveValue('');
  await page.locator('#channel-protocol').selectOption('cmpp3');
  await expect(page.locator('#channel-password')).toHaveValue('');
  await name.fill('测试通道');
  await host.fill('invalid host');
  await button(page, '保存通道').click();
  await expect(host).toBeFocused();
  await expect(host).toHaveAccessibleDescription(/有效的 IP/);
  await expect(host).toBeInViewport();
  await expect(name).toHaveValue('测试通道');
  await host.fill('gateway.invalid');
  const protocol = page.locator('#channel-protocol');
  for (const option of await protocol.locator('option').evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value))) {
    await protocol.selectOption(option);
    await expect(page.locator('#channel-account')).toHaveValue('');
    await expect(page.locator('#channel-password')).toHaveValue('');
    const n = payloads.length;
    if (option === 'http_plain' || option === 'http_techown') {
      await button(page, '保存通道').click();
      await expect(page.locator('#channel-account')).toBeFocused();
      expect(payloads.length).toBe(n);
      continue;
    }
    await button(page, '保存通道').click();
    await expect.poll(() => payloads.length).toBe(n + 1);
    await expect(button(page, '保存通道')).toBeEnabled();
    expect(payloads[n]).toMatchObject({ protocol: option, password: '', account: '' });
  }
});

test('handshake results and pending replies are invalidated on endpoint edits', async ({ page }) => {
  let late = false;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/channels/*/test', async route => {
    if (late) await wait;
    await route.fulfill({ json: { ok: true, message: 'A-endpoint-success' } });
  });
  await page.route('**/api/channels/*', route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const data = route.request().postDataJSON();
    expect(data.password).toBe('mock-secret');
    return route.fulfill({ json: data });
  });
  await page.goto('/#channels');
  const row = page.locator('.channel-table tbody tr').filter({ hasText: 'CMPP 2' }).first();
  const handshake = row.getByRole('button', { name: '测试握手' });
  const success = row.getByText('A-endpoint-success');
  const edit = async (host: string) => {
    await row.getByTitle('编辑通道', { exact: true }).click();
    await page.locator('#channel-host').fill(host);
    await button(page, '保存通道').click();
    await expect(page.getByRole('dialog')).toBeHidden();
  };
  await handshake.click();
  await expect(success).toBeVisible();
  await edit('b.invalid');
  await expect(row.getByText(/待复测/)).toBeVisible();
  await expect(success).toBeHidden();
  late = true;
  await handshake.click();
  await expect(row.getByText('握手中')).toBeVisible();
  await edit('c.invalid');
  release();
  await expect(handshake).toBeEnabled();
  await expect(success).toBeHidden();
});

async function reports(page: Page, count: number, failFirst = false) {
  let reads = 0;
  const runs = ['最近的测试', '较早的测试'].slice(0, count).map((name, i) => ({
    id: 'review-' + i, name, startedAt: Date.now() - i * 1000, status: 'completed',
    config: {
      name, channelIds: ['ch-mock-cmpp2'], loadMode: 'constant', targetQps: 5, scenarios: [],
      stepStartQps: 1, stepIncrementQps: 1, stepIntervalSec: 2, stepMaxQps: 10, burstBaseQps: 1,
      burstPeakQps: 10, burstCycleSec: 10, burstPeakSec: 2, totalMessages: 50, durationSec: 10,
      connectionsPerChannel: 1, windowSize: 8, encodingMode: 'auto', udhMode: '6byte',
      phoneMode: 'sequence', phonePrefix: '1390000', packetCaptureMode: 'none', packetSampleRate: 1,
    },
  }));
  await page.route('**/api/load-tests', route => route.fulfill({ json: runs }));
  await page.route('**/api/load-tests/review-*', route => {
    const id = route.request().url().split('/').pop();
    const idx = runs.findIndex(run => run.id === id);
    if (route.request().method() === 'DELETE') {
      runs.splice(idx, 1);
      return route.fulfill({ json: { ok: true } });
    }
    reads++;
    if (failFirst && reads === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: { run: runs[idx], snapshots: [] } });
  });
  return () => reads;
}

test('reports retry, keyboard selection and rerun cancellation preserve the previous plan', async ({ page }) => {
  const reads = await reports(page, 1, true);
  await page.goto('/#loadtest');
  const task = page.getByLabel('任务名称');
  await task.fill('编排草稿');
  await button(page, '仅内置 Mock').click();
  const checked = page.locator('label input:checked');
  const selected = await checked.count();
  await button(page, '历史报告').click();
  await button(page, '重试加载').click();
  const rerun = button(page, '以此配置复压');
  await expect(rerun).toBeEnabled();
  await page.getByTitle('刷新列表').click();
  await expect.poll(reads).toBe(3);
  const title = button(page, '最近的测试');
  await title.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: '最近的测试' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(page, '返回报告列表')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(title).toBeFocused();
  await rerun.click();
  await button(page, '取消').click();
  await button(page, '压测编排').click();
  await expect(task).toHaveValue('编排草稿');
  await button(page, '历史报告').click();
  await rerun.click();
  await button(page, '确认载入').click();
  await expect(task).toHaveValue('最近的测试');
  await expect(page.getByLabel('选择已存方案')).toHaveValue('');
  await button(page, '恢复之前的草稿').click();
  await expect(task).toHaveValue('编排草稿');
  await expect(checked).toHaveCount(selected);
});

test('deleting the newest and last report updates both dashboard and packet shortcuts', async ({ page }) => {
  await reports(page, 2);
  await page.goto('/#reports');
  for (const left of [1, 0]) {
    await page.getByTitle('删除报告').first().click();
    await button(page, '确认删除').click();
    await expect(page.getByTitle('删除报告')).toHaveCount(left);
    await button(page, '监控大盘').click();
    const history = button(page, /载入上次报告波形/);
    await expect(history).toHaveCount(left);
    if (left) await expect(history).toContainText('较早的测试');
    await button(page, '抓包审计').click();
    await button(page, '通道筛选').click();
    await expect(button(page, /最近压测通道/)).toHaveCount(left);
    await button(page, '历史报告').click();
  }
});

test('paused packet export freezes IDs and order, arrow keys scroll only the focused list', async ({ page }) => {
  const frames = Array.from({ length: 400 }, (_, i) => ({
    id: 'pkt-' + i, timestamp: Date.now(), direction: 'outbound', source: 'client', protocol: 'cmpp2',
    commandName: 'SUBMIT', sequenceId: i, length: 1, rawHex: '00', fields: [], commandId: 4, summary: 'packet ' + i,
  }));
  let push: () => void;
  await page.routeWebSocket('**/ws*', ws => {
    push = () => ws.send(JSON.stringify({ type: 'packet_batch', payload: frames.slice(150) }));
  });
  await page.route('**/api/packets?*', route => route.fulfill({ json: frames.slice(0, 150) }));
  await page.goto('/#packets');
  const list = page.getByRole('region', { name: '抓包列表' });
  const selected = list.locator('tr[aria-selected=true]');
  await expect(list.locator('tbody tr')).toHaveCount(150);
  await button(page, '暂停刷新').click();
  await expect.poll(() => typeof push).toBe('function');
  push!();
  await list.focus();
  for (const key of ['ArrowDown', 'ArrowUp']) {
    for (let i = 0; i < 25; i++) await page.keyboard.press(key);
    await expect(selected).toHaveAttribute('data-packet-id', key === 'ArrowDown' ? 'pkt-25' : 'pkt-0');
    await expect(selected).toBeInViewport();
    expect(await selected.evaluate(el => el.getBoundingClientRect().top >= el.closest('table')!.querySelector('thead')!.getBoundingClientRect().bottom - 1)).toBeTruthy();
  }
  await button(page, '通道筛选').focus();
  await page.keyboard.press('ArrowDown');
  await expect(selected).toHaveAttribute('data-packet-id', 'pkt-0');
  await button(page, '导出当前快照').click();
  const download = page.waitForEvent('download');
  await button(page, '确认导出').click();
  const { readFile } = await import('node:fs/promises');
  const data = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(data.map((p: { id: string }) => p.id)).toEqual(frames.slice(0, 150).map(p => p.id));
  await button(page, /^json$/i).click();
  await expect(page.getByRole('alertdialog')).toContainText(/最多 500 帧.*暂停仅冻结页面/);
  await button(page, '取消').click();
});

test('MT cannot overwrite MO totals and event exports follow the last applied filter', async ({ page }) => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/stub/records/inbox?*', async route => {
    await wait;
    await route.fulfill({ json: { total: 99, items: [] } });
  });
  await page.route('**/api/stub/records/mo?*', route => route.fulfill({ json: { total: 0, items: [] } }));
  const queries: URL[] = [];
  await page.route('**/api/stub/events?*', route => {
    const url = new URL(route.request().url());
    queries.push(url);
    const account = url.searchParams.get('account');
    return route.fulfill({ json: { total: account ? 1 : 31, items: [{ id: 1, account, summary: 'event-' + account }] } });
  });
  await page.route('**/api/stub/events/export?*', route => route.fulfill({ json: [] }));
  await page.goto('/#mock');
  await button(page, '数据留存与追溯').click();
  const mt = page.waitForRequest('**/api/stub/records/inbox?*');
  await button(page, /MT \/ MO 短信留存/).click();
  await mt;
  await button(page, /MO 上行推送\/接收留存/).click();
  await expect(page.getByText('未检索到符合条件的 MO 上行留存记录')).toBeVisible();
  const done = page.waitForResponse('**/api/stub/records/inbox?*');
  release();
  await done;
  await expect(page.getByText('共 0 条持久留存记录')).toBeVisible();
  await button(page, /会话与事件审计/).click();
  await button(page, '下一页').click();
  await expect.poll(() => queries.at(-1)?.searchParams.get('offset')).toBe('30');
  await page.getByLabel('筛选 SP 账号').fill('final');
  await expect(page.getByText('event-final')).toBeVisible();
  expect(queries.at(-1)?.searchParams.get('offset') ?? '0').toBe('0');
  const exported = page.waitForRequest('**/api/stub/events/export?*');
  await button(page, '导出 JSON').click();
  expect(new URL((await exported).url()).searchParams.get('account')).toBe('final');
  await page.getByLabel('事件开始时间').fill('2026-01-03T12:00');
  await page.getByLabel('事件结束时间').fill('2026-01-02T12:00');
  await expect(button(page, '导出 JSON')).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('开始时间不能晚于结束时间');
});

test('load presets wait for channel data before they can be clicked', async ({ page }) => {
  let release!: () => void;
  const loaded = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/channels', async route => {
    await loaded;
    await route.continue();
  });
  await page.goto('/#loadtest');
  const quick = button(page, '一键选中全协议全场景混压');
  const mocks = button(page, '仅内置 Mock');
  await expect(quick).toBeDisabled();
  await expect(mocks).toBeDisabled();
  release();
  await expect(mocks).toBeEnabled();
  await quick.click();
  await expect(page.getByText(/已选 [1-9]\d*\//)).toBeVisible();
  await expect(button(page, '启动压测')).toBeEnabled();
});
