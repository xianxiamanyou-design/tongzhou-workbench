import {test,expect} from '@playwright/test';
import {DeviceClient} from '../../apps/worker/src/device-client.js';
import {randomUUID} from 'node:crypto';

test('设备页面完成凭证生成、核对、在线和撤销，不调用AI',async({page})=>{
 await page.goto('/');
 const setup=await page.getByRole('heading',{name:'建立你的账号'}).isVisible();
 if(setup)await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
 await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
 await page.getByRole('button',{name:setup?'创建账号':'登录',exact:true}).click();
 await expect(page.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
 const before=(await (await page.request.get('/api/home')).json()).usage.runs;
 await page.getByRole('navigation',{name:'工作区导航'}).getByRole('button',{name:'我的 AI',exact:true}).click();
 await page.getByRole('navigation',{name:'我的 AI 连接'}).getByRole('button',{name:/我的设备/}).click();
 const panel=page.getByRole('region',{name:'我的设备'});
 await panel.getByRole('button',{name:'配对新设备',exact:true}).click();
 const token=await panel.getByLabel('一次性设备配对凭证').inputValue();
 const client=new DeviceClient('http://127.0.0.1:4318');
 const claimed=await client.claim(token,{name:'页面测试设备',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1});
 await expect(client.heartbeat()).rejects.toThrow('401');
 await panel.getByRole('button',{name:'刷新设备状态'}).click();
 await panel.getByLabel('输入设备端显示的8位设备码').fill(claimed.confirmationCode);
 await panel.getByRole('button',{name:'确认是我的设备'}).click();
 await expect(panel.getByRole('status')).toHaveText(/已确认设备身份/);
 await client.heartbeat();await panel.getByRole('button',{name:'刷新设备状态'}).click();
 await expect(panel.locator('.device-row span').filter({hasText:'在线'})).toBeVisible();
 // Synthetic evidence must not be disguised as host-native/real proof.
 const c=await client.registerConnection({localConnectionId:randomUUID(),agent:'qoder-cn',name:'页面设备Qoder'});
 const check=await client.beginInspection(c.connectionId,1);
 await client.reportInspection({connectionId:c.connectionId,inspectionId:check.inspectionId,configVersion:1,version:'synthetic-ui',adapterVersion:'synthetic-ui',policyFingerprint:'a'.repeat(64),runtimeFingerprint:'b'.repeat(64),checks:{installed:true,authenticated:true,protocol:true,controlledTools:true,stop:false,reconcile:false},models:[{id:'ui-model',name:'页面文稿模型',supportedReasoningEfforts:['high']}]});
 await client.grantConnection({connectionId:c.connectionId,configVersion:1,approvalId:randomUUID(),policyFingerprint:'a'.repeat(64),model:'ui-model',effort:'high',expiresAt:new Date(Date.now()+3600000).toISOString()});
 await page.reload();await page.getByRole('navigation',{name:'工作区导航'}).getByRole('button',{name:'我的 AI',exact:true}).click();
 const row=page.locator('.connection-row').filter({hasText:'页面设备Qoder'});
 await expect(row).toBeVisible();await row.getByRole('button').first().click();
 await expect(row).toContainText('已获设备本地文稿试用许可');
 await expect(page.locator('.tool-card').filter({hasText:'所属设备报告与本地许可'})).toContainText('已获设备本地文稿试用许可');
 await expect(page.getByText('所属设备报告与本地许可',{exact:false})).toBeVisible();
 await page.locator('summary').filter({hasText:'所属设备许可与操作'}).click();
 await expect(page.getByText('许可模型：ui-model',{exact:false})).toContainText('high');
 await expect(page.getByRole('button',{name:'检查并刷新模型目录',exact:true})).toHaveCount(0);
 // Browser time alone expires the permission badge, without changing server state
 // or starting a task. Detail must agree with the compact status row.
 await page.clock.setFixedTime(new Date(Date.now()+7200000));
 await page.reload();await page.getByRole('navigation',{name:'工作区导航'}).getByRole('button',{name:'我的 AI',exact:true}).click();
 await row.getByRole('button').first().click();
 await expect(page.getByText('已获设备本地文稿试用许可',{exact:false})).toHaveCount(0);
 await expect(page.locator('.tool-card').filter({hasText:'所属设备报告与本地许可'})).toContainText('设备本地许可已失效');
 await page.getByRole('navigation',{name:'我的 AI 连接'}).getByRole('button',{name:/我的设备/}).click();
 const deviceRow=panel.locator('.device-row').filter({hasText:'页面测试设备'});
 page.once('dialog',dialog=>dialog.accept());await deviceRow.getByRole('button',{name:'撤销设备',exact:true}).click();
 await expect(deviceRow).toContainText('已撤销');await expect(client.heartbeat()).rejects.toThrow('401');
 expect((await (await page.request.get('/api/home')).json()).usage.runs).toBe(before);
});
