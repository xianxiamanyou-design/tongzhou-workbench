import {afterEach,describe,it,expect} from 'vitest';
import {mkdtemp,mkdir,rm,writeFile,readFile,readdir,realpath,lstat,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer, type AddressInfo} from 'node:net';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {AgentGateway} from '../apps/server/src/agent-gateway.js';
import {Continuations} from '../apps/server/src/continuity.js';
import {AgentOAuth} from '../apps/server/src/agent-oauth.js';
import {createApp} from '../apps/server/src/app.js';
import {localServiceProfile,readServiceProfile} from '../apps/server/src/service-profile.js';
import {agentClientSource} from '../apps/server/src/agent-guide.js';
import {filePreservationHelperPins} from '../packages/local-files/src/preserve-file.mjs';
import {syntheticDeepSeekRuntime,syntheticDeepSeekProfile} from './fixtures/deepseek-runtime.js';
const cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const end of cleanup.splice(0).reverse())await end();});
async function removableFixture(path:string){for(const name of await readdir(path)){const child=join(path,name),st=await lstat(child);if(st.isDirectory()&&!st.isSymbolicLink()){await chmod(child,0o700);await removableFixture(child);}}}
async function fixture(friends=false) {
 const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as AddressInfo).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
 const root=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-gateway-http-')));let calls=0;
 const engine=new Engine(root,()=>{calls++;throw Error('禁止模型调用');},true,friends?'friends':'local');
 const auth=new Auth(engine.store),session=auth.bootstrap(auth.prepareBootstrap()!,'接入测试者','gateway-http-test-password');
 const collab=new Collab(engine,auth),project=collab.createProject(session.user.id,{name:'授权项目',visibility:'private'});
 const gateway=new AgentGateway(engine,collab);let now=Date.now();
 const origin=friends?'https://tongzhou.example.invalid':`http://127.0.0.1:${port}`;
 const profile=friends?readServiceProfile({RELAY_SERVICE_MODE:'friends',RELAY_PUBLIC_ORIGIN:origin,RELAY_TRUSTED_PROXY_IPS:'127.0.0.1'}):localServiceProfile(port);
 const app=await createApp(engine,port,undefined,undefined,profile),oauth=new AgentOAuth(engine.store,gateway,origin,()=>now);
 const base={host:new URL(origin).host,...(friends?{'x-forwarded-proto':'https','x-forwarded-for':'192.0.2.20'}:{})};
 const headers={...base,origin,cookie:`relay_session=${session.token}`,'x-relay-csrf':session.csrf};
 cleanup.push(async()=>{await app.close();await engine.shutdown();await removableFixture(root);await rm(root,{recursive:true,force:true});});
 const prepare=()=>gateway.prepare(session.user.id,{name:'测试连接',agentLabel:'测试Agent',projectIds:[project.id],scopes:['project.read','task.claim','progress.write','result.submit']});
 const oauthRequest=()=>{
  const client=oauth.register({client_name:'标准MCP测试客户端',redirect_uris:['http://127.0.0.1:49222/callback']});
  const verifier=randomBytes(32).toString('hex');
  const params={client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',resource:oauth.resource,scope:'project.read task.claim progress.write result.submit',state:'state-fixture'};
  const requestId=new URL(oauth.authorize(params)).searchParams.get('oauth_request')!;
  const approved=oauth.decide(session.user.id,requestId,{projectIds:[project.id],scopes:['project.read']},true);
  const code=new URL(approved.redirectUrl).searchParams.get('code')!;
  const exchange={grant_type:'authorization_code',client_id:client.client_id,resource:oauth.resource,redirect_uri:params.redirect_uri,code_verifier:verifier,code};
  return {client,verifier,params,requestId,approved,exchange};
 };
 return {root,port,engine,auth,session,collab,project,gateway,oauth,app,origin,base,headers,prepare,oauthRequest,advance:(n:number)=>{now+=n;},calls:()=>calls};
}
describe('统一HTTP、OAuth与官方MCP SDK',()=>{
 it('the downloaded request fallback reads exact handoffs and pagination without granting write or cross-project access',async()=>{
  const f=await fixture(),seen:{method:string;url:string}[]=[];
  f.app.addHook('onRequest',async req=>{seen.push({method:req.method,url:req.url});});
  await f.app.listen({host:'127.0.0.1',port:f.port});
  const guide=await f.app.inject({url:'/api/agent/v1/guide',headers:f.base});expect(guide.statusCode).toBe(200);
  expect(guide.json().features.taskContinuity).toBe(1);expect(guide.json().endpoints.continuations).toContain('/document-tasks/:taskId/continuations');
  const skill=await f.app.inject({url:'/agent/skill.md',headers:f.base});expect(skill.statusCode).toBe(200);
  expect(skill.body).toContain('tongzhou_read_continuations');expect(skill.body).toContain('action=request');
  const client=join(f.root,'交班 读取.mjs');await writeFile(client,agentClientSource());
  const enrollment=f.gateway.prepare(f.session.user.id,{name:'只读交班',agentLabel:'合成读取',projectIds:[f.project.id],scopes:['project.read']});
  const common={origin:f.origin,enrollmentId:enrollment.enrollmentId,storageRoot:join(f.root,'私有读取身份')};
  const run=async(input:unknown)=>await new Promise<{code:number|null;out:string;err:string}>(resolve=>{
   const p=spawn(process.execPath,[client],{stdio:['pipe','pipe','pipe']});let out='',err='';
   p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.on('close',code=>resolve({code,out,err}));p.stdin.end(JSON.stringify(input));
  });
  const connected=await run({...common,action:'connect',token:enrollment.token});expect(connected.code,connected.err).toBe(0);
  const task=f.engine.createTask({title:'交班读取',goal:'准确版本',criteria:'只读',kind:'document',developer:'codex',reviewer:'hermes'},f.project.id,f.session.user.id);
  const first=await f.engine.manualVersion(task.id,'第一稿',f.session.user.id),service=new Continuations(f.collab);
  const old=service.capture(task.id,f.session.user.id,{requestId:randomUUID(),versionId:first.id,remaining:'尚未采纳'});
  const second=await f.engine.manualVersion(task.id,'第二稿',f.session.user.id,first.id);
  const latest=service.capture(task.id,f.session.user.id,{requestId:randomUUID(),versionId:second.id,nextStep:'先核对'});
  const endpoint=`/api/agent/v1/document-tasks/${task.id}/continuations`;
  const all=await run({...common,action:'request',endpoint});expect(all.code,all.err).toBe(0);
  expect(JSON.parse(all.out).items.map((v:any)=>v.snapshot.id)).toEqual([old.snapshot.id,latest.snapshot.id]);
  expect(JSON.parse(all.out).items[0].current.latestVersionMatches).toBe(false);
  const page=await run({...common,action:'request',endpoint:endpoint+'?after=1'});expect(page.code,page.err).toBe(0);
  expect(JSON.parse(page.out).items.map((v:any)=>v.snapshot.id)).toEqual([latest.snapshot.id]);
  const before=seen.length;
  for(const input of [{endpoint,body:{}},{endpoint:endpoint+'?after=-1'},{endpoint:endpoint+'?after=9007199254740992'},
   {endpoint:endpoint+'?after=1&scope=all'},{endpoint:endpoint+'?after=01'},{endpoint:endpoint+'?after=%31'},
   {endpoint:endpoint+'/submit'},{endpoint:endpoint+'#other'}]){
   expect((await run({...common,action:'request',...input})).code).toBe(1);
  }
  expect(seen).toHaveLength(before);
  const foreign=f.collab.createProject(f.session.user.id,{name:'未授权项目',visibility:'private'});
  const hidden=f.engine.createTask({title:'隐藏任务',goal:'不泄露',criteria:'拒绝',kind:'document',developer:'codex',reviewer:'hermes'},foreign.id,f.session.user.id);
  expect((await run({...common,action:'request',endpoint:`/api/agent/v1/document-tasks/${hidden.id}/continuations`})).code).toBe(1);
  expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.engine.store.all('run')).toHaveLength(0);expect(f.calls()).toBe(0);
 });
 it('a real dropped registration response leaves one identity; retry queries that accepted identity without another claim',async()=>{
  const f=await fixture();let dropped=false;
  f.app.addHook('onSend',async(req,_reply,payload)=>{if(!dropped&&req.url==='/api/agent/v1/enrollments/claim'){dropped=true;req.raw.socket.destroy();}return payload;});
  await f.app.listen({host:'127.0.0.1',port:f.port});
  const client=join(f.root,'断网接入.mjs');await writeFile(client,agentClientSource());const e=f.prepare(),storageRoot=join(f.root,'原 身份'),args={action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,clientLabel:'响应丢失检查'};
  const run=async()=>await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[client],{stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify(args));});
  const failed=await run();expect(failed.code).toBe(1);expect(dropped).toBe(true);expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);
  const connection=f.gateway.overview(f.session.user.id).connections[0];
  const recovered=await run();expect(recovered.code,recovered.err).toBe(0);expect(JSON.parse(recovered.out).identity.connection.id).toBe(connection.id);expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.calls()).toBe(0);
 });
 it.runIf(process.platform==='darwin').each(['codex','hermes','deepseek-harness'].flatMap(target=>['project','task'].map(access=>({target,access}))))('standalone $target / $access: original identity, official stdio, fixed revision and human adoption (zero models)',async ({target,access})=>{
  const f=await fixture();await f.app.listen({host:'127.0.0.1',port:f.port});
  const config=join(f.root,'中文 空格 Agent 配置');await mkdir(config,{mode:0o700});
  const clientPath=join(f.root,'独立 接入程序.mjs');await writeFile(clientPath,agentClientSource());
  const runtimeManifestPath=target==='deepseek-harness'?syntheticDeepSeekRuntime(join(f.root,'DSH 安装')):undefined;
  const storageRoot=join(f.root,'私有身份'),e=access==='project'?f.prepare():f.gateway.prepare(f.session.user.id,{name:'全部项目按任务',agentLabel:target,projectIds:[],projectScope:'all-accessible',dataAccess:'task',scopes:['project.read','task.claim','progress.write','result.submit']}),input={action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,clientLabel:'自动配置测试',configurationTarget:target,...(target==='deepseek-harness'?{configurationProfile:config,configurationRuntime:runtimeManifestPath}:{})};
  const env={...process.env,HOME:f.root,USERPROFILE:f.root,[target==='codex'?'CODEX_HOME':'HERMES_HOME']:config};
  const run=async(args:unknown)=>await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[clientPath],{env,stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify(args));});
  if(target==='deepseek-harness'){
    const wrongProfile=join(f.root,'误选 普通目录');await mkdir(wrongProfile);
    const rejected=JSON.parse((await run({...input,configurationProfile:wrongProfile})).out);expect(rejected.configuration.diagnosticCode).toBe('TZ_CONFIG_PLUGIN_UNVERIFIED');
    expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);
    expect(await readFile(join(wrongProfile,'cordis.patch.yml'),'utf8').catch(()=>undefined)).toBeUndefined();
    syntheticDeepSeekProfile(config);
  }
  const first=await run(input);expect(first.code,first.err).toBe(0);const connected=JSON.parse(first.out);
  expect(connected.configuration,JSON.stringify(connected.configuration)).toMatchObject({state:'configured',target});expect(connected.configuration.reportPending).toBeUndefined();
  expect(connected.identity.connection.capabilities.backgroundExecution).toBe(false);
  const native=f.engine.store.all('agent_connection');
  const resumed=await run({...input,token:undefined,...(target==='deepseek-harness'?{configurationTarget:undefined,configurationProfile:undefined,configurationRuntime:undefined}:{})});expect(resumed.code).toBe(0);expect(JSON.parse(resumed.out).identity.connection.id).toBe(connected.identity.connection.id);
  if(target==='deepseek-harness'){
    const statusInput={...input,action:'status',token:undefined,configurationTarget:undefined,configurationProfile:undefined,configurationRuntime:undefined};
    const entry=join(f.root,'DSH 安装/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js');
    await writeFile(entry,(await readFile(entry,'utf8'))+'// SYNTHETIC UPDATE\n');
    const changed=JSON.parse((await run(statusInput)).out);expect(changed.configuration.diagnosticCode).toBe('TZ_CONFIG_RUNTIME_CHANGED');expect(changed.identity.connection.id).toBe(connected.identity.connection.id);
    expect(JSON.parse((await run({...statusInput,action:'configure',repair:true})).out).configuration.state).toBe('configured');
    expect(JSON.parse((await run(statusInput)).out).configuration.state).toBe('configured');
  }
  const report=f.gateway.overview(f.session.user.id).connections[0].configuration;
  expect(report).toMatchObject({state:'needs-reload',source:'external-client-report'});
  const c=new Client({name:'independent-client-acceptance',version:'1'}),transport=new StdioClientTransport({command:process.execPath,args:[clientPath,'--mcp',connected.privateIdentityPath],stderr:'pipe'});
  try{
   await c.connect(transport);const read=await c.callTool({name:'tongzhou_read_project',arguments:{projectId:f.project.id}});expect(!!read.isError).toBe(access==='task');
   const task=f.engine.createTask({title:'固定版本修订',goal:'补充说明',criteria:'准确父版本',kind:'document',developer:'codex',reviewer:'hermes'},f.project.id);
   const parent=await f.engine.manualVersion(task.id,'# v1\n原稿',f.session.user.id);
   const continuation=new Continuations(f.collab).capture(task.id,f.session.user.id,{requestId:randomUUID(),versionId:parent.id,remaining:'真实模型尚未验收',nextStep:'保持原父版本'});
   const job=f.gateway.assign(f.session.user.id,{connectionId:connected.identity.connection.id,taskId:task.id,taskInputHash:f.gateway.overview(f.session.user.id).tasks.find(t=>t.id===task.id)!.inputHash,parentVersionId:parent.id,parentHash:parent.hash,instruction:'补充步骤',requestId:randomUUID()});
   const claimArgs={jobId:job.id,requestId:randomUUID()},claim=await c.callTool({name:'tongzhou_claim_task',arguments:claimArgs});
   const lease=JSON.parse((claim.content as any)[0].text);expect(lease.input.parentVersionId).toBe(parent.id);
   if(access==='project') {
    const context=await c.callTool({name:'tongzhou_read_continuations',arguments:{taskId:task.id}});
    expect(context.isError).not.toBe(true);const notes=JSON.parse((context.content as any)[0].text);
    expect(notes.items[0].snapshot.id).toBe(continuation.snapshot.id);
    expect(notes.items[0].snapshot.version.id).toBe(parent.id);
    expect(notes.items[0].current).toMatchObject({canPrepareNextStep:false,unresolvedJobs:[{id:job.id,state:'claimed'}]});
   } else {
    const context=await c.callTool({name:'tongzhou_task_context',arguments:{jobId:job.id,leaseId:lease.leaseId}});
    expect(context.isError).not.toBe(true);expect(JSON.parse((context.content as any)[0].text).input).toEqual(lease.input);
    expect((await c.listTools()).tools.some(t=>t.name==='tongzhou_read_continuations')).toBe(false);
   }
   const duplicate=await c.callTool({name:'tongzhou_claim_task',arguments:claimArgs});expect(JSON.parse((duplicate.content as any)[0].text).leaseId).toBe(lease.leaseId);
   const submitArgs={jobId:job.id,leaseId:lease.leaseId,submissionId:randomUUID(),content:'# v2\n原稿\n补充步骤。',summary:'合成工具流程，零模型',reportedModel:'synthetic-no-model'};
   expect((await c.callTool({name:'tongzhou_submit_result',arguments:submitArgs})).isError).not.toBe(true);
   await c.callTool({name:'tongzhou_submit_result',arguments:submitArgs});
   const proposals=f.gateway.overview(f.session.user.id).proposals;expect(proposals).toHaveLength(1);
   const fixed=await f.gateway.acceptProposal(f.session.user.id,proposals[0].id);expect(fixed.parentId).toBe(parent.id);
   expect(f.engine.detail(task.id).task.adoptedVersionId).toBeUndefined();f.engine.adopt(task.id,fixed.id);
   expect(f.engine.detail(task.id).task.adoptedVersionId).toBe(fixed.id);
   if(access==='task') {
    const readJob=f.gateway.assign(f.session.user.id,{connectionId:connected.identity.connection.id,taskId:task.id,parentVersionId:fixed.id,parentHash:fixed.hash,taskInputHash:f.gateway.overview(f.session.user.id).tasks.find(t=>t.id===task.id)!.inputHash,operation:'read',instruction:'只读新稿',requestId:randomUUID()});
    const readClaim=await c.callTool({name:'tongzhou_claim_task',arguments:{jobId:readJob.id,requestId:randomUUID()}}),readLease=JSON.parse((readClaim.content as any)[0].text);
    const args={jobId:readJob.id,leaseId:readLease.leaseId,requestId:randomUUID(),summary:'外部只读报告，非平台测试'};
    expect((await c.callTool({name:'tongzhou_complete_reading',arguments:args})).isError).not.toBe(true);
    expect((await c.callTool({name:'tongzhou_complete_reading',arguments:args})).isError).not.toBe(true);
    expect(f.gateway.overview(f.session.user.id).jobs.find(j=>j.id===readJob.id)?.state).toBe('completed');
    expect(f.engine.detail(task.id).versions).toHaveLength(2);
   }
  }finally{await c.close();await transport.close();}
  expect(f.engine.store.all('agent_connection')).toEqual(native);expect(f.calls()).toBe(0);
  const rollback=await run({...input,action:'rollback',token:undefined});expect(rollback.code).toBe(0);expect(JSON.parse(rollback.out).configuration.state).toBe('rolled-back');
 });
 it.runIf(process.platform==='darwin').each(['syntax','missing-directory'])('failed first automatic configuration keeps its selected Agent discoverable after reopen: %s',async failure=>{
  const f=await fixture();await f.app.listen({host:'127.0.0.1',port:f.port});
  const clientPath=join(f.root,'合成 接入程序.mjs'),config=join(f.root,'合成 Codex 配置'),storageRoot=join(f.root,'合成 私有身份');
  await writeFile(clientPath,agentClientSource());
  const original='model = "SYNTHETIC-KEEP"\n[broken\n';
  if(failure==='syntax'){await mkdir(config,{mode:0o700});await writeFile(join(config,'config.toml'),original,{mode:0o600});}
  const env={PATH:'/usr/bin:/bin',HOME:f.root,USERPROFILE:f.root,CODEX_HOME:config},e=f.prepare();
  const run=async(input:unknown)=>await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[clientPath],{env,stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify(input));});
  const common={origin:f.origin,enrollmentId:e.enrollmentId,storageRoot};
  const first=await run({...common,action:'connect',token:e.token,configurationTarget:'codex'});expect(first.code,first.err).toBe(0);
  const connected=JSON.parse(first.out),diagnosticCode=failure==='syntax'?'TZ_CONFIG_SYNTAX':'TZ_CONFIG_NOT_INSTALLED';
  expect(connected.configuration).toMatchObject({state:'blocked',target:'codex',diagnosticCode});
  const identityBefore=await readFile(connected.privateIdentityPath,'utf8'),record=JSON.parse(identityBefore);
  const status=await run({...common,action:'status'});expect(status.code,status.err).toBe(0);
  const checked=JSON.parse(status.out);
  expect(checked.configuration).toMatchObject({state:'blocked',target:'codex',diagnosticCode});
  expect(checked.identity.connection.id).toBe(connected.identity.connection.id);
  expect(await readFile(connected.privateIdentityPath,'utf8')).toBe(identityBefore);
  const namespace=join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20)),journalRoot=join(namespace,e.enrollmentId+'-configuration');
  expect(await readdir(journalRoot)).toEqual(['target-codex.json']);
  const target=await readFile(join(journalRoot,'target-codex.json'),'utf8');
  expect(JSON.parse(target)).toEqual({version:1,origin:f.origin,enrollmentId:e.enrollmentId,clientId:record.clientId,target:'codex'});
  expect(target).not.toContain(record.clientSecret);expect(checked.modelCalls).toBe(0);
  const unknown=await run({...common,action:'configure',configurationTarget:'../untrusted-target'});expect(unknown.code,unknown.err).toBe(0);
  expect(JSON.parse(unknown.out).configuration).toMatchObject({state:'blocked',diagnosticCode:'TZ_CONFIG_UNSUPPORTED'});
  const resumed=await run({...common,action:'status'});expect(resumed.code,resumed.err).toBe(0);
  expect(JSON.parse(resumed.out).configuration).toMatchObject({state:'blocked',target:'codex',diagnosticCode});
  expect(await readdir(journalRoot)).toEqual(['target-codex.json']);expect(await readFile(join(journalRoot,'target-codex.json'),'utf8')).toBe(target);
  if(failure==='syntax')expect(await readFile(join(config,'config.toml'),'utf8')).toBe(original);
  else await expect(lstat(config)).rejects.toMatchObject({code:'ENOENT'});
  await expect(lstat(join(f.root,'.tongzhou-file-preservation'))).rejects.toMatchObject({code:'ENOENT'});
  expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.engine.store.all('run')).toHaveLength(0);expect(f.calls()).toBe(0);
 });
 it.runIf(process.platform==='darwin')('a changed identity before target reservation stops the first configuration before any vendor setting is written',async()=>{
  const f=await fixture(),storageRoot=join(f.root,'合成 私有身份'),config=join(f.root,'合成 Codex 配置'),clientPath=join(f.root,'合成身份核对.mjs');
  await mkdir(config,{mode:0o700});const original='model="SYNTHETIC-KEPT"\n';await writeFile(join(config,'config.toml'),original,{mode:0o600});await writeFile(clientPath,agentClientSource());
  const e=f.prepare(),namespace=join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20)),identityPath=join(namespace,e.enrollmentId+'.json');let changed='';
  f.app.addHook('onSend',async(req,reply,payload)=>{if(!changed&&req.url==='/api/agent/v1/identity'&&reply.statusCode===200){const record=JSON.parse(await readFile(identityPath,'utf8'));record.clientLabel='SYNTHETIC-IDENTITY-CHANGED';changed=JSON.stringify(record);await writeFile(identityPath,changed);}return payload;});
  await f.app.listen({host:'127.0.0.1',port:f.port});
  const result=await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[clientPath],{env:{PATH:'/usr/bin:/bin',HOME:f.root,USERPROFILE:f.root,CODEX_HOME:config},stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify({action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,configurationTarget:'codex'}));});
  expect(result.code,result.err).toBe(0);expect(changed).not.toBe('');expect(JSON.parse(result.out).configuration).toMatchObject({state:'blocked',target:'codex'});
  expect(await readFile(identityPath,'utf8')).toBe(changed);expect(await readFile(join(config,'config.toml'),'utf8')).toBe(original);
  expect(await readdir(join(namespace,e.enrollmentId+'-configuration'))).toEqual([]);
  await expect(lstat(join(f.root,'.tongzhou-file-preservation'))).rejects.toMatchObject({code:'ENOENT'});
  expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.engine.store.all('run')).toHaveLength(0);expect(f.calls()).toBe(0);
 });
 it.runIf(process.platform==='darwin')('an identity change during the awaited MCP check restores only the owned configuration and retains the newer identity',async()=>{
  const f=await fixture(),storageRoot=join(f.root,'合成 私有身份'),config=join(f.root,'合成 Codex 配置'),clientPath=join(f.root,'合成等待期身份核对.mjs');
  await mkdir(config,{mode:0o700});const original='model="SYNTHETIC-KEPT"\n';await writeFile(join(config,'config.toml'),original,{mode:0o600});await writeFile(clientPath,agentClientSource());
  const e=f.prepare(),namespace=join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20)),identityPath=join(namespace,e.enrollmentId+'.json');let replies=0,changed='';
  f.app.addHook('onSend',async(req,reply,payload)=>{if(req.url==='/api/agent/v1/identity'&&reply.statusCode===200&&++replies===2){const record=JSON.parse(await readFile(identityPath,'utf8'));record.clientLabel='SYNTHETIC-IDENTITY-CHANGED-DURING-MCP';changed=JSON.stringify(record);await writeFile(identityPath,changed);}return payload;});
  await f.app.listen({host:'127.0.0.1',port:f.port});
  const result=await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[clientPath],{env:{PATH:'/usr/bin:/bin',HOME:f.root,USERPROFILE:f.root,CODEX_HOME:config},stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify({action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,configurationTarget:'codex'}));});
  expect(result.code,result.err).toBe(0);expect(changed).not.toBe('');expect(JSON.parse(result.out).configuration).toMatchObject({state:'blocked',target:'codex'});
  expect(await readFile(identityPath,'utf8')).toBe(changed);const configText=await readFile(join(config,'config.toml'),'utf8');
  expect(configText).toContain('SYNTHETIC-KEPT');expect(configText).not.toContain('tongzhou_');
  expect(JSON.parse(await readFile(join(namespace,e.enrollmentId+'-configuration','config-codex.json'),'utf8')).state).toBe('rolled-back');
  expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.engine.store.all('run')).toHaveLength(0);expect(f.calls()).toBe(0);
 });
 it.runIf(process.platform==='darwin')('standalone configuration records its target separately and never replaces identity metadata saved during the awaited MCP check',async()=>{
  const f=await fixture(),storageRoot=join(f.root,'合成私有身份'),config=join(f.root,'合成 Codex 配置');await mkdir(config,{mode:0o700});
  const clientPath=join(f.root,'单文件接入程序.mjs');await writeFile(clientPath,agentClientSource());
  const e=f.prepare(),namespace=join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20)),identityPath=join(namespace,e.enrollmentId+'.json');let replies=0,changed=false;
  f.app.addHook('onSend',async(req,reply,payload)=>{if(req.url==='/api/agent/v1/identity'&&reply.statusCode===200&&++replies===2){const saved=JSON.parse(await readFile(identityPath,'utf8'));saved.concurrentNote='SYNTHETIC-SAVED-DURING-MCP';await writeFile(identityPath,JSON.stringify(saved));changed=true;}return payload;});
  await f.app.listen({host:'127.0.0.1',port:f.port});
  const env={...process.env,HOME:f.root,USERPROFILE:f.root,CODEX_HOME:config};
  const run=async(input:unknown)=>await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[clientPath],{env,stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify(input));});
  const input={action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,configurationTarget:'codex'};
  const first=await run(input);expect(first.code,first.err).toBe(0);expect(JSON.parse(first.out).configuration.state).toBe('configured');expect(changed).toBe(true);
  const identityText=await readFile(identityPath,'utf8'),record=JSON.parse(identityText);expect(record.concurrentNote).toBe('SYNTHETIC-SAVED-DURING-MCP');expect(record.configurationTarget).toBeUndefined();
  expect(first.out).not.toContain(record.clientSecret);
  const helperName=`native-${filePreservationHelperPins.helperSha256}.bin`,helperRoot=join(f.root,'.tongzhou-file-preservation');
  expect(await readdir(helperRoot)).toEqual([helperName]);const helperPath=join(helperRoot,helperName),helperInfo=await lstat(helperPath);
  expect(helperInfo.nlink).toBe(1);expect(helperInfo.mode&0o777).toBe(0o700);expect(createHash('sha256').update(await readFile(helperPath)).digest('hex')).toBe(filePreservationHelperPins.helperSha256);
  const targetPath=join(namespace,e.enrollmentId+'-configuration','target-codex.json'),targetText=await readFile(targetPath,'utf8');
  expect(JSON.parse(targetText)).toEqual({version:1,origin:f.origin,enrollmentId:e.enrollmentId,clientId:record.clientId,target:'codex'});expect(targetText).not.toContain(record.clientSecret);
  const status=await run({...input,action:'status',token:undefined,configurationTarget:undefined});expect(status.code,status.err).toBe(0);expect(JSON.parse(status.out).configuration).toMatchObject({state:'configured',target:'codex'});expect(await readFile(identityPath,'utf8')).toBe(identityText);
  // Exact legacy target discovery remains supported, without migrating or
  // rewriting the credential record during a read-only status query.
  await rm(targetPath);record.configurationTarget='codex';const legacy=JSON.stringify(record);await writeFile(identityPath,legacy);
  const old=await run({...input,action:'status',token:undefined,configurationTarget:undefined});expect(old.code,old.err).toBe(0);expect(JSON.parse(old.out).configuration.target).toBe('codex');expect(await readFile(identityPath,'utf8')).toBe(legacy);
  expect(f.calls()).toBe(0);
 });
 it.runIf(process.platform==='darwin').each(['rollback','repair'])('standalone explicit %s resolves an interrupted save under the same authenticated identity without models',async decision=>{
  const f=await fixture();await f.app.listen({host:'127.0.0.1',port:f.port});const config=join(f.root,'合成 原配置'),clientPath=join(f.root,'单文件恢复.mjs');await mkdir(config,{mode:0o700});
  const original='# retained synthetic settings\nmodel="SYNTHETIC-A"\n';await writeFile(join(config,'config.toml'),original,{mode:0o600});await writeFile(clientPath,agentClientSource());
  const storageRoot=join(f.root,'合成 私有身份'),e=f.prepare(),input={action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,configurationTarget:'codex'},env={...process.env,HOME:f.root,USERPROFILE:f.root,CODEX_HOME:config};
  const run=async(args:unknown)=>await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const child=spawn(process.execPath,[clientPath],{env,stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('close',code=>resolve({code,out,err}));child.stdin.end(JSON.stringify(args));});
  const first=await run(input);expect(first.code,first.err).toBe(0);const connected=JSON.parse(first.out),identityPath=connected.privateIdentityPath,identityBytes=await readFile(identityPath,'utf8');
  const journalRoot=join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20),e.enrollmentId+'-configuration'),journalPath=join(journalRoot,'config-codex.json'),journal=JSON.parse(await readFile(journalPath,'utf8')),oldBucket=join(config,`.tongzhou-preserve-${journal.operation.id}`);
  await rm(join(oldBucket,'complete.json'));journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(journalPath,JSON.stringify(journal));
  const status=await run({...input,action:'status',token:undefined});expect(status.code,status.err).toBe(0);expect(JSON.parse(status.out).configuration.state).toBe('needs-reconciliation');
  const blocked=await run({...input,action:'configure',token:undefined});expect(JSON.parse(blocked.out).configuration).toMatchObject({state:'blocked',diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  const resolved=await run({...input,action:decision==='rollback'?'rollback':'configure',repair:decision==='repair',token:undefined});expect(resolved.code,resolved.err).toBe(0);
  const result=JSON.parse(resolved.out);expect(result.configuration.state).toBe(decision==='rollback'?'rolled-back':'configured');expect(result.identity.connection.id).toBe(connected.identity.connection.id);expect(result.modelCalls).toBe(0);
  expect(await readFile(identityPath,'utf8')).toBe(identityBytes);expect(await readFile(join(oldBucket,'captured'),'utf8')).toBe(original);expect((await lstat(oldBucket)).mode&0o777).toBe(0o500);
  expect((await readdir(journalRoot)).filter(name=>name.startsWith('config-recovery-'))).toHaveLength(1);expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.calls()).toBe(0);
 });
 it('configuration reports cannot carry commands, paths or native acceptance; revoked credentials and another owner cannot repair',async()=>{
  const f=await fixture(),e=f.prepare(),secret=randomBytes(32).toString('hex');
  const connection=f.gateway.claim({enrollmentId:e.enrollmentId,token:e.token,clientId:randomUUID(),clientSecret:secret,platform:'darwin'}).connection;
  const machine={authorization:`Bearer ${secret}`};
  expect((await f.app.inject({method:'POST',url:'/api/agent/v1/configuration',headers:machine,payload:{target:'codex',state:'needs-reload',command:'untrusted'}})).statusCode).toBeGreaterThanOrEqual(400);
  const repair=await f.app.inject({method:'POST',url:`/api/agent-access/connections/${connection.id}/repair-guide`,headers:f.headers,payload:{target:'codex'}});expect(repair.statusCode).toBe(200);expect(repair.body).not.toContain(secret);expect(repair.body).not.toContain(e.token);
  f.gateway.revoke(f.session.user.id,connection.id);
  expect([401,403]).toContain((await f.app.inject({method:'POST',url:'/api/agent/v1/configuration',headers:machine,payload:{target:'codex',state:'needs-reload'}})).statusCode);
  expect((await f.app.inject({method:'POST',url:`/api/agent-access/connections/${connection.id}/repair-guide`,headers:f.headers,payload:{target:'codex'}})).statusCode).toBe(404);
  expect(f.calls()).toBe(0);
 });
 it('网页仍要求登录/CSRF；机器无需Cookie/Origin但不能访问owner接口或跨来源',async()=>{
  const f=await fixture(true),e=f.prepare(),claim={enrollmentId:e.enrollmentId,token:e.token,clientId:randomUUID(),clientSecret:randomBytes(32).toString('hex'),platform:'darwin'};
  expect((await f.app.inject({method:'POST',url:'/api/agent/v1/enrollments/claim',headers:f.base,payload:claim})).statusCode).toBe(200);
  const machine={...f.base,authorization:`Bearer ${claim.clientSecret}`};
  expect((await f.app.inject({url:'/api/agent/v1/identity',headers:machine})).statusCode).toBe(200);
  expect((await f.app.inject({url:'/api/agent-access/overview',headers:machine})).statusCode).toBe(401);
  expect((await f.app.inject({url:'/api/agent/v1/identity',headers:{...machine,origin:'https://evil.invalid'}})).statusCode).toBe(403);
  expect((await f.app.inject({method:'POST',url:'/api/agent-access/enrollments',headers:{...f.headers,'x-relay-csrf':''},payload:{}})).statusCode).toBe(403);
  expect((await f.app.inject({method:'POST',url:'/api/projects',headers:machine,payload:{name:'越权'}})).statusCode).toBe(403);
  expect((await f.app.inject({url:'/api/agent/v1/identity',headers:f.headers})).statusCode).toBe(401);
  expect(f.calls()).toBe(0);
 });
 it('同名的不同Agent使用独立本机身份槽；同Agent重新申请沿用准确槽',async()=>{
  const f=await fixture();
  const enroll=async(agentLabel:string)=>{
   const r=await f.app.inject({method:'POST',url:'/api/agent-access/enrollments',headers:f.headers,payload:{name:'我的 Agent',agentLabel,projectIds:[f.project.id],scopes:['project.read']}});
   expect(r.statusCode).toBe(200);
   const match=/"clientLabel":"([a-f0-9]{64})"/.exec(r.json().prompt);expect(match).toBeTruthy();return match![1];
  };
  const codex=await enroll('Codex');expect(await enroll('Hermes')).not.toBe(codex);expect(await enroll('Codex')).toBe(codex);
  const other=f.auth.registerInvited('another-owner','another-owner-password'),session=f.auth.login('another-owner','another-owner-password');
  const project=f.collab.createProject(other.id,{name:'另一账号项目',visibility:'private'});
  const response=await f.app.inject({method:'POST',url:'/api/agent-access/enrollments',headers:{...f.base,origin:f.origin,cookie:`relay_session=${session.token}`,'x-relay-csrf':session.csrf},payload:{name:'我的 Agent',agentLabel:'Codex',projectIds:[project.id],scopes:['project.read']}});
  expect(response.statusCode).toBe(200);expect(/"clientLabel":"([a-f0-9]{64})"/.exec(response.json().prompt)![1]).not.toBe(codex);
 });
 it('OAuth准确绑定客户端、回调、PKCE、resource，code仅用一次；网页缩小权限',async()=>{
  const f=await fixture(),r=f.oauthRequest();
  expect(new URL(r.approved.redirectUrl).searchParams.get('state')).toBe('state-fixture');
  for(const patch of [{code_verifier:'a'.repeat(64)},{redirect_uri:'https://evil.invalid'},{resource:'https://evil.invalid/api/mcp'}])expect(()=>f.oauth.token({...r.exchange,...patch})).toThrow();
  const token=f.oauth.token(r.exchange),p=f.oauth.authenticate(token.access_token);
  expect(f.gateway.identity(p).connection.scopes).toEqual(['project.read']);
  expect(()=>f.oauth.token(r.exchange)).toThrow();
  expect(()=>f.oauth.decide(f.session.user.id,r.requestId,{projectIds:[f.project.id],scopes:['project.read']},true)).toThrow();
  expect(JSON.stringify(f.engine.store.all('agent_oauth_access'))).not.toContain(token.access_token);
  expect(()=>f.oauth.authorize({...r.params,redirect_uri:'https://evil.invalid'})).toThrow();
  for(const uri of ['http://external.invalid/callback','file:///tmp/client','https://a.invalid/#fragment','https://user@a.invalid/callback'])expect(()=>f.oauth.register({redirect_uris:[uri]})).toThrow();
 });
 it('同一OAuth客户端重新授权相同项目权限沿用连接，撤销后不复活旧身份',async()=>{
  const f=await fixture(),r=f.oauthRequest(),t=f.oauth.token(r.exchange),first=f.oauth.authenticate(t.access_token);
  const again=()=>{
   const id=new URL(f.oauth.authorize(r.params)).searchParams.get('oauth_request')!;
   const approved=f.oauth.decide(f.session.user.id,id,{projectIds:[f.project.id],scopes:['project.read']},true);
   return f.oauth.authenticate(f.oauth.token({...r.exchange,code:new URL(approved.redirectUrl).searchParams.get('code')!}).access_token);
  };
  expect(again().connectionId).toBe(first.connectionId);expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);
  f.gateway.revoke(f.session.user.id,first.connectionId);expect(again().connectionId).not.toBe(first.connectionId);
  expect(f.engine.store.get<any>('agent_gateway_connection',first.connectionId).state).toBe('revoked');
 });
 it('项目成员退出重加后重新授权建立当前许可，不沿用旧成员身份',async()=>{
  const f=await fixture(),r=f.oauthRequest();
  const member=f.auth.registerInvited('membership-client','membership-client-password');
  f.engine.store.put('project',{...f.project,visibility:'shared'});
  const membership={id:randomUUID(),projectId:f.project.id,userId:member.id,joinedAt:new Date().toISOString()};f.engine.store.put('membership',membership);
  const authorize=()=>{
   const id=new URL(f.oauth.authorize(r.params)).searchParams.get('oauth_request')!;
   const approved=f.oauth.decide(member.id,id,{projectIds:[f.project.id],scopes:['project.read']},true);
   return f.oauth.authenticate(f.oauth.token({...r.exchange,code:new URL(approved.redirectUrl).searchParams.get('code')!}).access_token);
  };
  const first=authorize();expect(f.gateway.projects(first)).toHaveLength(1);
  f.engine.store.delete('membership',membership.id);expect(()=>authorize()).toThrow();
  f.engine.store.put('membership',{...membership,id:randomUUID()});
  const second=authorize();expect(second.connectionId).not.toBe(first.connectionId);expect(f.gateway.projects(first)).toEqual([]);expect(f.gateway.projects(second)).toHaveLength(1);
 });
 it('OAuth过期、刷新旋转重放和撤销均关闭访问；密码变更不沿用授权',async()=>{
  const f=await fixture(),r=f.oauthRequest(),t=f.oauth.token(r.exchange);
  const refresh={grant_type:'refresh_token',client_id:r.client.client_id,resource:f.oauth.resource,refresh_token:t.refresh_token};
  const t2=f.oauth.token(refresh);expect(f.oauth.authenticate(t2.access_token).ownerId).toBe(f.session.user.id);
  expect(()=>f.oauth.token(refresh)).toThrow();expect(()=>f.oauth.authenticate(t2.access_token)).toThrow();
  const b=f.oauthRequest(),tb=f.oauth.token(b.exchange);f.oauth.revoke({client_id:b.client.client_id,token:tb.refresh_token});expect(()=>f.oauth.authenticate(tb.access_token)).toThrow();
  const c=f.oauthRequest();f.advance(5*60_000);expect(()=>f.oauth.token(c.exchange)).toThrow();
  const d=f.oauthRequest(),td=f.oauth.token(d.exchange),user=f.engine.store.get<any>('user',f.session.user.id);f.engine.store.put('user',{...user,passwordHash:'new-hash'});expect(()=>f.oauth.authenticate(td.access_token)).toThrow();
 });
 it('真实HTTP标准授权流程、官方MCP SDK发现和调用，连接撤销即时拒绝',async()=>{
  const f=await fixture();await f.app.listen({host:'127.0.0.1',port:f.port});
  expect((await f.app.inject({method:'POST',url:'/api/mcp',headers:f.base,payload:{}})).headers['www-authenticate']).toContain('oauth-protected-resource');
  const registered=await f.app.inject({method:'POST',url:'/oauth/register',headers:f.base,payload:{client_name:'SDK fixture',redirect_uris:['http://127.0.0.1:49988/cb']}}),client=registered.json();
  const verifier=randomBytes(32).toString('hex'),params=new URLSearchParams({client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',resource:f.oauth.resource,scope:'project.read',state:'strict-state'});
  const started=await f.app.inject({url:`/oauth/authorize?${params}`,headers:f.base});expect(started.statusCode).toBe(302);
  const requestId=new URL(String(started.headers.location)).searchParams.get('oauth_request');
  const approved=await f.app.inject({method:'POST',url:`/api/agent-access/oauth/${requestId}/approve`,headers:f.headers,payload:{projectIds:[f.project.id],scopes:['project.read']}});expect(approved.statusCode).toBe(200);
  const code=new URL(approved.json().redirectUrl).searchParams.get('code')!;
  const tokenResponse=await f.app.inject({method:'POST',url:'/oauth/token',headers:{...f.base,'content-type':'application/x-www-form-urlencoded'},payload:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,resource:f.oauth.resource,redirect_uri:client.redirect_uris[0],code_verifier:verifier,code}).toString()});expect(tokenResponse.statusCode).toBe(200);
  const token=tokenResponse.json().access_token,mcp=new Client({name:'official-sdk-fixture',version:'1'});
  cleanup.push(()=>mcp.close());await mcp.connect(new StreamableHTTPClientTransport(new URL(f.oauth.resource),{requestInit:{headers:{authorization:`Bearer ${token}`}}}));
  expect((await mcp.listTools()).tools).toHaveLength(12);
  const response=await mcp.callTool({name:'tongzhou_projects',arguments:{}});expect(JSON.stringify(response)).toContain('授权项目');
  const task=f.engine.createTask({title:'获准交班',goal:'保留事实',criteria:'不冒充验收',kind:'document',developer:'codex',reviewer:'hermes'},f.project.id);
  const note=new Continuations(f.collab).capture(task.id,f.session.user.id,{requestId:randomUUID(),remaining:'只读客户端不能执行'});
  const context=await mcp.callTool({name:'tongzhou_read_continuations',arguments:{taskId:task.id}});
  expect(context.isError).not.toBe(true);expect(JSON.stringify(context)).toContain(note.snapshot.id);
  const foreign=f.collab.createProject(f.session.user.id,{name:'未授权项目',visibility:'private'});
  const foreignTask=f.engine.createTask({title:'不能泄露的任务',goal:'保密',criteria:'不返回',kind:'document',developer:'codex',reviewer:'hermes'},foreign.id);
  const denied=await mcp.callTool({name:'tongzhou_read_continuations',arguments:{taskId:foreignTask.id}});
  expect(denied.isError).toBe(true);expect(JSON.stringify(denied)).not.toContain('不能泄露');
  const connection=f.engine.store.all<any>('agent_gateway_connection')[0];f.gateway.revoke(f.session.user.id,connection.id);
  await expect(mcp.callTool({name:'tongzhou_projects',arguments:{}})).rejects.toThrow();expect(f.calls()).toBe(0);
 });
 it.each([false,true])('MCP 可选订阅及时拒绝，仍先检查当前授权；friends=%s',async(friends)=>{
  const f=await fixture(friends),r=f.oauthRequest(),token=f.oauth.token(r.exchange).access_token;
  const headers={...f.base,authorization:`Bearer ${token}`,accept:'text/event-stream'};
  for(const method of ['GET','DELETE'] as const){
   const anonymous=await f.app.inject({method,url:'/api/mcp',headers:{...f.base,accept:'text/event-stream'}});
   expect(anonymous.statusCode).toBe(401);expect(anonymous.headers['www-authenticate']).toContain('oauth-protected-resource');
   const response=await f.app.inject({method,url:'/api/mcp',headers});
   expect(response.statusCode).toBe(405);expect(response.headers.allow).toBe('POST');
   expect((await f.app.inject({method,url:'/api/mcp',headers:{...headers,origin:'https://evil.invalid'}})).statusCode).toBe(403);
  }
  const connection=f.engine.store.all<any>('agent_gateway_connection')[0];f.gateway.revoke(f.session.user.id,connection.id);
  expect((await f.app.inject({url:'/api/mcp',headers})).statusCode).toBe(401);expect(f.calls()).toBe(0);
 });
 it('独立Node接入程序：中文空格目录、关闭重开恢复、不输出长期凭据',async()=>{
  const f=await fixture();await f.app.listen({host:'127.0.0.1',port:f.port});
  const client=join(f.root,'接入程序.mjs');await writeFile(client,agentClientSource());
  const e=f.prepare(),storageRoot=join(f.root,'我的 Agent 身份'),args={action:'connect',origin:f.origin,enrollmentId:e.enrollmentId,token:e.token,storageRoot,clientLabel:'我的同舟Agent'};
  async function run(input:unknown){return await new Promise<{code:number|null;out:string;err:string}>(resolve=>{const p=spawn(process.execPath,[client],{stdio:['pipe','pipe','pipe']});let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.on('close',code=>resolve({code,out,err}));p.stdin.end(typeof input==='string'?input:JSON.stringify(input));});}
  const first=await run(args);expect(first.code,first.err).toBe(0);const result=JSON.parse(first.out),saved=JSON.parse(await readFile(result.privateIdentityPath,'utf8'));
  expect(first.out+first.err).not.toContain(saved.clientSecret);expect(first.out+first.err).not.toContain(e.token);
  const second=await run({...args,token:undefined});expect(second.code,second.err).toBe(0);expect(JSON.parse(second.out).identity.connection.id).toBe(result.identity.connection.id);
  expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.calls()).toBe(0);
  const newTicket=f.prepare(),resumed=await run({...args,enrollmentId:newTicket.enrollmentId,token:newTicket.token});expect(resumed.code,resumed.err).toBe(0);expect(JSON.parse(resumed.out).identity.connection.id).toBe(result.identity.connection.id);expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);
  const invalid=await run('{"token":"'+e.token+'" bad');expect(invalid.code).toBe(1);expect(invalid.err).not.toContain(e.token);
  const count=JSON.stringify(await readdir(join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20))));
  const status=await run({...args,action:'status',enrollmentId:randomUUID()});expect(status.code).toBe(1);
  expect(JSON.stringify(await readdir(join(storageRoot,createHash('sha256').update(f.origin).digest('hex').slice(0,20))))).toBe(count);
 });
});
