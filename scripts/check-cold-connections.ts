// Run only while the platform server is stopped. Read-only protocol checks;
// never sends model prompts, imports credentials or changes project grants.
import {open,unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {ConnectionSetup} from '../apps/server/src/connection-setup.js';
import {configureLocalRuntime} from '../apps/worker/src/local-runtime-defaults.js';
configureLocalRuntime();
const root=resolve(process.env.RELAY_DATA_DIR??'.local');
const lock=await open(root+'/server.lock','wx',0o600);await lock.writeFile(JSON.stringify({pid:process.pid}));await lock.close();
let engine:Engine|undefined;
try{
 engine=new Engine(root);const connections=new Connections(engine,new Collab(engine,new Auth(engine.store))),setup=new ConnectionSetup(connections);
 if(engine.store.all<any>('run').some(r=>['queued','running','waiting_approval','stopping','unknown'].includes(r.state)))throw Error('请先处理在途运行');
 const count=engine.store.all('run').length;
 const ids=setup.list('local-owner').connections.filter(c=>c.canCheck);
 for(const c of ids){
  const before=connections.get(c.id,'local-owner');
  const r=await setup.check(c.id,'local-owner') as any;
  const after=connections.get(c.id,'local-owner');
  console.log(JSON.stringify({agent:c.agent,checkOk:r.ok,health:after.health,releaseState:after.releaseState,
   modelPreserved:before.defaultModel===after.defaultModel,grantsPreserved:JSON.stringify(before.projectIds)===JSON.stringify(after.projectIds)}));
 }
 if(engine.store.all('run').length!==count)throw Error('Unexpected model run');
 console.log(JSON.stringify({newRuns:0,integrity:engine.store.db.prepare('PRAGMA integrity_check').get()}));
}finally{await engine?.shutdown();await unlink(root+'/server.lock');}
