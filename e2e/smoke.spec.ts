import { expect, test } from '@playwright/test';

const NAV_TABS = [
  { label: '监控大盘', assertText: /实时协议示波器|最近一次压测(波形快照|摘要)/ },
  { label: '压测编排', assertText: '选择压测目标通道' },
  { label: '场景实验室', assertText: '140 字节 PDU 分片刻度尺' },
  { label: '运营商挡板', assertText: '运营商挡板服务工作台' },
  { label: '通道管理', assertText: '运营商通道管理' },
  { label: '抓包审计', assertText: '通道筛选' },
  { label: '历史报告', assertText: /历史压测记录/ },
  { label: '回执中心', assertText: '状态报告收件箱' },
];

test.describe.serial('SMS-Lab Full-Stack UI E2E Smoke Suite', () => {
  test('1. Shell telemetry, 3-state theme switcher & 8-tab navigation', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');

    await expect(page.getByText('SMS-Lab')).toBeVisible();
    await expect(page.locator('header').getByText('在线', { exact: true })).toBeVisible();
    await expect(page.locator('header').getByText(/挡板 4\/4/)).toBeVisible();

    // Helper to compute relative RGB brightness (0-255) of a locator's backgroundColor
    const getBgLuminance = async (selector: string) =>
      page.locator(selector).first().evaluate((el) => {
        const bg = getComputedStyle(el).backgroundColor;
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return -1;
        return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
      });

    // 4-state theme cycle: light -> dark -> black (Obsidian) -> system -> light
    const html = page.locator('html');
    const themeBtn = page.getByRole('button', { name: '切换界面主题' });
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await getBgLuminance('.scope-surface')).toBeGreaterThan(220);

    await themeBtn.click();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('dark');
    expect(await getBgLuminance('.scope-surface')).toBeLessThan(40);

    await themeBtn.click();
    await expect(html).toHaveAttribute('data-theme', 'black');
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('black');
    expect(await getBgLuminance('body')).toBeLessThan(5);
    expect(await getBgLuminance('.scope-surface')).toBeLessThan(15);

    await themeBtn.click();
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('system');

    await themeBtn.click();
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('light');

    // Direct theme picker menu -> verify all new themes, decoupled accent, and env banner
    for (const [labelRe, expectedTheme] of [
      [/曜石纯黑/, 'black'],
      [/NOC 终端青绿/, 'cyber'],
      [/琥珀示波器/, 'amber'],
      [/深空极光紫/, 'midnight'],
      [/暖纸柔光/, 'paper'],
      [/高对比投影/, 'high-contrast'],
    ] as const) {
      await page.getByRole('button', { name: '选择主题风格' }).click();
      await page.getByRole('menuitemradio', { name: labelRe }).click();
      await expect(html).toHaveAttribute('data-theme', expectedTheme);
    }

    // Verify decoupled accent override and env caution banner, then restore defaults
    await page.getByRole('button', { name: '选择主题风格' }).click();
    await page.getByRole('button', { name: '通信绿' }).click();
    await expect(html).toHaveAttribute('data-accent', 'emerald');
    await page.getByRole('button', { name: '生产', exact: true }).click();
    await expect(page.locator('[aria-label^="环境警示条"]')).toBeVisible();
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '随主题' }).click();
    await page.getByRole('menuitemradio', { name: /浅色工作台/ }).click();
    await expect(html).toHaveAttribute('data-theme', 'light');

    // Navigate through all 8 tabs
    const nav = page.locator('nav[aria-label="主导航"]');
    for (const tab of NAV_TABS) {
      await nav.getByRole('button', { name: tab.label, exact: true }).click();
      await expect(page.getByText(tab.assertText).first()).toBeVisible();
      if (tab.label === '运营商挡板' || tab.label === '抓包审计') {
        await expect(page.locator('.scope-surface').first()).toBeVisible();
        expect(await getBgLuminance('.scope-surface')).toBeGreaterThan(220);
      }
    }

    expect(pageErrors).toEqual([]);
  });

  test('2. Channel management CRUD, builtin delete protection & handshake inspection', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#channels');
    await expect(page.getByRole('heading', { name: '运营商通道管理' })).toBeVisible();

    // Built-in mock channels must not render delete buttons
    const builtinRow = page.locator('tbody tr', { hasText: '内置移动 CMPP 2.0 通道' });
    await expect(builtinRow).toBeVisible();
    await expect(builtinRow.locator('button[title="删除通道"]')).toHaveCount(0);

    // Run concurrent handshake inspection on all 4 built-in mock channels
    await page.getByRole('button', { name: '全部握手巡检' }).click();
    await expect(builtinRow.locator('.text-ok')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('tbody tr .text-ok')).toHaveCount(4);

    // Create a temporary external channel pointing to isolated CMPP2 mock port (7890 + 19000 = 26890)
    await page.getByRole('button', { name: '新增外部通道' }).click();
    await page.getByPlaceholder('例如：生产移动 CMPP 3.0 通道').fill('E2E 临时移动通道');
    await page.locator('div:has(> label:text-is("端口 Port")) input').fill('26890');
    await page.getByRole('button', { name: '保存通道' }).click();

    const tempRow = page.locator('tbody tr', { hasText: 'E2E 临时移动通道' });
    await expect(tempRow).toBeVisible();
    await expect(tempRow).toContainText('127.0.0.1:26890');

    // Handshake verify & delete temporary channel
    await tempRow.getByRole('button', { name: '测试握手' }).click();
    await expect(tempRow.locator('.text-ok')).toBeVisible({ timeout: 15_000 });

    await tempRow.locator('button[title="删除通道"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认删除' }).click();
    await expect(tempRow).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test('3. Scenario Lab encoding preview, single send & 12-case conformance suite', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#lab');
    await expect(page.getByRole('heading', { name: '140 字节 PDU 分片刻度尺' })).toBeVisible();

    const textarea = page.getByPlaceholder(
      '输入长短信、复合 Emoji、生僻字或特殊符号进行拆分与协议实发校验...'
    );
    await textarea.fill(
      '【SMS-Lab】端到端测试：家庭👨‍👩‍👧‍👦国旗🇨🇳生僻字𠮷𪚥，重复文本触发长短信分段重组核验！'.repeat(3)
    );
    await expect(page.getByText(/100% 无损匹配/)).toBeVisible();

    await page.getByRole('button', { name: '发送并核验' }).click();
    await expect(page.getByText('实发与回执核验完成', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('网关重组 100% 无损一致', { exact: true })).toBeVisible();

    // Run 12-case automated conformance suite
    await page.getByRole('button', { name: '一键全场景合规验收' }).click();
    const modal = page.locator('div.fixed', {
      hasText: '全场景协议合规性自动化验收报告',
    });
    await expect(page.getByRole('heading', { name: '全场景协议合规性自动化验收报告' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(modal.getByText(/通过 12\/12 项/)).toBeVisible();

    // Close conformance modal
    await modal.locator('button').first().click();
    await expect(modal).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test('4. Load Test orchestration: default unchecked guard, short run & live charts', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#loadtest');
    await expect(page.getByRole('heading', { name: '选择压测目标通道' })).toBeVisible();

    // Verify channels start unchecked by default
    const startBtn = page.getByRole('button', { name: '启动压测' });
    await expect(startBtn).toBeDisabled();
    await expect(page.getByText('请先在步骤 1 勾选至少 1 个目标通道')).toBeVisible();

    // Select built-in CMPP 2.0 channel
    await page.locator('label', { hasText: '内置移动 CMPP 2.0 通道' }).click();
    await expect(startBtn).toBeEnabled();

    // Configure a fast deterministic fixed-count run: 25 msgs @ 50 QPS
    await page.getByRole('button', { name: '总量', exact: true }).click();
    await page.locator('div:has(> label:text-is("总条数 (逻辑短信)")) input').fill('25');
    await page.locator('div:has(> label:text-is("目标速率 (条/s)")) input').fill('50');

    await startBtn.click();

    // Redirects to Dashboard oscilloscope and renders live chart
    await expect(page.getByRole('heading', { name: /压测/ })).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.recharts-responsive-container svg').first()).toBeVisible({
      timeout: 15_000,
    });

    // Wait until the short run completes (status pill in top bar disappears)
    await expect(page.getByRole('button', { name: '压测运行中' })).toHaveCount(0, {
      timeout: 25_000,
    });

    expect(pageErrors).toEqual([]);
  });

  test('5. Packet Inspector channel filtering, search, decode tree & JSON/TXT export', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#packets');
    const channelFilterBtn = page.getByRole('button', { name: /通道筛选/ });
    await expect(channelFilterBtn).toBeVisible();

    // Should already have captured packets from previous steps
    await expect(page.getByText(/^[1-9]\d* 帧$/)).toBeVisible();

    // Expand collapsible channel filter bar & filter by built-in CMPP 2.0 channel chip
    await channelFilterBtn.click();
    const cmppChip = page.locator('button', { hasText: '内置移动 CMPP 2.0 通道' }).first();
    await cmppChip.click();
    await expect(page.locator('tbody tr').first()).toBeVisible();

    // Reset filter to all channels
    await page.getByRole('button', { name: /全部通道/ }).click();

    // Search for SUBMIT frames & inspect decode tree + hex dump
    const searchInput = page.getByPlaceholder(
      '全链路追踪：手机号 / MsgID / Sequence / 命令 / Hex (↑/↓切帧)'
    );
    await searchInput.fill('SUBMIT');
    const firstRow = page.locator('tbody tr').first();
    await expect(firstRow).toBeVisible();
    await firstRow.click();

    await expect(page.getByText('协议字段解码树')).toBeVisible();
    await expect(page.getByText('原始字节转储 (16 Bytes / Row)')).toBeVisible();

    // Exercise both confirmations and verify the downloaded, filtered content.
    for (const format of ['json', 'txt']) {
      await page.getByRole('button', { name: new RegExp('^' + format + '$', 'i') }).click();
      const prompt = page.getByRole('alertdialog', { name: '导出原始抓包' });
      await expect(prompt).toContainText('鉴权凭据');
      const response = page.waitForResponse((r) => r.url().includes('/api/packets/export?'));
      const download = page.waitForEvent('download');
      await prompt.getByRole('button', { name: '确认导出' }).click();
      const res = await response;
      expect(res.status()).toBe(200);
      expect(new URL(res.url()).searchParams.get('q')).toBe('SUBMIT');
      expect((await download).suggestedFilename()).toBe('sms-lab-packets.' + format);
      if (format === 'json') {
        const frames = await res.json();
        expect(Array.isArray(frames)).toBe(true);
        expect(frames.length).toBeGreaterThan(0);
      } else {
        expect(await res.text()).toContain('SUBMIT');
      }
    }

    expect(pageErrors).toEqual([]);
  });

  test('6. Mock Gateway MT inbox verification & MO uplink reverse push', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#mock');
    await page.getByRole('button', {name: '短信收发'}).click();
    await expect(page.getByRole('heading', { name: '上行短信 (MO) 反向推送模拟' })).toBeVisible();

    // MT inbox should hold messages from Scenario Lab + Load Test
    await expect(page.getByRole('button', { name: /下行收件箱 MT \([1-9]\d*\)/ })).toBeVisible();

    // Push an MO uplink message and verify it arrives in MO inbox tab
    await page.getByPlaceholder('主叫手机号').fill('13900139000');
    await page.getByPlaceholder('目的特服号').fill('10690001');
    await page.getByPlaceholder('输入上行回复内容...').fill('E2E_MO_REPLY_OK');
    await page.getByRole('button', { name: '推送上行 MO' }).click();

    await page.getByRole('button', { name: /上行 MO 记录/ }).click();
    await expect(page.locator('main').getByText('E2E_MO_REPLY_OK')).toBeVisible({ timeout: 15_000 });

    expect(pageErrors).toEqual([]);
  });

  test('7. Historical Reports detail, JSON/CSV/HTML export & one-click rerun prefill', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#reports');
    await expect(page.getByRole('heading', { name: /历史压测记录 \([1-9]\d*\)/ })).toBeVisible();

    // Verify all 3 report exports return HTTP 200 with expected content
    for (const fmt of ['json', 'csv', 'html'] as const) {
      const link = page.locator('a[download]', { hasText: `导出 ${fmt}` });
      await expect(link).toBeVisible();
      const href = await link.getAttribute('href');
      expect(href).toBeTruthy();

      const res = await page.request.get(href!);
      expect(res.status()).toBe(200);
      const body = await res.text();
      if (fmt === 'json') {
        const parsed = JSON.parse(body);
        expect(parsed.run).toBeTruthy();
      } else if (fmt === 'csv') {
        expect(body.startsWith('\uFEFF')).toBe(true);
        expect(body).toContain('=== 压测任务摘要 ===');
        expect(body).toContain('=== 每秒时序采样 ===');
      } else {
        expect(body).toContain('<!DOCTYPE html>');
      }
    }

    const remove = page.locator('aside button[title="删除报告"]').first();
    await remove.click();
    const prompt = page.getByRole('alertdialog', { name: '删除压测报告' });
    await expect(prompt).toContainText('永久删除');
    await prompt.getByRole('button', { name: '取消' }).click();
    await expect(remove).toBeVisible();

    // One-click rerun prefill should switch to LoadTest tab with channel already selected
    await page.getByRole('button', { name: '以此配置复压' }).click();
    await expect(page.getByRole('heading', { name: '选择压测目标通道' })).toBeVisible();
    await expect(page.getByRole('button', { name: '启动压测' })).toBeEnabled();

    expect(pageErrors).toEqual([]);
  });

  test('8. Carrier Stub Workbench: Rule Engine & SP Account CRUD', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#mock');
    await expect(page.getByRole('heading', { name: '运营商挡板服务工作台' })).toBeVisible();
    await expect(page.getByText('对外 0.0.0.0', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '切回本机' })).toBeVisible();

    // Rule Engine tab: quick preset inject & cleanup
    await page.getByRole('button', { name: /响应规则引擎/ }).click();
    await expect(page.getByText('按手机号 / 关键词 / SP账号规则化挡板引擎')).toBeVisible();
    await page.getByRole('button', { name: '流控拒收', exact: true }).click();
    const ruleRow = page.locator('tbody tr', { hasText: '13800001* 流控拒收' });
    await expect(ruleRow).toBeVisible();
    await ruleRow.locator('button[title="删除规则"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认删除' }).click();
    await expect(ruleRow).toHaveCount(0);

    // SP Account tab: verify pre-seeded builtin account, create, verify, delete
    await page.getByRole('button', { name: /SP 鉴权账号/ }).click();
    await expect(page.getByText('外部压测端 SP 鉴权账号、IP 白名单与 SGIP 多回调路由')).toBeVisible();
    await expect(page.locator('tbody tr', { hasText: '100001' })).toBeVisible();
    await page.getByPlaceholder('例如：ext_client_01').fill('e2e_sp_01');
    await page.getByPlaceholder('例如：prod-secret-123').fill('e2e-secret');
    await page.getByRole('button', { name: '保存 SP 账号' }).click();
    const accRow = page.locator('tbody tr', { hasText: 'e2e_sp_01' });
    await expect(accRow).toBeVisible();
    await accRow.locator('button[title="删除 SP 账号"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认删除' }).click();
    await expect(accRow).toHaveCount(0);

    // Return to instances tab & verify StubMonitorPanel (Global + Per-Carrier scopes)
    await page.getByRole('button', { name: '短信收发' }).click();
    await expect(page.getByRole('heading', { name: '上行短信 (MO) 反向推送模拟' })).toBeVisible();

    await page.getByRole('button', { name: '实时监控' }).click();
    const monitor = page.locator('section[aria-label="运营商挡板监控面板"]');
    await expect(monitor).toBeVisible();
    await expect(monitor.getByText('三网运营商挡板总吞吐示波器')).toBeVisible();
    await expect(monitor.getByText('中国移动 (CMPP)')).toBeVisible();
    await expect(monitor.getByText('中国联通 (SGIP)')).toBeVisible();
    await expect(monitor.getByText('中国电信 (SMGP)')).toBeVisible();
    await expect(monitor.locator('.recharts-responsive-container svg').first()).toBeVisible();

    // After Tests 3 & 4, CMCC received traffic must be > 0 and reflected in monitor + chart
    await expect(monitor.getByText(/收 [1-9]\d* \/ 拒/)).toBeVisible();
    await expect(monitor.getByText(/采样窗口 [1-9]\d*s/)).toBeVisible();

    // Switch through each carrier monitor view
    await monitor.getByRole('button', { name: /中国移动 CMPP/ }).click();
    await expect(monitor.getByText('中国移动 (CMPP) 分端口实例监控明细')).toBeVisible();
    const cmpp2InstanceRow = monitor.locator('tbody tr', { hasText: 'CMPP 2.0' }).first();
    await expect(cmpp2InstanceRow).not.toContainText('0 / 0 / 0');

    await monitor.getByRole('button', { name: /中国联通 SGIP/ }).click();
    await expect(monitor.getByText('中国联通 (SGIP) 分端口实例监控明细')).toBeVisible();

    await monitor.getByRole('button', { name: /中国电信 SMGP/ }).click();
    await expect(monitor.getByText('中国电信 (SMGP) 分端口实例监控明细')).toBeVisible();

    await monitor.getByRole('button', { name: /总监控面板/ }).click();
    await expect(monitor.getByText('三网运营商挡板总吞吐示波器')).toBeVisible();

    // Regression: switching to Load Test (selecting PDU/s), toggling Stub performance mode, and returning must preserve PDU/s
    await page.locator('nav[aria-label="主导航"] button', { hasText: '压测编排' }).click();
    await page.getByRole('button', { name: '底层 PDU/s' }).click();
    await expect(page.locator('label', { hasText: '目标速率 (PDU/s)' })).toBeVisible();
    await page.locator('div:has(> label:text-is("目标速率 (PDU/s)")) input').fill('250');

    await page.locator('nav[aria-label="主导航"] button', { hasText: '运营商挡板' }).click();
    const perfBtn = page.getByRole('button', { name: /一键高速挡板模式|已开启全量高速模式/ });
    await perfBtn.click();
    await expect(page.getByRole('button', { name: '已开启全量高速模式' })).toBeVisible();
    await page.getByRole('button', { name: '已开启全量高速模式' }).click();
    await expect(page.getByRole('button', { name: '一键高速挡板模式' })).toBeVisible();

    await page.locator('nav[aria-label="主导航"] button', { hasText: '压测编排' }).click();
    await expect(page.locator('label', { hasText: '目标速率 (PDU/s)' })).toBeVisible();
    await expect(page.locator('div:has(> label:text-is("目标速率 (PDU/s)")) input')).toHaveValue('250');

    // Verify client packet capture mode switch (off / sample with preset) & multi-core worker selector
    await page.getByRole('button', { name: '按比例抽样' }).click();
    await page.getByRole('button', { name: '0.1% (1/1000)' }).click();
    await expect(page.getByText(/每 1000 帧抽样 1 帧/)).toBeVisible();
    await page.getByRole('button', { name: '关闭抓包 (高速)' }).click();
    await expect(page.getByText('关闭(高速)')).toBeVisible();
    await page.getByLabel('发压多核并行引擎').selectOption('4');
    await expect(page.locator('aside').getByText(/4\s*核/)).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
});
