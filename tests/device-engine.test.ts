import { createMockHostEngine } from './mock-host-engine.js';
import {it,expect} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Engine} from '../apps/server/src/engine.js';
import {Connections} from '../apps/server/src/connections.js';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'relay-device-engine-'));let localCalls=0,localUsage=0;
 const engine=createMockHostEngine(root, ()=>{localCalls++;throw Error('不应调用本机工厂');});
 engine.beforeExecution=async()=>{localUsage++;throw Error('不应查询本机额度');};
 const id='agent-connection-codex',connection=engine.store.get<any>('agent_connection',id);
 engine.store.put('agent_connection',{...connection,deviceId:randomUUID()});
 const task=engine.createTask({title:'远程文稿',goal:'写文稿',criteria:'非空',developer:'codex',reviewer:'hermes',kind:'document'});
 return {engine,root,task,calls:()=>({localCalls,localUsage}),close:async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});}};
}
async function terminal(f:Awaited<ReturnType<typeof fixture>>){
 const deadline=Date.now()+5000;
 while(Date.now()<deadline){const run=f.engine.detail(f.task.id).runs[0];if(run&&['succeeded','failed','unknown','stopped'].includes(run.state))return run;await new Promise(r=>setTimeout(r,10));}
 throw Error('未达到终态');
}
it('remote connection without a coordinator is rejected before creating a Run, never falls back locally',async()=>{
 const f=await fixture();try{
  expect(()=>f.engine.start(f.task.id,{requestId:randomUUID(),role:'develop'})).toThrow('不会改用本机');
  expect(f.engine.detail(f.task.id).runs).toHaveLength(0);expect(f.calls()).toEqual({localCalls:0,localUsage:0});
 }finally{await f.close();}
});
it('a missing device identity is not interpreted as permission to use the local host',async()=>{
 const f=await fixture();try{
  const connection=f.engine.store.get<any>('agent_connection','agent-connection-codex');
  delete connection.deviceId;f.engine.store.put('agent_connection',connection);
  expect(()=>f.engine.start(f.task.id,{requestId:randomUUID(),role:'develop'})).toThrow('不会改用本机');
  expect(f.calls()).toEqual({localCalls:0,localUsage:0});
 }finally{await f.close();}
});
it('remote connection inspection cannot enter the local inspection branch',async()=>{
 const f=await fixture();try{
  const connections=new Connections(f.engine,{} as any);
  await expect(connections.check('agent-connection-codex','local-owner')).rejects.toThrow('不会使用服务器主机登录');
  expect(connections.checking).toBe(false);expect(f.calls()).toEqual({localCalls:0,localUsage:0});
 }finally{await f.close();}
});
it('Engine uses explicit device coordinator and its original artifact/tool system',async()=>{
 const f=await fixture();let prepares=0,starts=0;
 try{
  f.engine.deviceExecution={validate:()=>{},prepare:async()=>{prepares++;},runtime:(_run,files)=>{
   expect(files.some(file=>file.path==='document.md')).toBe(true);
   return {start:async ctx=>{starts++;await ctx.tool({action:'write',path:'document.md',content:'设备模拟文稿'});return {output:'文稿完成',stopped:false};},cancel:async()=>{},close:()=>{}};
  }};
  f.engine.start(f.task.id,{requestId:randomUUID(),role:'develop'});
  expect((await terminal(f)).state).toBe('succeeded');
  const version=f.engine.detail(f.task.id).versions[0];expect(version.files[0].content).toBe('设备模拟文稿');
  expect(prepares).toBe(1);expect(starts).toBe(1);expect(f.calls()).toEqual({localCalls:0,localUsage:0});
 }finally{await f.close();}
});
it('failed remote preparation records failure without starting any runtime or using local fallback',async()=>{
 const f=await fixture();let starts=0;
 try{
  f.engine.deviceExecution={validate:()=>{},prepare:async()=>{throw Error('设备授权失效');},runtime:()=>{starts++;throw Error('不可达');}};
  f.engine.start(f.task.id,{requestId:randomUUID(),role:'develop'});
  expect((await terminal(f)).state).toBe('failed');expect(starts).toBe(0);expect(f.calls()).toEqual({localCalls:0,localUsage:0});
 }finally{await f.close();}
});
