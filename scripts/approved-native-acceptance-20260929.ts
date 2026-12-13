// One explicitly approved batch, using the same business methods as HTTP routes.
import {open,unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {QoderAcceptance} from '../apps/server/src/qoder-acceptance.js';
const root=resolve('.local'), actor='local-owner';
const lock=await open(root+'/server.lock','wx',0o600);
await lock.writeFile(JSON.stringify({pid:process.pid}));await lock.close();
let engine:Engine|undefined;
try {
 const once=await open(root+'/approved-native-batch-20260929.lock','wx',0o600);await once.close();
 engine=new Engine(root);const collab=new Collab(engine,new Auth(engine.store));const connections=new Connections(engine,collab);
 const active=new Set(['queued','running','waiting_approval','stopping','unknown']);
 for(const product of ['qoder-cn','zcode'] as const){
  const acceptance=new QoderAcceptance(connections,product);
  try {
   if(engine.store.all<any>('run').some(r=>active.has(r.state))) throw Error('存在在途或待核实运行');
   const initial=acceptance.status(actor);console.log(JSON.stringify({product,safetyReady:initial.safetyReady,blocker:initial.blocker}));
   for(const step of ['answer','document','code','review'] as const){
    if(acceptance.status(actor).steps.find(s=>s.step===step)?.passed) continue;
    const req=acceptance.prepare(actor,{step});
    if(req.state!=='pending') throw Error('已有结束或已启动尝试，不重试');
    console.log(JSON.stringify({product,step,request:req.id,input:req.data,model:req.modelAtRequest}));
    const run=collab.confirmRequest(req.id,actor);console.log(JSON.stringify({product,step,run:run.id}));
    let tick=0;
    while(active.has(engine.store.get<any>('run',run.id).state)){
     if(engine.store.get<any>('run',run.id).state==='unknown') throw Error('运行状态待核实');
     await new Promise(r=>setTimeout(r,2000));
     if(++tick%15===0)console.log(JSON.stringify({product,step,state:engine.store.get<any>('run',run.id).state}));
    }
    if(step==='code'&&engine.store.get<any>('run',run.id).state==='succeeded') console.log(JSON.stringify({product,functional:await acceptance.verifyCode(actor)}));
    const result=acceptance.status(actor).steps.find(s=>s.step===step)!;
    console.log(JSON.stringify({product,step,passed:result.passed,state:result.state,runId:result.runId,result:result.result}));
    if(!result.passed)throw Error('本步骤未通过，停止本组，不自动重试');
   }
  }catch(e){console.log(JSON.stringify({product,blocked:String(e)}));}
 }
}finally{await engine?.shutdown();await unlink(root+'/server.lock');}
