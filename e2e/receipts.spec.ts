import { test, expect } from '@playwright/test';

test('idle HTTP receipts can be queried without a running task on a narrow screen', async ({ page, request }) => {
  const host = '127.0.0.1';
  const id = 'receipt-idle-plain';
  const stub = await request.post('/api/stub/instances', { data: {
    protocol: 'http_plain', name: 'Receipt fixture', host, port: 38476, enabled: true,
  } });
  expect(stub.status()).toBe(201);
  const stubId = (await stub.json()).id;
  try {
    const channel = await request.post('/api/channels', { data: {
      id, name: 'Receipt channel', protocol: 'http_plain', host, port: 38476, account: 'lab', password: 'testpass',
      httpCallbackHost: host, httpCallbackPort: 38477, connections: 1,
    } });
    expect(channel.status()).toBe(201);
    expect((await request.post('/api/channels/' + id + '/connect')).ok()).toBeTruthy();
    const fields = { MsgId: '00000000000000997302', Mobile: '13812345678', Stat: 'DELIVRD' };
    for (const Stat of ['DELIVRD','DELIVRD','UNDELIV']) {
      const ack = await request.get('http://127.0.0.1:38477/plain/callback', { params: { ...fields, Stat } });
      expect(await ack.text()).toBe('0');
    }
    await page.setViewportSize({ width: 375, height: 780 });
    await page.goto('/#reports');
    await page.getByRole('button', { name: '状态报告收件箱' }).click();
    await page.getByRole('group', { name: '回执分类' }).getByRole('button', { name: '未匹配' }).click();
    await page.getByLabel('消息 ID', { exact: true }).fill(fields.MsgId);
    await page.getByRole('button', { name: '查询回执' }).click();
    const row = page.getByRole('article').filter({ hasText: fields.MsgId });
    await expect(row).toContainText('138****5678');
    await expect(row).toContainText('收到 3 次');
    await expect(row).toContainText('冲突 1 次 · 修正 1 次');
    await expect(row).toContainText('重复 1 次');
    await expect(row).toContainText('UNDELIV');
    await row.getByRole('button',{name:'查看轨迹'}).click();
    await expect(row.getByText('已自动修正')).toBeVisible();
    await expect(row.getByText('首次接收')).toBeVisible();
    await expect(row).toContainText('未匹配');
    await expect(page.getByText('筛选结果 1 条唯一回执')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.getByLabel('完整手机号').fill('13812345679');
    await page.getByRole('button', { name: '查询回执' }).click();
    await expect(page.getByText('没有符合条件的回执')).toBeVisible();
    await page.getByRole('button', { name: '重置', exact:true }).click();
    await expect(row).toBeVisible();
  } finally {
    await request.delete('/api/channels/' + id);
    await request.delete('/api/stub/instances/' + stubId);
  }
});

test('manual Techown decisions persist, require confirmation and reject outdated candidates', async ({page,request}) => {
  const id='review-techown', host='127.0.0.1', port=38478;
  const stub = await request.post('/api/stub/instances',{data:{
    name:'Review fixture',protocol:'http_techown',host,port,enabled:true,
  }});
  expect(stub.status()).toBe(201);
  const stubId = (await stub.json()).id;
  try {
    const config = { id,name:'Review techown',protocol:'http_techown',host,port,account:'review',password:'lab-test',
      httpCallbackHost:host,httpCallbackPort:38479,connections:1 };
    expect((await request.post('/api/channels',{data:{...config,receiptPolicy:'invalid'}})).status()).toBe(400);
    const created = await request.post('/api/channels',{data:config});
    expect((await created.json()).receiptPolicy).toBe('latest');
    const changed = await request.put('/api/channels/'+id,{data:{...config,receiptPolicy:'manual',receiptTimeOrder:false}});
    expect((await changed.json()).receiptPolicy).toBe('manual');
    const saved = await request.put('/api/channels/'+id,{data:config});
    expect(await saved.json()).toMatchObject({receiptPolicy:'manual',receiptTimeOrder:false});
    expect((await request.post('/api/channels/'+id+'/connect')).ok()).toBeTruthy();
    const msg='00000000009876543211';
    const push = async (su:string) => {
      const r = await request.get('http://127.0.0.1:38479/techown/callback',{params:{
        id:msg,op:'dr',sa:'13800001234',su,rp:su==='DELIVRD'?'0':'1',di:'1',
      }});
      expect(await r.text()).toBe('0');
    };
    await push('REJECTD');
    await push('DELIVRD');
    const get = async () => (await (await request.get('/api/receipts?channelId='+id)).json()).items[0];
    const candidate = await get();
    await page.setViewportSize({width:375,height:780});
    await page.goto('/#reports');
    await page.getByRole('button',{name:'状态报告收件箱'}).click();
    await page.getByRole('group', { name: '回执分类' }).getByRole('button', { name: '待确认' }).click();
    await page.getByRole('button',{name:'查询回执'}).click();
    const row = page.getByRole('article').filter({hasText:msg});
    await expect(row).toContainText('待确认 DELIVRD');
    await row.getByRole('button',{name:'采用新状态'}).click();
    const approve = page.getByRole('button',{name:'确认覆盖',exact:true});
    await expect(approve).toBeVisible();
    expect((await get()).status).toBe('REJECTD');
    await approve.click();
    await expect(row).toHaveCount(0);
    expect(await get()).toMatchObject({status:'DELIVRD',hits:2,corrections:1,pendingId:null});
    const url = '/api/receipts/'+candidate.receiptId+'/resolve';
    expect((await request.post(url,{data:{eventId:candidate.pendingId,approve:true}})).status()).toBe(409);
    expect((await request.post(url,{data:{eventId:candidate.pendingId,approve:'false'}})).status()).toBe(400);
    await push('UNDELIV');
    await page.getByRole('button',{name:'刷新回执'}).click();
    await row.getByRole('button',{name:'保留当前状态'}).click();
    await page.getByRole('button',{name:'确认保留',exact:true}).click();
    await expect(row).toHaveCount(0);
    await page.getByRole('group', { name: '回执分类' }).getByRole('button', { name: '已修正' }).click();
    await page.getByRole('button',{name:'查询回执'}).click();
    await row.getByRole('button',{name:'查看轨迹'}).click();
    await expect(row.getByText('已确认覆盖')).toBeVisible();
    await expect(row.getByText('已确认保留')).toBeVisible();
    await expect(row).toContainText('重复 0 次');
    await expect(row).toContainText('冲突 2 次 · 修正 1 次');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1)).toBe(true);
  } finally {
    await request.delete('/api/channels/'+id);
    await request.delete('/api/stub/instances/'+stubId);
  }
});
