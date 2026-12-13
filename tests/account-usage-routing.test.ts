import {describe,it,expect,vi} from 'vitest';
import {EventEmitter} from 'node:events';
vi.mock('../apps/worker/src/connectors.js',()=>({bins:()=>({}),readSubscriptionUsage:vi.fn(async()=>({windows:[{label:'codex',remainingPercent:29}],ordinaryUsageAllowed:true,plan:'test',detail:'test'}))}));
vi.mock('../apps/worker/src/zcode-usage.js',()=>({readZCodeUsage:vi.fn(async()=>({source:'ZCode Host usageStats/getEntitlementSnapshot',status:'unknown',buckets:[],detail:'test'}))}));
import {readSubscriptionUsage} from '../apps/worker/src/connectors.js';
import {readAccountUsage} from '../apps/worker/src/account-usage.js';
import {Usage} from '../apps/server/src/usage.js';

describe('account quota routing',()=>{
 it('device quotas neither reuse local caches nor call the local reader, including settled-run refresh',async()=>{
  const local={id:'local',ownerId:'owner',deviceId:'local-mac',agent:'codex',quotaGroup:'gpt-subscription',configVersion:1,name:'本机'},
   remote={...local,id:'remote',deviceId:'second-device',name:'另一设备'};
  const snapshots:any[]=[{id:'owner:gpt-subscription',connectionId:'local',plan:'private-plan',status:'available',buckets:[{remaining:29}],checkedAt:new Date().toISOString(),attemptedAt:new Date().toISOString()}];
  const engine:any={simulated:false,root:'/unused',bus:new EventEmitter()};
  const store={get:(kind:string,id:string)=>kind==='run'?{connectionId:'remote'}:id==='local'?local:remote,
   all:(kind:string)=>kind==='usage_snapshot'?snapshots:kind==='agent_connection'?[local,remote]:[],
   put:(_kind:string,v:any)=>{const i=snapshots.findIndex(s=>s.id===v.id);if(i<0)snapshots.push(v);else snapshots[i]=v;return v;}};
  const reader=vi.fn(async()=>{throw Error('must not query');}),usage=new Usage({store,engine} as any,reader);
  try{
   expect(usage.view('remote','owner').snapshot).toBeNull();
   expect(usage.view('remote','owner').sharedWith).toEqual(['另一设备']);
   expect(usage.view('local','owner').sharedWith).toEqual(['本机']);
   expect(await usage.refresh('remote','owner')).toMatchObject({status:'unknown',buckets:[]});
   expect(usage.view('remote','owner').snapshot?.plan).toBeUndefined();
   expect(usage.view('local','owner').snapshot?.plan).toBe('private-plan');
   engine.bus.emit('run-settled','r');await Promise.resolve();
   expect(reader).not.toHaveBeenCalled();
   await expect(usage.refresh('remote','other')).rejects.toThrow('仅连接所有者');
  }finally{usage.close();}
 });
 it('ZCode and future products never query Codex',async()=>{
  vi.mocked(readSubscriptionUsage).mockClear();
  for(const agent of ['zcode','future-agent']){
   const value=await readAccountUsage({agent} as any,'/unused');
   expect(value.status).toBe('unknown');expect(value.buckets).toEqual([]);expect(value.plan).toBeUndefined();
  }
  expect(readSubscriptionUsage).not.toHaveBeenCalled();
  expect((await readAccountUsage({agent:'codex'} as any,'/unused')).plan).toBe('test');
  expect(readSubscriptionUsage).toHaveBeenCalledTimes(1);
 });
 it.each(['available','exhausted'])('invalidates fresh misrouted %s cache before display and execution',async(status)=>{
  const c={id:'z',agent:'zcode',ownerId:'owner',deviceId:'local-mac',quotaGroup:'zcode-start-plan',configVersion:1};
  let snapshot:any={id:'owner:zcode-start-plan',ownerId:'owner',connectionId:'z',quotaGroup:c.quotaGroup,source:'Codex App Server account/rateLimits/read',status,plan:'prolite',buckets:[{remaining:0,unit:'%'}],checkedAt:new Date().toISOString(),attemptedAt:new Date().toISOString(),stale:false};
  const engine:any={simulated:false,root:'/unused',bus:new EventEmitter()};
  const store={get:()=>c,all:(kind:string)=>kind==='usage_snapshot'?[snapshot]:kind==='agent_connection'?[c]:[],put:(_kind:string,v:any)=>(snapshot=v)};
  const reader=vi.fn(async()=>{throw Error('unavailable');});
  const usage=new Usage({store,engine} as any,reader);
  expect(usage.view('z','owner').snapshot).toMatchObject({status:'unknown',buckets:[]});
  expect(snapshot.plan).toBeUndefined();expect(snapshot.source).toContain('ZCode');
  expect(usage.view('z','owner').inspectSource).toContain('ZCode');
  await expect(engine.beforeExecution({connectionId:'z'})).resolves.toBeUndefined();
  snapshot.attemptedAt='2000-01-01';
  expect((await usage.refresh('z','owner')).status).toBe('unknown');
  expect(reader).toHaveBeenCalledTimes(1);
  expect(()=>usage.view('z','other')).toThrow('仅连接所有者');
  usage.close();
 });
});
