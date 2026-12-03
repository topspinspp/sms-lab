import { expect, test } from '@playwright/test';

test.describe.serial('P2: Advanced UI Interactions, Safety Guards & Regression Suite', () => {
  test('1. Channel lifecycle: connections config (1-200), enable/disable toggle & LoadTest/ScenarioLab enforcement', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto('/#channels');
    await expect(page.getByRole('heading', { name: '运营商通道管理' })).toBeVisible();

    // Create external channel with custom connections = 50
    await page.getByRole('button', { name: '新增外部通道' }).click();
    await page.getByPlaceholder('例如：生产移动 CMPP 3.0 通道').fill('E2E 50连接通道');
    await page.locator('div:has(> label:text-is("端口 Port")) input').fill('26890');
    await page.locator('div:has(> label:text-is("默认连接数 (1-200)")) input').fill('50');
    await page.getByRole('button', { name: '保存通道' }).click();

    const row = page.locator('tbody tr', { hasText: 'E2E 50连接通道' });
    await expect(row).toBeVisible();
    await expect(row).toContainText('50 连接');

    // Disable the channel -> row shows 已停用, handshake button disabled, switch to 启用 button
    await row.getByRole('button', { name: '停用', exact: true }).click();
    await expect(row.getByText('已停用')).toBeVisible();
    await expect(row.getByRole('button', { name: '测试握手' })).toBeDisabled();
    await expect(row.getByRole('button', { name: '启用', exact: true })).toBeVisible();

    // Verify LoadTest page shows disabled channel uncheckable and allows up to 200 connectionsPerChannel
    await page.locator('nav[aria-label="主导航"] button', { hasText: '压测编排' }).click();
    const disabledCard = page.locator('label', { hasText: 'E2E 50连接通道' });
    await expect(disabledCard).toBeVisible();
    await expect(disabledCard.getByText('已停用')).toBeVisible();
    await expect(disabledCard.locator('input[type="checkbox"]')).toBeDisabled();

    const connInput = page
      .locator('div:has(> div > label:text-is("每通道连接数 (1-200)")) input[type="number"]')
      .first();
    await expect(connInput).toHaveAttribute('max', '200');
    await connInput.fill('200');
    await expect(connInput).toHaveValue('200');

    // Verify per-channel connections toggle disables uniform override input cleanly
    const perChannelToggle = page.locator('label', { hasText: '按通道配置' }).locator('input');
    await perChannelToggle.check();
    await expect(connInput).toBeDisabled();
    await perChannelToggle.uncheck();
    await expect(connInput).toBeEnabled();

    // Verify top Toast positioning does not overlap bottom Webhook/SLA area
    await page.getByRole('button', { name: /一键选中全协议全场景混压/ }).click();
    const toastBox = await page.locator('[aria-live="polite"] > div').first().boundingBox();
    expect(toastBox).toBeTruthy();
    expect(toastBox!.y).toBeLessThan(200);

    // Verify ScenarioLab disables the disabled channel option in its selector
    await page.locator('nav[aria-label="主导航"] button', { hasText: '场景实验室' }).click();
    const disabledOpt = page.locator('option', { hasText: 'E2E 50连接通道' });
    await expect(disabledOpt).toBeDisabled();

    // Re-enable and clean up temporary channel
    await page.locator('nav[aria-label="主导航"] button', { hasText: '通道管理' }).click();
    const rowAgain = page.locator('tbody tr', { hasText: 'E2E 50连接通道' });
    await rowAgain.getByRole('button', { name: '启用', exact: true }).click();
    await expect(rowAgain.getByRole('button', { name: '停用', exact: true })).toBeVisible();
    await rowAgain.locator('button[title="删除通道"]').click();
    await expect(rowAgain).toHaveCount(0);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('2. Mock Gateway bind-host safety guard: canceling confirm dialog prevents 127.0.0.1 switch', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/#mock');
    await expect(page.getByText('对外 0.0.0.0', { exact: true })).toBeVisible();

    let bindHostApiCalled = false;
    await page.route('**/api/stub/bind-host', async (route) => {
      bindHostApiCalled = true;
      await route.continue();
    });

    // Dismiss confirmation dialog -> must NOT call /api/stub/bind-host and must stay on 0.0.0.0
    let dialogMessage = '';
    page.once('dialog', async (dialog) => {
      dialogMessage = dialog.message();
      await dialog.dismiss();
    });

    await page.getByRole('button', { name: '切回本机' }).click();
    await page.waitForTimeout(250);

    expect(dialogMessage).toContain('127.0.0.1');
    expect(bindHostApiCalled).toBe(false);
    await expect(page.getByText('对外 0.0.0.0', { exact: true })).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test('3. Dual-run comparison executive summary strip, delta percentages & keyboard packet navigation', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Trigger 2 fast deterministic load tests via API so Reports page has >=2 runs to compare
    for (const title of ['E2E 对比基准 A', 'E2E 对比样本 B']) {
      const startRes = await page.request.post('/api/load-tests/start', {
        data: {
          name: title,
          channelIds: ['ch-mock-cmpp2'],
          loadMode: 'fixed_count',
          totalMessages: 15,
          targetQps: 60,
          durationSec: 10,
          connectionsPerChannel: 1,
          windowSize: 16,
          enableReportTracking: true,
          drainTimeoutSec: 1,
          scenarios: [{ templateId: 'tpl-normal-otp', weight: 1 }],
        },
      });
      expect(startRes.status()).toBe(201);
      await expect
        .poll(
          async () => {
            const st = await (await page.request.get('/api/load-tests/active')).json();
            return st.running;
          },
          { timeout: 15_000 }
        )
        .toBe(false);
    }

    // Open Reports page and select 2 runs for side-by-side comparison
    await page.goto('/#reports');
    const checkboxes = page.locator('aside input[type="checkbox"]');
    await expect(checkboxes.nth(1)).toBeVisible();
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();

    await expect(page.getByRole('heading', { name: '双报告并排对比' })).toBeVisible();
    await expect(page.getByText('平均 PDU 吞吐变化')).toBeVisible();
    await expect(page.getByText('Submit P95 延迟变化')).toBeVisible();
    await expect(page.getByText('状态回执送达率变化')).toBeVisible();

    // Verify Packet Inspector keyboard ↑/↓ navigation & collapsible channel filter toggle
    await page.goto('/#packets');
    const filterBtn = page.getByRole('button', { name: /通道筛选/ });
    await filterBtn.click();
    await expect(page.getByRole('button', { name: /运营商挡板帧/ })).toBeVisible();
    await filterBtn.click();
    await expect(page.getByRole('button', { name: /运营商挡板帧/ })).toHaveCount(0);

    await expect(page.locator('tbody tr').nth(1)).toBeVisible();
    await page.locator('tbody tr').first().click();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByText('协议字段解码树')).toBeVisible();

    // Verify interactive time-window selectors on both Dashboard & Stub Monitor
    await page.goto('/#dashboard');
    const dashWinGroup = page.getByRole('group', { name: '压测监控采样时间窗口' });
    await expect(dashWinGroup).toBeVisible();
    await dashWinGroup.getByRole('button', { name: '15m', exact: true }).click();
    await dashWinGroup.getByRole('button', { name: '1h', exact: true }).click();
    await dashWinGroup.getByRole('button', { name: '全部', exact: true }).click();

    await page.goto('/#mock');
    const stubWinGroup = page.getByRole('group', { name: '挡板监控采样时间窗口' });
    await expect(stubWinGroup).toBeVisible();
    await stubWinGroup.getByRole('button', { name: '1m', exact: true }).click();
    await expect(page.getByText(/采样窗口 \d+s \/ 1m/)).toBeVisible();
    await stubWinGroup.getByRole('button', { name: '1h', exact: true }).click();
    await expect(page.getByText(/采样窗口 \d+s \/ 1h/)).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test('4. Zero console/page errors and no horizontal overflow across all 7 tabs in both Light & Dark themes', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto('/');
    const nav = page.locator('nav[aria-label="主导航"]');
    const tabLabels = [
      '监控大盘',
      '压测编排',
      '场景实验室',
      '运营商挡板',
      '通道管理',
      '抓包审计',
      '历史报告',
    ];

    for (const themePass of ['light', 'dark'] as const) {
      if (themePass === 'dark') {
        await page.getByRole('button', { name: '切换界面主题' }).click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      }
      for (const label of tabLabels) {
        await nav.getByRole('button', { name: label, exact: true }).click();
        await page.waitForTimeout(100);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth
        );
        expect(overflow, `Horizontal overflow on ${label} (${themePass})`).toBeLessThanOrEqual(2);
      }
    }

    // Restore light theme
    const themeBtn = page.getByRole('button', { name: '切换界面主题' });
    await themeBtn.click(); // system
    await themeBtn.click(); // light
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
