import {afterEach,expect,it,vi}from'vitest';
import{mkdtemp,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join}from'node:path';
import{Store}from'../apps/server/src/store.js';import{Connections}from'../apps/server/src/connections.js';
import{checkZCodeConnection}from'../apps/server/src/zcode-connections.js';
import{ZCodeProviderNotReadyError}from'../apps/worker/src/zcode-host-errors.js';
import type{AgentConnection}from'../packages/contracts/src/index.js';
vi.mock('../apps/server/src/zcode-connections.js',()=>({checkZCodeConnection:vi.fn()}));
const roots:string[]=[];afterEach(async()=>{vi.resetAllMocks();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const connection:AgentConnection={id:'original-zcode',agent:'zcode',ownerId:'owner',createdAt:'2026-10-10T00:00:00Z',
  name:'原连接',deviceId:'local-mac',quotaGroup:'zcode-start-plan',state:'enabled',health:'ready',defaultModel:'original-model',
  projectIds:['original-project'],configVersion:3,realTaskVerified:true,releaseState:'ready',models:[{id:'original-model',name:'Original model'}]};
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'relay-zcode-diagnosis-'));roots.push(root);const store=new Store(root);store.put('agent_connection',connection);
 const engine={store,simulated:false,assertNativeHostConnection:vi.fn(),bus:{emit:vi.fn()}};
 const connections=new Connections(engine as any,{} as any);return{root,store,connections};
}
it('persists a safe explicit provider rejection across reopening, retaining the original identity, selections and history',async()=>{
 const f=await fixture(),error=new ZCodeProviderNotReadyError();error.message='sensitive SDK path or token must not persist';
 vi.mocked(checkZCodeConnection).mockRejectedValue(error);
 await expect(f.connections.check(connection.id,'owner')).rejects.toThrow(new ZCodeProviderNotReadyError().message);
 const saved=f.store.get<AgentConnection>('agent_connection',connection.id);expect(saved).toMatchObject({id:connection.id,name:connection.name,
  defaultModel:connection.defaultModel,projectIds:connection.projectIds,configVersion:3,health:'unavailable',realTaskVerified:false,
  info:{detail:new ZCodeProviderNotReadyError().message,available:false,protocol:false,capabilities:{tools:false}},
  capabilityReport:{authentication:'unknown',modelCatalog:'unknown',controlledTools:'unknown',start:'unknown'}});
 expect(JSON.stringify(saved)).not.toContain('sensitive');f.store.close();
 const reopened=new Store(f.root);try{expect(reopened.get<any>('agent_connection',connection.id).info.detail).toBe(new ZCodeProviderNotReadyError().message);}finally{reopened.close();}
});
it('does not classify arbitrary SDK text as no-model evidence or let another account alter the connection',async()=>{
 const f=await fixture();
 try {
  vi.mocked(checkZCodeConnection).mockRejectedValue(new Error(new ZCodeProviderNotReadyError().message));
  await expect(f.connections.check(connection.id,'stranger')).rejects.toThrow('无权管理');expect(checkZCodeConnection).not.toHaveBeenCalled();
  await expect(f.connections.check(connection.id,'owner')).rejects.toThrow('接入检查失败');
  expect(f.store.get<any>('agent_connection',connection.id).info).toBeUndefined();
 }finally{f.store.close();}
});
