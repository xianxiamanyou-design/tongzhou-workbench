import {it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import fastify from 'fastify';
import {Store} from '../apps/server/src/store.js';
import {Devices} from '../apps/server/src/devices.js';
import {DeviceConnections} from '../apps/server/src/device-connections.js';
import {registerDeviceRoutes} from '../apps/server/src/device-routes.js';
import {DeviceClient} from '../apps/worker/src/device-client.js';
import {windowsCodexPolicyFingerprint,windowsCodexRuntimeFingerprint} from '../apps/worker/src/windows-codex.js';
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'relay-device-registration-')),store=new Store(root),devices=new Devices(store),connections=new DeviceConnections(store,devices);
 const pair=(ownerId:string,platform:'darwin'|'win32'='darwin')=>{
  store.put('user',{id:ownerId});const ticket=devices.begin(ownerId),token=randomBytes(32).toString('hex');
  const device=devices.claim({pairingToken:ticket.pairingToken,deviceToken:token,name:'测试电脑',platform,arch:platform==='win32'?'x64':'arm64',clientVersion:'0.1.0',protocolVersion:1});
  devices.approve(ownerId,device.deviceId,device.confirmationCode);return {...device,token};
 };
 return {store,devices,connections,pair,close:()=>{store.close();rmSync(root,{recursive:true,force:true});}};
}
const data=()=>({localConnectionId:randomUUID(),agent:'codex',name:'我的 Codex'});
const report=(connectionId:string,inspectionId:string)=>({connectionId,inspectionId,configVersion:1,version:'test-v1',adapterVersion:'synthetic',policyFingerprint:'a'.repeat(64),checks:{installed:true,authenticated:true,protocol:true,controlledTools:true,stop:false,reconcile:false},models:[{id:'fixture-model',name:'模拟模型'}]});
it('inspection evidence requires a fresh challenge and never enables a connection or grants projects',()=>{
 const f=fixture(),d=f.pair('owner');try{
  const c=f.connections.register(d.deviceId,d.token,data());
  const challenge=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
  const body=report(c.connectionId,challenge.inspectionId);
  expect(f.connections.report(d.deviceId,d.token,body)).toEqual({received:true});
  expect(f.connections.report(d.deviceId,d.token,body)).toEqual({received:true});
  expect(()=>f.connections.report(d.deviceId,d.token,{...body,version:'different'})).toThrow('不同报告');
  expect(f.store.get<any>('agent_connection',c.connectionId)).toMatchObject({state:'disabled',health:'unchecked',projectIds:[],realTaskVerified:false,models:body.models,deviceInspection:{source:'authenticated-device'}});
  const latest=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
  expect(()=>f.connections.report(d.deviceId,d.token,body)).toThrow('失效');
  f.store.put('agent_connection',{...f.store.get<any>('agent_connection',c.connectionId),configVersion:2});
  expect(()=>f.connections.report(d.deviceId,d.token,{...body,inspectionId:latest.inspectionId})).toThrow('失效');
 }finally{f.close();}
});
it('inspection rejects another device, enabled connection, extra grants and restarted challenges',()=>{
 const f=fixture(),d=f.pair('owner'),other=f.pair('other');try{
  const c=f.connections.register(d.deviceId,d.token,data()),input={connectionId:c.connectionId,configVersion:1};
  expect(()=>f.connections.beginInspection(other.deviceId,other.token,input)).toThrow();
  const challenge=f.connections.beginInspection(d.deviceId,d.token,input),body=report(c.connectionId,challenge.inspectionId);
  expect(()=>f.connections.report(d.deviceId,d.token,{...body,projectIds:['private']})).toThrow();
  expect(()=>new DeviceConnections(f.store,f.devices).report(d.deviceId,d.token,body)).toThrow('失效');
  f.store.put('agent_connection',{...f.store.get<any>('agent_connection',c.connectionId),state:'enabled'});
  expect(()=>f.connections.report(d.deviceId,d.token,body)).toThrow('停用');
 }finally{f.close();}
});
it('authenticated registration derives owner and device, starts disabled and does not restore old grants',()=>{
 const f=fixture(),d=f.pair('owner'),body=data();try{
  const first=f.connections.register(d.deviceId,d.token,body);
  const c=f.store.get<any>('agent_connection',first.connectionId);
  expect(c).toMatchObject({ownerId:'owner',deviceId:d.deviceId,state:'disabled',health:'unchecked',projectIds:[],models:[],realTaskVerified:false});
  expect(first.executionAuthorized).toBe(false);
  f.store.put('agent_connection',{...c,name:'网页修改后的名字',state:'archived'});
  expect(f.connections.register(d.deviceId,d.token,{...body,name:'旧名'})).toEqual(first);
  expect(f.store.get<any>('agent_connection',first.connectionId)).toMatchObject({state:'archived',name:'网页修改后的名字'});
  expect(f.store.all('run')).toEqual([]);
 }finally{f.close();}
});
it('identity, product and authority forgery are rejected; the same local ID on different devices stays independent',()=>{
 const f=fixture(),a=f.pair('alice'),b=f.pair('bob'),body=data();try{
  const first=f.connections.register(a.deviceId,a.token,body);
  expect(()=>f.connections.register(a.deviceId,b.token,body)).toThrow();
  for(const extra of [{ownerId:'alice'},{projectIds:['private']},{command:'arbitrary'},{apiKey:'secret'},{health:'ready'}])expect(()=>f.connections.register(b.deviceId,b.token,{...body,...extra})).toThrow();
  expect(()=>f.connections.register(a.deviceId,a.token,{...body,agent:'hermes'})).toThrow('身份');
  const second=f.connections.register(b.deviceId,b.token,body);expect(second.connectionId).not.toBe(first.connectionId);
  expect(f.store.get<any>('agent_connection',second.connectionId).ownerId).toBe('bob');
  f.devices.revoke('bob',b.deviceId);expect(()=>f.connections.register(b.deviceId,b.token,data())).toThrow();
 }finally{f.close();}
});
it('real loopback HTTP registration works through the authenticated client and rejects browser identities',async()=>{
 const f=fixture(),d=f.pair('owner'),app=fastify({logger:false}),hosts=new Set<string>();
 try{
  await registerDeviceRoutes(app,f.devices,{hosts,origins:new Set(),session:()=>undefined},undefined,f.connections);
  const origin=await app.listen({host:'127.0.0.1',port:0});hosts.add(new URL(origin).host);
  const client=new DeviceClient(origin,{version:1,origin,deviceId:d.deviceId,deviceToken:d.token}),body=data();
  const first=await client.registerConnection(body);expect(await client.registerConnection(body)).toEqual(first);
  const challenge=await client.beginInspection(first.connectionId,first.configVersion);
  expect(await client.reportInspection(report(first.connectionId,challenge.inspectionId))).toEqual({received:true});
  expect(f.store.all('agent_connection')).toHaveLength(1);
  const response=await fetch(`${origin}/executor/v1/devices/${d.deviceId}/connections`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${d.token}`,origin},body:JSON.stringify(data())});
  expect(response.status).toBe(403);expect(f.store.all('agent_connection')).toHaveLength(1);
 }finally{await app.close();f.close();}
});
it('local execution grants require current inspection, owner, model and bounded expiry',()=>{
 const f=fixture(),d=f.pair('owner'),other=f.pair('other');try{
  const c=f.connections.register(d.deviceId,d.token,data()),challenge=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
  f.connections.report(d.deviceId,d.token,report(c.connectionId,challenge.inspectionId));
  const grant={connectionId:c.connectionId,configVersion:1,approvalId:randomUUID(),policyFingerprint:'a'.repeat(64),model:'fixture-model',expiresAt:new Date(Date.now()+60000).toISOString()};
  for(const patch of [{configVersion:2},{policyFingerprint:'b'.repeat(64)},{model:'unknown'},{effort:'ultra'},{expiresAt:new Date(Date.now()+25*3600000).toISOString()},{projectIds:['private']}])expect(()=>f.connections.grant(d.deviceId,d.token,{...grant,...patch})).toThrow();
  expect(()=>f.connections.grant(other.deviceId,other.token,grant)).toThrow();
  expect(f.connections.grant(d.deviceId,d.token,grant)).toEqual({received:true});expect(f.connections.grant(d.deviceId,d.token,grant)).toEqual({received:true});
  expect(f.store.get<any>('agent_connection',c.connectionId)).toMatchObject({state:'enabled',health:'ready',realTaskVerified:false,releaseState:'verification_only',deviceGrant:grant,projectIds:[]});
  expect(()=>f.connections.grant(d.deviceId,d.token,{...grant,approvalId:randomUUID()})).toThrow('停用');
 }finally{f.close();}
});
it('Qoder/ZCode cannot grant document execution without a device-local runtime fingerprint',()=>{
 const f=fixture(),d=f.pair('owner');try{
  for(const agent of ['qoder-cn','zcode']){
   const c=f.connections.register(d.deviceId,d.token,{...data(),agent}),challenge=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
   f.connections.report(d.deviceId,d.token,report(c.connectionId,challenge.inspectionId));
   expect(()=>f.connections.grant(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1,approvalId:randomUUID(),policyFingerprint:'a'.repeat(64),model:'fixture-model',expiresAt:new Date(Date.now()+60000).toISOString()})).toThrow('运行保护');
  }
 }finally{f.close();}
});
it('Windows can pair and register, but a reported Mac-like tool check cannot open unverified native execution',()=>{
 const f=fixture(),d=f.pair('windows-owner','win32');try{
  const c=f.connections.register(d.deviceId,d.token,data());
  const check=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
  f.connections.report(d.deviceId,d.token,report(c.connectionId,check.inspectionId));
  expect(()=>f.connections.grant(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1,approvalId:randomUUID(),policyFingerprint:'a'.repeat(64),model:'fixture-model',expiresAt:new Date(Date.now()+60000).toISOString()})).toThrow('Windows原生执行');
  expect(f.store.get<any>('agent_connection',c.connectionId)).toMatchObject({state:'disabled',health:'unchecked'});
  expect(f.store.all('run')).toEqual([]);
 }finally{f.close();}
});
it('synthetic Windows reports require the exact OS/CLI/policy/model evidence tuple before a document grant',()=>{
 // This integration case repeats complete policy scans for the evidence tuple.
 // The measured two-core Linux host needs a total-case budget; product deadlines
 // and each rejection assertion remain unchanged (this is synthetic evidence).
 const f=fixture(),d=f.pair('windows-owner','win32');try{
  const c=f.connections.register(d.deviceId,d.token,data()),challenge=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
  const base={platform:'win32' as const,arch:'x64' as const,osRelease:'10.0.synthetic',cliVersion:'0.159.2',cliSha256:'b'.repeat(64),policyFingerprint:windowsCodexPolicyFingerprint()};
  const identity={...base,runtimeFingerprint:windowsCodexRuntimeFingerprint(base)};
  const proof={format:'windows-codex-document-v1' as const,source:'native-windows' as const,deviceId:d.deviceId,connectionId:c.connectionId,identity,model:'fixture-model',checkedAt:new Date().toISOString(),evidenceHash:'c'.repeat(64),checks:{develop:true,revise:true,readOnlyReview:true,scopeDenied:true,interrupt:true}};
  const checked={...report(c.connectionId,challenge.inspectionId),version:'codex-cli 0.159.2',runtimeFingerprint:identity.runtimeFingerprint,windowsCodex:{identity,acceptance:proof}};
  f.connections.report(d.deviceId,d.token,checked);
  const grant={connectionId:c.connectionId,configVersion:1,approvalId:randomUUID(),policyFingerprint:checked.policyFingerprint,model:'fixture-model',expiresAt:new Date(Date.now()+60000).toISOString()};
  const stored=f.store.get<any>('agent_connection',c.connectionId);
  for(const patch of [{agent:'hermes'},{deviceInspection:{...stored.deviceInspection,runtimeFingerprint:'d'.repeat(64)}},
   {deviceInspection:{...stored.deviceInspection,windowsCodex:{identity:{...identity,osRelease:'different'},acceptance:proof}}},
   {deviceInspection:{...stored.deviceInspection,windowsCodex:{identity,acceptance:{...proof,deviceId:randomUUID()}}}},
   {deviceInspection:{...stored.deviceInspection,windowsCodex:{identity,acceptance:{...proof,connectionId:randomUUID()}}}},
   {deviceInspection:{...stored.deviceInspection,windowsCodex:{identity,acceptance:{...proof,model:'other'}}}},
   {deviceInspection:{...stored.deviceInspection,windowsCodex:{identity,acceptance:{...proof,checkedAt:new Date(Date.now()+3600000).toISOString()}}}}]){
   f.store.put('agent_connection',{...stored,...patch});expect(()=>f.connections.grant(d.deviceId,d.token,grant)).toThrow('Windows原生执行');
  }
  f.store.put('agent_connection',stored);
  expect(()=>f.connections.grant(d.deviceId,d.token,{...grant,effort:'high'})).toThrow('Windows原生执行');
  expect(f.connections.grant(d.deviceId,d.token,grant)).toEqual({received:true});
  expect(f.store.get<any>('agent_connection',c.connectionId)).toMatchObject({state:'enabled',realTaskVerified:false,releaseState:'verification_only',projectIds:[]});
  expect(f.store.all('run')).toEqual([]); // Report/permit is still not a real platform task.
 }finally{f.close();}
}, process.platform==='linux' ? 60_000 : undefined);
it('Windows evidence parser refuses simulated source, missing interrupt checks and extra execution scope',()=>{
 const f=fixture(),d=f.pair('windows-owner','win32');try{
  const c=f.connections.register(d.deviceId,d.token,data()),challenge=f.connections.beginInspection(d.deviceId,d.token,{connectionId:c.connectionId,configVersion:1});
  const base={platform:'win32' as const,arch:'x64' as const,osRelease:'10.0.synthetic',cliVersion:'0.159.2',cliSha256:'b'.repeat(64),policyFingerprint:windowsCodexPolicyFingerprint()};
  const identity={...base,runtimeFingerprint:windowsCodexRuntimeFingerprint(base)},proof={format:'windows-codex-document-v1',source:'native-windows',deviceId:d.deviceId,connectionId:c.connectionId,identity,model:'fixture-model',checkedAt:new Date().toISOString(),evidenceHash:'c'.repeat(64),checks:{develop:true,revise:true,readOnlyReview:true,scopeDenied:true,interrupt:true}};
  for(const patch of [{source:'simulated'},{scope:'code'},{checks:{...proof.checks,interrupt:false}},{identity:{...identity,platform:'darwin'}}])expect(()=>f.connections.report(d.deviceId,d.token,{...report(c.connectionId,challenge.inspectionId),windowsCodex:{identity,acceptance:{...proof,...patch}}})).toThrow();
  expect(f.store.get<any>('agent_connection',c.connectionId)).toMatchObject({state:'disabled',health:'unchecked'});
 }finally{f.close();}
});
