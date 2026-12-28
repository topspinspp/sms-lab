import { expect, test } from '@playwright/test';

test('HTTP V3 live sockets follow the selected run across stop, reload, completion and parallel runs', async ({
  page, request,
}) => {
  const id = 'e2e-live-v3';
  const otherId = id + '-parallel';
  const endpoint = {
    id, name: 'E2E live V3', protocol: 'http_v3', host: '127.0.0.1', port: 35135,
  };
  const started: string[] = [];
  const strip = page.locator('[aria-label="HTTP V3 双侧实时连接状态"]');
  const expectIdle = async () => {
    await expect(strip).toContainText('常驻 Socket / 池上限');
    await expect(strip).toContainText('空闲保活：0');
    await expect(strip).toContainText('0/4');
    await expect(strip).not.toContainText('个发压通道');
  };
  async function start(loadMode: string, channelId = id, connections = 4) {
    const res = await request.post('/api/load-tests/start', {
      data: {
        name: 'E2E live sockets ' + connections, channelIds: [channelId], loadMode, targetQps: 12,
        connectionsPerChannel: connections, totalMessages: 4, durationSec: 40,
        enableReportTracking: false, loadWorkers: 1,
        scenarios: [{ templateId: '', customContent: 'test', weight: 1 }],
      },
    });
    expect(res.status()).toBe(201);
    const { id: runId } = await res.json();
    started.push(runId);
    return runId;
  }
  const stop = (runId: string) => request.post('/api/load-tests/stop', { data: { runId } });

  const stub = await request.post('/api/stub/instances', { data: endpoint });
  expect(stub.status()).toBe(201);
  try {
    const channel = await request.post('/api/channels', {
      data: { ...endpoint, account: '100001', password: 'mock-secret', connections: 4 },
    });
    expect(channel.status()).toBe(201);
    const runId = await start('constant');
    await page.goto('/#reports');
    await expect(page.locator('aside button[title="压测结束后才能删除报告"]')).toBeDisabled();
    await page.goto('/#dashboard');
    await expect(strip).toContainText('已建 Socket / 池上限');
    await expect(strip).toContainText('1 个发压通道');
    await expect(strip).not.toContainText('0/4');
    await stop(runId);
    await expectIdle();

    const shortId = await start('fixed_count');
    await expect.poll(async () => {
      const response = await request.get('/api/load-tests/' + shortId);
      return (await response.json()).run.status;
    }).toBe('completed');
    const detail = await (await request.get('/api/load-tests/' + shortId)).json();
    expect(detail.run.summary.channelMetrics[0].httpFreeSockets).toBeGreaterThan(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: /最近一次压测/ })).toBeVisible();
    await expectIdle();

    const other = await request.post('/api/channels', {
      data: { ...endpoint, id: otherId, name: 'E2E parallel', account: '100001', password: 'mock-secret', connections: 2 },
    });
    expect(other.status()).toBe(201);
    await start('constant');
    const second = await start('constant', otherId, 2);
    await page.getByRole('button', { name: /E2E live sockets 2/ }).click();
    await expect(strip).toContainText('1 个发压通道');
    await expect(strip).toContainText(/\d+\/2\b/);
    await stop(second);
    await expect(strip).toContainText(/\d+\/4\b/);
    await expect(strip).toContainText('1 个发压通道');
  } finally {
    for (const runId of started) {
      await stop(runId);
      await request.delete('/api/load-tests/' + runId);
    }
    await request.delete('/api/channels/' + otherId);
    await request.delete('/api/channels/' + id);
    await request.delete('/api/stub/instances/' + id);
  }
});
