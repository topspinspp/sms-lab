import { expect, test } from '@playwright/test';

const NAV_TABS = [
  { label: '监控大盘', assertText: /实时协议示波器|最近一次压测波形快照/ },
  { label: '压测编排', assertText: '选择压测目标通道' },
  { label: '场景实验室', assertText: '140 字节 PDU 分片刻度尺' },
  { label: '模拟网关', assertText: '上行短信 (MO) 反向推送模拟' },
  { label: '通道管理', assertText: '运营商通道管理' },
  { label: '抓包审计', assertText: '压测通道过滤' },
  { label: '历史报告', assertText: /历史压测记录/ },
];

test.describe.serial('SMS-Lab Full-Stack UI E2E Smoke Suite', () => {
  test('1. Shell telemetry, 3-state theme switcher & 7-tab navigation', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');

    await expect(page.getByText('SMS-Lab')).toBeVisible();
    await expect(page.getByText('实时流在线')).toBeVisible();
    await expect(page.getByText(/模拟网关 4\/4/)).toBeVisible();

    // 3-state theme cycle: light -> dark -> system -> light
    const html = page.locator('html');
    const themeBtn = page.getByRole('button', { name: '切换界面主题' });
    await expect(html).toHaveAttribute('data-theme', 'light');

    await themeBtn.click();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('dark');

    await themeBtn.click();
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('system');

    await themeBtn.click();
    await expect(html).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => localStorage.getItem('sms-lab-theme'))).toBe('light');

    // Navigate through all 7 tabs
    const nav = page.locator('nav[aria-label="主导航"]');
    for (const tab of NAV_TABS) {
      await nav.getByRole('button', { name: tab.label, exact: true }).click();
      await expect(page.getByText(tab.assertText).first()).toBeVisible();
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
    await expect(page.getByText('发送完成', { exact: true })).toBeVisible({ timeout: 15_000 });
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
    await expect(page.getByRole('button', { name: '压测进行中' })).toHaveCount(0, {
      timeout: 25_000,
    });

    expect(pageErrors).toEqual([]);
  });

  test('5. Packet Inspector channel filtering, search, decode tree & JSON/TXT export', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#packets');
    await expect(page.getByText('压测通道过滤')).toBeVisible();

    // Should already have captured packets from previous steps
    await expect(page.getByText(/^[1-9]\d* 帧$/)).toBeVisible();

    // Filter by built-in CMPP 2.0 channel chip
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

    // Verify JSON & TXT export endpoints
    const jsonHref = await page.locator('a[download]', { hasText: 'json' }).getAttribute('href');
    const txtHref = await page.locator('a[download]', { hasText: 'txt' }).getAttribute('href');
    expect(jsonHref).toBeTruthy();
    expect(txtHref).toBeTruthy();

    const jsonRes = await page.request.get(jsonHref!);
    expect(jsonRes.status()).toBe(200);
    const exportedJson = await jsonRes.json();
    expect(Array.isArray(exportedJson)).toBe(true);
    expect(exportedJson.length).toBeGreaterThan(0);

    const txtRes = await page.request.get(txtHref!);
    expect(txtRes.status()).toBe(200);
    const exportedTxt = await txtRes.text();
    expect(exportedTxt).toContain('SUBMIT');

    expect(pageErrors).toEqual([]);
  });

  test('6. Mock Gateway MT inbox verification & MO uplink reverse push', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#mock');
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

    // One-click rerun prefill should switch to LoadTest tab with channel already selected
    await page.getByRole('button', { name: '以此配置复压' }).click();
    await expect(page.getByRole('heading', { name: '选择压测目标通道' })).toBeVisible();
    await expect(page.getByRole('button', { name: '启动压测' })).toBeEnabled();

    expect(pageErrors).toEqual([]);
  });
});
