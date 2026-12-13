import {test,expect} from '@playwright/test';

test('已开放的本机连接不再显示权限核验中或接入准备（页面模拟，无模型调用）', async ({page})=>{
  await page.route('**/api/connections',async route=>{
    const response=await route.fetch();
    const existing=await response.json();
    await route.fulfill({json:[...existing,...['qoder-cn','zcode'].map(agent=>({
      id:`fixture-ready-${agent}`,agent,name:`已验收的 ${agent}`,ownerId:'local-owner',
      deviceId:'local-mac',state:'enabled',health:'ready',releaseState:'ready',realTaskVerified:true,
      defaultModel:'fixture-model',models:[{id:'fixture-model',name:'模拟模型'}],projectIds:[],
    }))]});
  });
  await page.goto('/');
  const setup=await page.getByRole('heading',{name:'建立你的账号'}).isVisible();
  if(setup)await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button',{name:setup?'创建账号':'登录',exact:true}).click();
  await expect(page.getByRole('button',{name:'我的 AI',exact:true})).toBeVisible();
  const before=(await(await page.request.get('/api/home')).json()).usage.runs;
  await page.getByRole('button',{name:'我的 AI',exact:true}).click();
  const list=page.getByRole('navigation',{name:'我的 AI 连接'});
  await expect(list.getByRole('button',{name:'Qoder CN 可日常使用 日常使用已开放',exact:true})).toBeVisible();
  await expect(list.getByRole('button',{name:'ZCode 可日常使用',exact:true})).toBeVisible();
  await expect(list.getByRole('button',{name:/权限核验中|独立 Host · 接入准备/})).toHaveCount(0);
  expect((await(await page.request.get('/api/home')).json()).usage.runs).toBe(before);
});

test('Qoder 自助重试、关闭确认、刷新恢复和结果历史（页面模拟，不调用模型）', async ({page}, testInfo)=>{
  const old={id:'attempt-old',step:'answer',taskId:'sample-task',createdAt:'2026-09-26T00:00:00Z',passed:false,
    reason:'AI 已回答，指定文本检查未通过',executionState:'succeeded',runId:'sample-run',output:'Qoder 问答完成。',requestedModel:'qfmodel',effectiveModel:'qfmodel',diagnostic:{runId:'sample-run',category:'acceptance_pending_or_failed'}};
  let current={...old}; let confirms=0, retries=0, reads=0;
  const request={id:'sample-request',agent:'qoder-cn',state:'pending',input:'Qoder 问答验收完成',modelAtRequest:'qfmodel',expiresAt:'2030-01-01',quotaGroup:'test-only'};
  await page.route('**/api/qoder-acceptance',async route=>{
    reads++;
    await route.fulfill({json:{safetyReady:true,simulated:true,releaseState:'verification_only',blocker:null,exportChecked:false,canRelease:false,
      steps:['answer','document','code','review'].map((step,i)=>({step,title:['Qoder 问答验收','Qoder 文稿验收','Qoder Todo 验收','Codex 审阅'][i],goal:'固定样本',criteria:'测试',modelName:'Qwen3.8-Flash',passed:i===0&&current.passed,state:i===0?current.reason:'未开始',executionState:i===0?current.executionState:'not_started',attemptId:i===0?current.id:undefined,canRetry:i===0&&current.id===old.id,requestId:i===0?'sample-request':undefined,result:i===0?current:undefined,runId:i===0?current.runId:undefined})),
      history:[{id:'suite',current:true,createdAt:old.createdAt,attempts:current.id===old.id?[old]:[old,current]}]}});
  });
  await page.route('**/api/qoder-acceptance/retry',async route=>{
    retries++;current={...old,id:'attempt-new',executionState:'pending',reason:'等待逐次确认',output:''};
    await route.fulfill({json:request});
  });
  await page.route('**/api/qoder-acceptance/prepare',route=>route.fulfill({json:request}));
  await page.route('**/api/requests/sample-request/confirm',async route=>{
    confirms++;current={...current,executionState:'running',reason:'running'};await route.fulfill({json:{id:'sample-run-new'}});
  });
  await page.goto('/');
  if(await page.getByRole('heading',{name:'建立你的账号'}).isVisible()){
    await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
    await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button',{name:'创建账号',exact:true}).click();
  } else {
    await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button',{name:'登录',exact:true}).click();
  }
  async function open(){
    await page.getByRole('button',{name:'我的 AI',exact:true}).click();
    await page.locator('.connection-list').getByRole('button',{name:/Qoder CN/}).click();
  }
  await open();
  const panel=page.getByRole('region',{name:'Qoder 完整验收'});
  await expect(panel).toContainText('AI 已回答，指定文本检查未通过');
  await panel.getByRole('button',{name:'重新预览这一步'}).click();
  await expect(page.getByRole('dialog')).toContainText('模拟测试模式');
  await page.getByRole('button',{name:'暂不执行'}).click();
  expect(confirms).toBe(0);expect(retries).toBe(1);
  await panel.getByRole('button',{name:'预览第 1 步'}).click();
  await page.getByRole('button',{name:'确认并执行这一步'}).click();
  await expect(panel).toContainText('执行中');expect(confirms).toBe(1);
  await page.reload();await open();
  await expect(panel.getByRole('button',{name:'请求停止'})).toBeVisible();
  const before=reads;
  current={...current,executionState:'succeeded',reason:'模拟通过（不计真实验收）',passed:true,output:'Qoder 问答验收完成'};
  await expect.poll(()=>reads).toBeGreaterThan(before);
  await expect(panel.getByRole('button',{name:'预览第 1 步'})).toBeDisabled();
  await panel.getByRole('button',{name:'查看本次结果'}).click();
  await expect(panel.getByRole('region',{name:'验收尝试结果'})).toContainText('未知（未报告）');
  await panel.getByText('历史尝试',{exact:true}).click();
  await expect(panel).toContainText('指定文本检查未通过');
  expect(confirms).toBe(1);expect(retries).toBe(1);
  await page.setViewportSize({width:720,height:900});
  await expect(panel.getByRole('button',{name:'关闭结果'})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('qoder-selfservice-narrow.png'),fullPage:true});
});
