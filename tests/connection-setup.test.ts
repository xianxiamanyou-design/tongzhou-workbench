import {it,expect,vi} from 'vitest';
import {ConnectionSetup} from '../apps/server/src/connection-setup.js';
import * as zcodeUsage from '../apps/worker/src/zcode-usage.js';
function fixture(){
 const c:any={id:'c',ownerId:'local-owner',agent:'codex',name:'我的AI',defaultModel:'m',models:[{id:'m'}],state:'enabled',health:'ready',api:{keyRef:'secret',baseUrl:'https://private.invalid'},projectIds:['private'],verificationFingerprint:'private'};
 const source:any={engine:{store:{all:()=>[]}},list:(actor:string)=>actor===c.ownerId?[c]:[],get:(id:string,actor:string)=>{if(id!==c.id||actor!==c.ownerId)throw Error('forbidden');return c;},check:vi.fn(async()=>c),update:vi.fn(async(_id:string,_a:string,patch:any)=>Object.assign(c,patch))};
 return {c,source,setup:new ConnectionSetup(source)};
}
it('exports only own minimal preferences; never grants or credentials',()=>{
 const {setup}=fixture();const data=setup.export('local-owner');
 expect(data).toEqual({format:'relay-connection-preferences',version:1,connections:[{agent:'codex',name:'我的AI',model:'m'}]});
 expect(setup.export('other').connections).toEqual([]);
 expect(JSON.stringify(setup.list('local-owner'))).not.toMatch(/secret|private.invalid|verificationFingerprint/);
});
it('preview is inert; rejects secret and authority fields',()=>{
 const {setup,source}=fixture();const data=setup.export('local-owner');
 expect(setup.preview('local-owner',data).connections[0].matches).toHaveLength(1);
 for(const field of ['key','releaseState','projectIds','command','baseUrl'])expect(()=>setup.preview('local-owner',{...data,connections:[{...data.connections[0],[field]:'x'}]})).toThrow();
 expect(source.check).not.toHaveBeenCalled();expect(source.update).not.toHaveBeenCalled();
});
it('requires exact owner/product/model; applies no authorization',async()=>{
 const {setup,source,c}=fixture();const data={connectionId:'c',preference:{agent:'codex',name:'新名称',model:'m'}};
 await expect(setup.apply('other',data)).rejects.toThrow();
 await expect(setup.apply('local-owner',{...data,preference:{...data.preference,agent:'zcode'}})).rejects.toThrow();
 await expect(setup.apply('local-owner',{...data,preference:{...data.preference,model:'missing'}})).rejects.toThrow();
 await setup.apply('local-owner',data);expect(source.update).toHaveBeenCalledWith('c','local-owner',{name:'新名称',defaultModel:'m'});expect(c.projectIds).toEqual(['private']);
});
it('coalesces clicks, throttles checks, does not reenable or expose failures',async()=>{
 const {setup,source,c}=fixture();let done:any;source.check.mockImplementation(()=>new Promise(r=>done=r));
 const a=setup.check('c','local-owner'),b=setup.check('c','local-owner');expect(source.check).toHaveBeenCalledTimes(1);done(c);await Promise.all([a,b]);
 await expect(setup.check('c','local-owner')).rejects.toThrow('30秒');
 c.state='disabled';await expect(setup.check('c','local-owner')).rejects.toThrow('启用');
 const f=fixture();f.source.check.mockRejectedValue(Error('/secret/token=123'));expect(JSON.stringify(await f.setup.check('c','local-owner'))).not.toContain('123');
});
it('blocked release and disabled states remain explicit, no false current readiness',()=>{
 const {c,setup}=fixture();c.agent='qoder-cn';c.releaseState='verification_only';expect(setup.list('local-owner').connections[0].status).toBe('verification_required');
 c.state='disabled';expect(setup.list('local-owner').connections[0]).toMatchObject({status:'disabled',canCheck:false});
});
it('a completed check with unavailable health is not success',async()=>{
 const {setup,c}=fixture();c.health='unavailable';expect(await setup.check(c.id,c.ownerId)).toMatchObject({ok:false});
});
it('does not refresh or check while a run is unresolved',async()=>{
 const {setup,source}=fixture();source.engine.store.all=()=>[{state:'unknown'}];
 await expect(setup.check('c','local-owner')).rejects.toThrow('待核实');expect(source.check).not.toHaveBeenCalled();
});
it('ZCode目录在线刷新失败仍必须做真实连接检查，警告明确且不能保留假成功',async()=>{
 const refresh=vi.spyOn(zcodeUsage,'refreshZCodeCatalog').mockRejectedValue(Error('/secret/remote-token'));
 try{
  const f=fixture();f.c.agent='zcode';f.c.releaseState='ready';f.source.engine.simulated=false;
  const result=await f.setup.check('c','local-owner');
  expect(f.source.check).toHaveBeenCalledTimes(1);expect(result).toMatchObject({ok:true,catalogRefreshed:false});
  expect(JSON.stringify(result)).toContain('在线目录未更新');expect(JSON.stringify(result)).not.toContain('remote-token');
  const failed=fixture();failed.c.agent='zcode';failed.source.engine.simulated=false;failed.source.check.mockRejectedValue(Error('session unavailable'));
  expect(await failed.setup.check('c','local-owner')).toMatchObject({ok:false});expect(failed.source.check).toHaveBeenCalledTimes(1);
 }finally{refresh.mockRestore();}
});
