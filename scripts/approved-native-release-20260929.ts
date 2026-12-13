// Explicitly approved adoption/export/release. Does not start model runs.
import {open,unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {QoderAcceptance} from '../apps/server/src/qoder-acceptance.js';
const root=resolve('.local'),actor='local-owner';
const lock=await open(root+'/server.lock','wx',0o600);await lock.writeFile(JSON.stringify({pid:process.pid}));await lock.close();
let engine:Engine|undefined;
try {
 engine=new Engine(root);const collab=new Collab(engine,new Auth(engine.store));const connections=new Connections(engine,collab);
 const count=engine.store.all('run').length;
 if(engine.store.all<any>('run').some(r=>['queued','running','waiting_approval','stopping','unknown'].includes(r.state)))throw Error('存在在途运行');
 for(const [product,versionId,expectedHash] of [
  ['qoder-cn','98d23f5b-e5e2-460e-9845-3740175ced22','d01104d53ba41c42e1cb825c64390b347372ba4a2b7ad938be63e86d48141b71'],
  ['zcode','ab8805a7-dc9d-4e93-8467-0cf36e5125c6','15d2918d478f5a22a701c39d83d0f9201ed6210547cb3354969eca88279c070d'],
 ] as const){
  const a=new QoderAcceptance(connections,product),state=a.status(actor);
  if(!state.safetyReady||!state.steps.every(s=>s.passed))throw Error(product+': 当前验收未通过');
  const version=engine.store.get<any>('version',versionId),code=state.steps.find(s=>s.step==='code')!;
  if(version.hash!==expectedHash||code.result?.versionId!==versionId)throw Error('版本已变化');
  const task=collab.task(version.taskId,actor);
  if(task.ownerId!==actor)throw Error('非本机所有者任务');
  if(task.adoptedVersionId&&task.adoptedVersionId!==versionId)throw Error('已有其他采纳决定');
  engine.adopt(task.id,versionId,actor,task.adoptedVersionId??null);
  const exported=await engine.export(task.id);
  const verification=await a.verifyExport(actor);
  const released=a.release(actor);
  console.log(JSON.stringify({product,versionId,exported,verification,releaseState:released.releaseState,canRelease:released.canRelease}));
 }
 if(engine.store.all('run').length!==count)throw Error('意外新增运行');
 console.log(JSON.stringify({newModelRuns:0,integrity:engine.store.db.prepare('PRAGMA integrity_check').get()}));
}finally{await engine?.shutdown();await unlink(root+'/server.lock');}
