import {afterEach,expect,it,vi} from 'vitest';
import fsPromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {chmod,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn,type ChildProcess} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {acquireStableServiceLease,assertStableServiceMaintenanceLease,withStableServiceMaintenanceLease,inspectStableServiceLease,recoverStableServiceLease,recoverStableServiceMaintenanceLease,stableServiceLeaseFailure,stableServiceEnvironment,type StableServiceLease} from '../scripts/stable-service-lease.mjs';
import {createStableService,createStableServiceResolver,inspectStableServicePredecessor,previewStableService,publishStableServiceUnderLease,resolveLeasedStableService,resolveStableService,switchStableService,StableServicePublicationUncertainError,type StableServicePublication} from '../scripts/resolve-stable-service.mjs';

const roots:string[]=[],children:ChildProcess[]=[],hash=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex'),entry=resolve('scripts/stable-service-lease.mjs');
afterEach(async()=>{
  vi.restoreAllMocks();syncBuiltinESMExports();
  for(const child of children.splice(0))if(child.exitCode===null&&child.signalCode===null) {
    const done=new Promise<void>(accept=>child.once('exit',()=>accept()));child.kill('SIGTERM');await done;
  }
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});

it.skipIf(process.platform==='win32')('parallel release cannot carry an old unlink across a newly acquired lease',async()=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:'launch'}),unlink=fsPromises.unlink;
  let resume!:()=>void,arrived!:()=>void;const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);
  let count=0;vi.spyOn(fsPromises,'unlink').mockImplementation(async path=>{if(path===f.lock&&++count===1){arrived();await gate;}return unlink(path);});syncBuiltinESMExports();
  const first=lease.release();await paused;const second=lease.release();await expect(second).rejects.toThrow(stableServiceLeaseFailure);
  resume();await first;const replacement=await acquireStableServiceLease(f.root,{purpose:'launch'});
  expect(count).toBe(1);await replacement.assertOwned();await replacement.release();
});

it.skipIf(process.platform==='win32')('recovery mutex prevents two final unlink checks from deleting a replacement launch lease',async()=>{
  const f=await fixture(),owned=await acquireStableServiceLease(f.root,{purpose:'launch'}),dead={...owned.lease,ownerPid:2147483647};await owned.release();await file(f.lock,JSON.stringify(dead));
  const expected=hash(await readFile(f.lock)),unlink=fsPromises.unlink;let resume!:()=>void,arrived!:()=>void;
  const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);let block=true;
  vi.spyOn(fsPromises,'unlink').mockImplementation(async path=>{if(path===f.lock&&block){block=false;arrived();await gate;}return unlink(path);});syncBuiltinESMExports();
  const first=recoverStableServiceLease(f.root,dead.leaseId,expected);await paused;
  await expect(recoverStableServiceLease(f.root,dead.leaseId,expected)).rejects.toThrow();
  resume();await first;const replacement=await acquireStableServiceLease(f.root,{purpose:'launch'}),before=await readFile(f.lock);
  await expect(recoverStableServiceLease(f.root,dead.leaseId,expected)).rejects.toThrow();
  expect(await readFile(f.lock)).toEqual(before);await replacement.assertOwned();await replacement.release();
});

it.skipIf(process.platform==='win32')('an interrupted recovery mutex stays unknown and cannot be stolen by another startup or recovery',async()=>{
  const f=await fixture();await mkdir(join(f.root,'.local/stable-service-lease-recovery.lock'),{mode:0o700});
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'unknown',reason:'recovery-in-progress'});
  await expect(acquireStableServiceLease(f.root,{purpose:'launch'})).rejects.toThrow(stableServiceLeaseFailure);
  await expect(recoverStableServiceLease(f.root,randomUUID(),'a'.repeat(64))).rejects.toThrow();
  expect(existsSync(f.lock)).toBe(false);
});
async function file(path:string,bytes:string|Buffer){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o600});await chmod(path,0o600);}
const sourceRelative='.local/stable-services/synthetic/source',dataRelative='.local/daily-data/synthetic/data';
const runningSource=`import {writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';import {label} from './synthetic-label.js';
const lock=join(process.env.RELAY_DATA_DIR,'server.lock');await writeFile(lock,JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});
console.log(label);const keep=setInterval(()=>{},1000);let signals=0;
const stop=async()=>{signals++;console.log('synthetic-signal:'+signals);clearInterval(keep);await new Promise(accept=>setTimeout(accept,50));await unlink(lock);console.log('synthetic-stopped');process.exit(0);};
process.on('SIGTERM',stop);process.on('SIGINT',stop);`;
async function fixture(main=runningSource) {
  const root=await mkdtemp(join(realpathSync(tmpdir()),'tongzhou-lease-'));roots.push(root);await chmod(root,0o700);
  const source=join(root,sourceRelative),data=join(root,dataRelative);
  for(const [path,bytes]of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}','tsconfig.json':'{"compilerOptions":{"target":"ES2022","module":"ESNext"}}',
    'apps/server/src/main.ts':main,'apps/server/src/synthetic-label.ts':"export const label:string='synthetic-ready';",'apps/web/dist/index.html':'<main>Synthetic lease only</main>',
    'node_modules/tsx/package.json':'{"type":"module"}',
    'node_modules/tsx/dist/loader.mjs':`export * from ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href)};`}))await file(join(source,path),bytes);
  await file(join(root,'.local/data/workbench.sqlite'),'unused synthetic schema1');await file(join(data,'data/workbench.sqlite'),'synthetic data, never opened by an Agent');
  await createStableService(root,sourceRelative,'1'.repeat(40));
  const selector=join(root,'.local/stable-service.json');await switchStableService(root,sourceRelative,'2'.repeat(40),dataRelative,hash(await readFile(selector)));
  return {root,source,data,selector,lock:join(root,'.local/stable-service-upgrade.lock')};
}
async function publicationFixture(purpose:'launch'|'adopt'|'switch'='adopt') {
  const f=await fixture(),nextRelative='.local/daily-data/next/data';await file(join(f.root,nextRelative,'data/workbench.sqlite'),'synthetic next database, never opened');
  const lease=await acquireStableServiceLease(f.root,{purpose}),before=await readFile(f.selector);
  const request:StableServicePublication={operationId:lease.lease.operationId,sourceDirectory:sourceRelative,sourceRef:'3'.repeat(40),dataDirectory:nextRelative,expectedMetadataHash:hash(before)};
  return {...f,lease,request,before,next:join(f.root,nextRelative)};
}
async function abandonedAdopt(f:Awaited<ReturnType<typeof fixture>>) {
  const operationId=randomUUID(),program=`import {acquireStableServiceLease} from ${JSON.stringify(pathToFileURL(entry).href)};const lease=await acquireStableServiceLease(${JSON.stringify(f.root)},{purpose:'adopt',operationId:${JSON.stringify(operationId)}});process.stdout.write(JSON.stringify(lease.lease));`;
  const child=spawn(process.execPath,['--input-type=module','-e',program],{shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'}});children.push(child);
  let out='',error='';child.stdout!.on('data',b=>out+=String(b));child.stderr!.on('data',b=>error+=String(b));
  const code=await new Promise<number|null>((accept,reject)=>{child.once('error',reject);child.once('close',accept);});
  expect(code).toBe(0);expect(error).toBe('');const bytes=await readFile(f.lock),record=JSON.parse(out);
  expect(JSON.parse(bytes.toString())).toEqual(record);return {record,bytes,options:{operationId,leaseId:record.leaseId as string,expectedLeaseHash:hash(bytes)}};
}

it.skipIf(process.platform==='win32')('explicit recovery CAS hands a real exited adopt owner to a new branded lease without an unlocked interval',async()=>{
  const f=await fixture(),old=await abandonedAdopt(f),unlink=vi.spyOn(fsPromises,'unlink'),rename=fsPromises.rename;let renamed=false;
  vi.spyOn(fsPromises,'rename').mockImplementation(async(...args)=>{
    if(args[1]===f.lock){renamed=true;expect(await readFile(f.lock)).toEqual(old.bytes);expect(await inspectStableServiceLease(f.root)).toEqual({state:'unknown',reason:'recovery-in-progress'});
      for(const purpose of ['launch','adopt','switch'] as const)await expect(acquireStableServiceLease(f.root,{purpose})).rejects.toThrow();}
    return rename(...args);
  });syncBuiltinESMExports();
  const recovered=await recoverStableServiceMaintenanceLease(f.root,old.options);
  expect(renamed).toBe(true);expect(unlink.mock.calls.filter(([path])=>path===f.lock)).toHaveLength(0);
  expect(recovered.lease).toMatchObject({purpose:'adopt',phase:'held',operationId:old.options.operationId,ownerPid:process.pid,childPid:null});expect(recovered.lease.leaseId).not.toBe(old.record.leaseId);
  await assertStableServiceMaintenanceLease(f.root,recovered,old.options.operationId);
  for(const fake of [{...recovered},{lease:JSON.parse(JSON.stringify(recovered.lease)),leaseHash:recovered.leaseHash,assertOwned:recovered.assertOwned}])
    await expect(assertStableServiceMaintenanceLease(f.root,fake as StableServiceLease,old.options.operationId)).rejects.toThrow();
  await withStableServiceMaintenanceLease(f.root,recovered,old.options.operationId,async check=>{await check();await expect(recovered.release()).rejects.toThrow();});
  await recovered.release();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});

it.skipIf(process.platform==='win32').each(['live owner','changed hash','wrong operation','launch purpose','switch purpose','child present','unknown owner','unknown record','extra lease object'] as const)('adopt handoff refuses %s and preserves its exact old receipt',async reason=>{
  const f=await fixture(),owned=await acquireStableServiceLease(f.root,{purpose:'adopt'}),value={...owned.lease,ownerPid:reason==='live owner'?process.pid:2147483647};await owned.release();
  if(reason==='launch purpose')value.purpose='launch';if(reason==='switch purpose')value.purpose='switch';if(reason==='child present')value.childPid=process.pid;
  await file(f.lock,JSON.stringify(reason==='unknown record'?{unknown:'synthetic'}:value));
  const before=await readFile(f.lock),options={leaseId:value.leaseId,operationId:reason==='wrong operation'?randomUUID():value.operationId,expectedLeaseHash:reason==='changed hash'?'f'.repeat(64):hash(before),...(reason==='extra lease object'?{lease:owned}:{})};
  if(reason==='unknown owner'){const kill=process.kill;vi.spyOn(process,'kill').mockImplementation(((id:number,signal?:number|NodeJS.Signals)=>{if(id===2147483647)throw Object.assign(Error('synthetic unobservable owner'),{code:'EPERM'});return kill(id,signal);}) as typeof process.kill);}
  await expect(recoverStableServiceMaintenanceLease(f.root,options)).rejects.toThrow();expect(await readFile(f.lock)).toEqual(before);
  expect(existsSync(join(f.root,'.local/stable-service-lease-recovery.lock'))).toBe(false);
});

it.skipIf(process.platform==='win32')('the recovery mutex excludes simultaneous adopt handoffs and stale CAS cannot replace the new owner',async()=>{
  const f=await fixture(),old=await abandonedAdopt(f),rename=fsPromises.rename;let arrived!:()=>void,resume!:()=>void;
  const paused=new Promise<void>(a=>arrived=a),gate=new Promise<void>(a=>resume=a);
  vi.spyOn(fsPromises,'rename').mockImplementation(async(...args)=>{if(args[1]===f.lock){arrived();await gate;}return rename(...args);});syncBuiltinESMExports();
  const first=recoverStableServiceMaintenanceLease(f.root,old.options);await paused;
  await expect(recoverStableServiceMaintenanceLease(f.root,old.options)).rejects.toThrow();
  await expect(recoverStableServiceLease(f.root,old.options.leaseId,old.options.expectedLeaseHash)).rejects.toThrow();
  resume();const recovered=await first,before=await readFile(f.lock);
  await expect(recoverStableServiceMaintenanceLease(f.root,old.options)).rejects.toThrow();expect(await readFile(f.lock)).toEqual(before);
  await assertStableServiceMaintenanceLease(f.root,recovered,old.options.operationId);await recovered.release();
});

it.skipIf(process.platform==='win32')('a changed receipt during adopt handoff is retained and never overwritten by a new branded owner',async()=>{
  const f=await fixture(),old=await abandonedAdopt(f),open=fsPromises.open,changed=Buffer.concat([old.bytes,Buffer.from('\n')]);let injected=false;
  vi.spyOn(fsPromises,'open').mockImplementation(async(...args)=>{const handle=await open(...args);if(!injected&&typeof args[0]==='string'&&args[0].includes('/.stable-lease-')){injected=true;await writeFile(f.lock,changed);}return handle;});syncBuiltinESMExports();
  await expect(recoverStableServiceMaintenanceLease(f.root,old.options)).rejects.toThrow();expect(injected).toBe(true);expect(await readFile(f.lock)).toEqual(changed);
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'unknown',reason:'recovery-in-progress'});
  await expect(acquireStableServiceLease(f.root,{purpose:'adopt'})).rejects.toThrow();
});

it.skipIf(process.platform==='win32')('post-CAS directory fsync failure mints no recoverable brand and preserves the unknown handoff mutex',async()=>{
  const f=await fixture(),old=await abandonedAdopt(f),rename=fsPromises.rename,open=fsPromises.open;let published=false,injected=false;
  vi.spyOn(fsPromises,'rename').mockImplementation(async(...args)=>{const result=await rename(...args);if(args[1]===f.lock)published=true;return result;});
  vi.spyOn(fsPromises,'open').mockImplementation(async(...args)=>{const handle=await open(...args);if(published&&!injected&&args[0]===join(f.root,'.local')){injected=true;vi.spyOn(handle,'sync').mockRejectedValue(Object.assign(Error('synthetic handoff sync'),{code:'EIO'}));}return handle;});syncBuiltinESMExports();
  await expect(recoverStableServiceMaintenanceLease(f.root,old.options)).rejects.toMatchObject({code:'EIO'});expect(injected).toBe(true);
  expect(JSON.parse(await readFile(f.lock,'utf8'))).toMatchObject({purpose:'adopt',operationId:old.options.operationId,ownerPid:process.pid});
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'unknown',reason:'recovery-in-progress'});await expect(acquireStableServiceLease(f.root,{purpose:'launch'})).rejects.toThrow();
});
function publicationDurability(f:Awaited<ReturnType<typeof publicationFixture>>,failure:'none'|'history'|'final',pauseFinal=false) {
  const open=fsPromises.open,rename=fsPromises.rename,history=join(f.root,'.local/stable-service-history'),metadata=join(f.root,'.local'),events:string[]=[];
  let published=false,injected=false,arrived!:()=>void,resume!:()=>void;const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);
  vi.spyOn(fsPromises,'rename').mockImplementation(async(...args)=>{const result=await rename(...args);if(args[1]===f.selector){published=true;events.push('rename');}return result;});
  vi.spyOn(fsPromises,'open').mockImplementation(async(...args)=>{
    const handle=await open(...args);
    if(args[0]===history||args[0]===metadata) {
      const sync=handle.sync.bind(handle),path=args[0];
      vi.spyOn(handle,'sync').mockImplementation(async()=>{
        const event=path===history?'history':published?'parent-after':'parent-before';events.push(event);
        if(!injected&&(failure==='history'&&event==='history'||failure==='final'&&event==='parent-after')) {injected=true;throw Object.assign(Error('synthetic directory fsync failure'),{code:'EIO'});}
        if(pauseFinal&&event==='parent-after'){arrived();await gate;}return sync();
      });
    }
    return handle;
  });syncBuiltinESMExports();
  return {events,history,paused,resume};
}
function invoke(root:string,action='start',extra:string[]=[]) {
  const child=spawn(process.execPath,[entry,action,'--root',root,...extra],{shell:false,detached:true,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_NO_WARNINGS:'1'}});children.push(child);
  let out='',err='';child.stdout!.on('data',bytes=>out+=bytes.toString());child.stderr!.on('data',bytes=>err+=bytes.toString());
  const result=new Promise<{code:number|null;signal:NodeJS.Signals|null;out:string;err:string}>((accept,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>accept({code,signal,out,err}));});
  return {child,result,output:()=>out,error:()=>err};
}
async function ready(child:ReturnType<typeof invoke>) {
  if(child.output().includes('synthetic-ready'))return;
  await new Promise<void>((accept,reject)=>{
    const timeout=setTimeout(()=>{cleanup();reject(Error('synthetic ready timeout'));},10_000);
    const data=()=>{if(child.output().includes('synthetic-ready')){cleanup();accept();}};
    const exit=()=>{cleanup();reject(Error('synthetic bootstrap exited: '+child.error()));};
    const cleanup=()=>{clearTimeout(timeout);child.child.stdout!.off('data',data);child.child.off('exit',exit);};
    child.child.stdout!.on('data',data);child.child.once('exit',exit);
  });
}

it.skipIf(process.platform==='win32')('serializes launch/adopt/switch on the same source lease and verifies ownership before every resolution',async()=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:'launch'});
  expect(await resolveLeasedStableService(f.root,lease)).toMatchObject({sourceDirectory:f.source,dataDirectory:f.data,minLaunchProtocol:'lease-v1'});
  await expect(resolveStableService(f.root)).rejects.toThrow('lease-v1');
  expect(await inspectStableServicePredecessor(f.root)).toMatchObject({sourceDirectory:f.source,dataDirectory:f.data});
  expect(await inspectStableServiceLease(f.root)).toMatchObject({state:'held',lease:{purpose:'launch',ownerPid:process.pid}});
  for(const purpose of ['launch','adopt','switch'] as const)await expect(acquireStableServiceLease(f.root,{purpose})).rejects.toThrow();
  await expect(switchStableService(f.root,sourceRelative,'3'.repeat(40),dataRelative,hash(await readFile(f.selector)))).rejects.toThrow();
  await lease.release();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
  await expect(resolveLeasedStableService(f.root,lease)).rejects.toThrow();
});

it.skipIf(process.platform==='win32').each(['JSON record','copied methods','preview metadata','wrong purpose','wrong root','released lease','changed disk','registered phase'] as const)('schema3 refuses %s as launch authority',async reason=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:reason==='wrong purpose'?'adopt':'launch'}),selection=await previewStableService(f.root),selector=await readFile(f.selector),database=await readFile(join(f.data,'data/workbench.sqlite'));
  let supplied:unknown=lease,root=f.root;
  if(reason==='JSON record')supplied={lease:JSON.parse(JSON.stringify(lease.lease)),leaseHash:lease.leaseHash,assertOwned:async()=>{}};
  if(reason==='copied methods')supplied={...lease};
  if(reason==='preview metadata')supplied=selection;
  if(reason==='wrong root')root=(await fixture()).root;
  if(reason==='released lease')await lease.release();
  if(reason==='changed disk')await writeFile(f.lock,Buffer.concat([await readFile(f.lock),Buffer.from('\n')]));
  if(reason==='registered phase')await lease.registerChild(process.pid,selection);
  await expect(resolveLeasedStableService(root,supplied as StableServiceLease)).rejects.toThrow(stableServiceLeaseFailure);
  expect(await readFile(f.selector)).toEqual(selector);expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(database);expect(existsSync(join(f.data,'server.lock'))).toBe(false);
});

it.skipIf(process.platform==='win32')('schema3 rechecks the actual branded lease after reading the selected graph',async()=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:'launch'}),before=await readFile(join(f.data,'data/workbench.sqlite'));let changed=false;
  const guarded=createStableServiceResolver(async path=>{
    if(!changed&&path===join(f.source,'apps/server/src/main.ts')){changed=true;await writeFile(f.lock,Buffer.concat([await readFile(f.lock),Buffer.from('\n')]));}
  });
  await expect(guarded.resolveLeasedStableService(f.root,lease)).rejects.toThrow(stableServiceLeaseFailure);
  expect(changed).toBe(true);expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(before);expect(existsSync(join(f.data,'server.lock'))).toBe(false);
});

it.skipIf(process.platform==='win32').each(['adopt','switch'] as const)('publishes v3 under the same actual held %s lease and leaves its lifetime to the caller',async purpose=>{
  const f=await publicationFixture(purpose),receipt=await readFile(f.lock);
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);
  const selected=await publishStableServiceUnderLease(f.root,f.request,f.lease);
  expect(selected).toMatchObject({sourceDirectory:f.source,dataDirectory:f.next,sourceRef:f.request.sourceRef});
  expect(await readFile(selected.previousMetadataPath!)).toEqual(f.before);
  expect(JSON.parse(await readFile(f.selector,'utf8'))).toMatchObject({schemaVersion:3,minLaunchProtocol:'lease-v1',dataDirectory:f.request.dataDirectory});
  expect(await readFile(f.lock)).toEqual(receipt);await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);
  await expect(acquireStableServiceLease(f.root,{purpose:'launch'})).rejects.toThrow();
  await f.lease.release();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});

it.skipIf(process.platform==='win32')('held publication captures its exact request before awaiting and rejects unknown control fields',async()=>{
  const f=await publicationFixture(),request={...f.request};
  await expect(publishStableServiceUnderLease(f.root,{...request,skipIdle:true} as StableServicePublication,f.lease)).rejects.toThrow('维护发布参数无效');
  const publishing=publishStableServiceUnderLease(f.root,request,f.lease);
  request.operationId=randomUUID();request.dataDirectory='.local/daily-data/other/data';request.sourceRef='f'.repeat(40);
  expect(await publishing).toMatchObject({sourceRef:f.request.sourceRef,dataDirectory:f.next});
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it.skipIf(process.platform==='win32')('publication waits for durable history and the renamed selector parent while keeping the same mutation guard',async()=>{
  const f=await publicationFixture(),durable=publicationDurability(f,'none',true);let completed=false;
  const publishing=publishStableServiceUnderLease(f.root,f.request,f.lease);publishing.then(()=>{completed=true;},()=>{completed=true;});await durable.paused;
  expect(completed).toBe(false);expect(durable.events).toEqual(['history','parent-before','rename','parent-after']);
  expect(JSON.parse(await readFile(f.selector,'utf8'))).toMatchObject({schemaVersion:3,sourceRef:f.request.sourceRef});
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await expect(f.lease.release()).rejects.toThrow(stableServiceLeaseFailure);
  durable.resume();const result=await publishing;expect(await readFile(result.previousMetadataPath!)).toEqual(f.before);
  vi.restoreAllMocks();syncBuiltinESMExports();await f.lease.release();
});

it.skipIf(process.platform==='win32')('history directory fsync failure refuses publication before changing the selector and leaves the caller lease held',async()=>{
  const f=await publicationFixture(),durable=publicationDurability(f,'history'),receipt=await readFile(f.lock);
  await expect(publishStableServiceUnderLease(f.root,f.request,f.lease)).rejects.toMatchObject({code:'EIO'});
  expect(durable.events).toEqual(['history']);expect(await readFile(f.selector)).toEqual(f.before);expect(await readFile(f.lock)).toEqual(receipt);
  expect(await readFile(join(durable.history,'selection-'+hash(f.before)+'.json'))).toEqual(f.before);
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it.skipIf(process.platform==='win32')('post-rename parent fsync failure reports immutable committed uncertainty with new v3 visible and the same lease held',async()=>{
  const f=await publicationFixture(),durable=publicationDurability(f,'final'),receipt=await readFile(f.lock);
  const outcome=await publishStableServiceUnderLease(f.root,f.request,f.lease).then(()=>undefined,error=>error);
  expect(outcome).toBeInstanceOf(StableServicePublicationUncertainError);expect(outcome).toMatchObject({code:'ERR_STABLE_SERVICE_PUBLICATION_UNCERTAIN',committed:true});
  expect(Object.getOwnPropertyDescriptor(outcome,'committed')).toMatchObject({value:true,writable:false});expect(JSON.stringify(outcome)).not.toContain(f.root);
  expect(durable.events).toEqual(['history','parent-before','rename','parent-after']);
  expect(JSON.parse(await readFile(f.selector,'utf8'))).toMatchObject({schemaVersion:3,minLaunchProtocol:'lease-v1',sourceRef:f.request.sourceRef,dataDirectory:f.request.dataDirectory});
  expect(await readFile(join(durable.history,'selection-'+hash(f.before)+'.json'))).toEqual(f.before);expect(await readFile(f.lock)).toEqual(receipt);
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it.skipIf(process.platform==='win32')('the public switch wrapper preserves a committed-uncertain error and its lease instead of cleanup or replay',async()=>{
  const f=await publicationFixture();await f.lease.release();const durable=publicationDurability(f,'final'),unlinked=vi.spyOn(fsPromises,'unlink');syncBuiltinESMExports();
  const outcome=await switchStableService(f.root,f.request.sourceDirectory,f.request.sourceRef,f.request.dataDirectory,f.request.expectedMetadataHash).then(()=>undefined,error=>error);
  expect(outcome).toBeInstanceOf(StableServicePublicationUncertainError);expect(outcome).toMatchObject({committed:true,code:'ERR_STABLE_SERVICE_PUBLICATION_UNCERTAIN'});
  expect(JSON.parse(await readFile(f.selector,'utf8'))).toMatchObject({schemaVersion:3,sourceRef:f.request.sourceRef});
  expect(await readFile(join(durable.history,'selection-'+hash(f.before)+'.json'))).toEqual(f.before);
  expect(await inspectStableServiceLease(f.root)).toMatchObject({state:'held',lease:{purpose:'switch',ownerPid:process.pid}});
  expect(unlinked.mock.calls.filter(([path])=>path===f.lock)).toHaveLength(0);
});

it.skipIf(process.platform==='win32').each(['launch','JSON record','copied methods','released','replacement inode','changed bytes','wrong root','wrong operation','recovery mutex'] as const)('maintenance publication rejects %s without reacquiring or changing a selection',async reason=>{
  const f=await publicationFixture(reason==='launch'?'launch':'adopt');let supplied:unknown=f.lease,root=f.root,request=f.request;
  if(reason==='JSON record')supplied={lease:JSON.parse(JSON.stringify(f.lease.lease)),leaseHash:f.lease.leaseHash,assertOwned:async()=>{}};
  if(reason==='copied methods')supplied={...f.lease};
  if(reason==='released')await f.lease.release();
  if(reason==='replacement inode') {const bytes=await readFile(f.lock);await fsPromises.rename(f.lock,f.lock+'.original');await file(f.lock,bytes);}
  if(reason==='changed bytes')await writeFile(f.lock,Buffer.concat([await readFile(f.lock),Buffer.from('\n')]));
  if(reason==='wrong root')root=(await fixture()).root;
  if(reason==='wrong operation')request={...f.request,operationId:randomUUID()};
  if(reason==='recovery mutex')await mkdir(join(f.root,'.local/stable-service-lease-recovery.lock'),{mode:0o700});
  const before=await readFile(f.lock).catch(()=>null);
  await expect(assertStableServiceMaintenanceLease(root,supplied as StableServiceLease,request.operationId)).rejects.toThrow(stableServiceLeaseFailure);
  await expect(publishStableServiceUnderLease(root,request,supplied as StableServiceLease)).rejects.toThrow(stableServiceLeaseFailure);
  expect(await readFile(f.selector)).toEqual(f.before);expect(await readFile(f.lock).catch(()=>null)).toEqual(before);
  expect(existsSync(join(f.next,'server.lock'))).toBe(false);
});

it.skipIf(process.platform==='win32')('a maintenance span shares all mutation gates, permits only real read rechecks and expires its callback checker',async()=>{
  const f=await publicationFixture();let copied:(()=>Promise<void>)|undefined;
  expect(await withStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId,async check=>{
    copied=check;await check();await f.lease.assertOwned();await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);
    for(const mutate of [()=>f.lease.release(),()=>f.lease.registerChild(process.pid,{stable:false,projectDirectory:f.root,sourceDirectory:f.source,dataDirectory:f.data}),()=>f.lease.running(),()=>f.lease.childExited(),
      ()=>withStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId,async()=>{})])await expect(mutate()).rejects.toThrow(stableServiceLeaseFailure);
    await expect(assertStableServiceMaintenanceLease(f.root,{...f.lease,assertOwned:check} as StableServiceLease,f.request.operationId)).rejects.toThrow(stableServiceLeaseFailure);
    return 'synthetic completion';
  })).toBe('synthetic completion');
  await expect(copied!()).rejects.toThrow(stableServiceLeaseFailure);await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it.skipIf(process.platform==='win32')('publication enters synchronously before release and holds exclusion through the exact selector rename',async()=>{
  const f=await publicationFixture(),rename=fsPromises.rename,receipt=await readFile(f.lock);let arrived!:()=>void,resume!:()=>void;
  const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);
  vi.spyOn(fsPromises,'rename').mockImplementation(async(...args)=>{if(args[1]===f.selector){arrived();await gate;}return rename(...args);});syncBuiltinESMExports();
  const publication=publishStableServiceUnderLease(f.root,f.request,f.lease);
  // This call happens before publisher's first filesystem await can complete.
  await expect(f.lease.release()).rejects.toThrow(stableServiceLeaseFailure);await paused;
  await f.lease.assertOwned();await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);
  await expect(publishStableServiceUnderLease(f.root,f.request,f.lease)).rejects.toThrow(stableServiceLeaseFailure);
  expect(await readFile(f.selector)).toEqual(f.before);expect(await readFile(f.lock)).toEqual(receipt);
  resume();const result=await publication;expect(await readFile(result.previousMetadataPath!)).toEqual(f.before);
  expect(await readFile(f.lock)).toEqual(receipt);await f.lease.release();
});

it.skipIf(process.platform==='win32')('release already awaiting unlink rejects publication rather than letting it wait and replay under another lease',async()=>{
  const f=await publicationFixture(),unlink=fsPromises.unlink;let arrived!:()=>void,resume!:()=>void;
  const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);
  vi.spyOn(fsPromises,'unlink').mockImplementation(async path=>{if(path===f.lock){arrived();await gate;}return unlink(path);});syncBuiltinESMExports();
  const releasing=f.lease.release();await paused;
  await expect(assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId)).rejects.toThrow(stableServiceLeaseFailure);
  await expect(publishStableServiceUnderLease(f.root,f.request,f.lease)).rejects.toThrow(stableServiceLeaseFailure);
  expect(await readFile(f.selector)).toEqual(f.before);resume();await releasing;
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});expect(await readFile(f.selector)).toEqual(f.before);
  await expect(publishStableServiceUnderLease(f.root,f.request,f.lease)).rejects.toThrow(stableServiceLeaseFailure);
});

it.skipIf(process.platform==='win32').each(['source active','candidate active','source directory fence','handoff','stale CAS','source changed','dependency changed'] as const)('held publication preserves strict %s rejection and leaves its lease owned',async reason=>{
  const f=await publicationFixture();let request=f.request;
  if(reason==='source active')await file(join(f.data,'server.lock'),JSON.stringify({pid:process.pid}));
  if(reason==='candidate active')await file(join(f.next,'server.lock'),JSON.stringify({pid:process.pid}));
  if(reason==='source directory fence')await mkdir(join(f.data,'server.lock'),{mode:0o700});
  if(reason==='handoff')await file(join(f.root,'.local/stable-service-handoff.json'),JSON.stringify({format:'tongzhou-stable-service-handoff',schemaVersion:1,operationId:f.request.operationId,targetRoot:join(f.root,'unrelated-managed-root'),selectorHash:hash(f.before)}));
  if(reason==='stale CAS')request={...request,expectedMetadataHash:'f'.repeat(64)};
  if(reason==='source changed')await writeFile(join(f.source,'apps/server/src/main.ts'),'export const changed=true;');
  if(reason==='dependency changed')await writeFile(join(f.source,'node_modules/tsx/dist/loader.mjs'),'export const changed=true;');
  const receipt=await readFile(f.lock),oldDatabase=await readFile(join(f.data,'data/workbench.sqlite')),nextDatabase=await readFile(join(f.next,'data/workbench.sqlite'));
  await expect(publishStableServiceUnderLease(f.root,request,f.lease)).rejects.toThrow();
  expect(await readFile(f.selector)).toEqual(f.before);expect(await readFile(f.lock)).toEqual(receipt);
  expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(oldDatabase);expect(await readFile(join(f.next,'data/workbench.sqlite'))).toEqual(nextDatabase);
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it.skipIf(process.platform==='win32').each([false,{}, {state:'permit',operationId:'synthetic'}])('JSON/boolean native proof %j cannot authorize the prior source',async fake=>{
  const f=await publicationFixture(),request={...f.request,priorSourcePermit:fake as NonNullable<StableServicePublication['priorSourcePermit']>};
  await expect(publishStableServiceUnderLease(f.root,request,f.lease)).rejects.toThrow();
  expect(await readFile(f.selector)).toEqual(f.before);await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it.skipIf(process.platform==='win32').each(['both prior checks','candidate active','second proof refused'] as const)('native assertion wiring seam preserves %s under the exact held lease',async scenario=>{
  const f=await publicationFixture(),native=await import('../scripts/distribution/mac-process-quiescence.mjs'),fences=await import('../scripts/distribution/stable-service-fence.mjs');
  const spec={projectRoot:f.root,targetRoot:null,protectedRoot:f.data,operationId:f.request.operationId,purpose:'source-data' as const},fence=await fences.createStableServiceFence(spec,f.lease);
  const synthetic=Object.freeze({}) as NonNullable<StableServicePublication['priorSourcePermit']>;let checked=0;
  // This tests publisher wiring only. Real kernel observations and permit
  // issuance are covered by the native module, never manufactured here.
  const assertion=vi.spyOn(native,'assertMacSourceQuiescencePermit').mockImplementation(async(permit,binding)=>{
    expect(permit).toBe(synthetic);expect(binding).toEqual({projectRoot:f.root,sourceDataRoot:f.data,operationId:f.request.operationId,lease:f.lease});
    await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await fences.assertFenceOwned(fence.capability,spec);
    if(++checked===2&&scenario==='second proof refused')throw Error('synthetic fresh observation refused');
  });
  if(scenario==='candidate active')await file(join(f.next,'server.lock'),JSON.stringify({pid:process.pid}));
  const publishing=publishStableServiceUnderLease(f.root,{...f.request,priorSourcePermit:synthetic},f.lease);
  if(scenario==='both prior checks')expect(await publishing).toMatchObject({dataDirectory:f.next});
  else {await expect(publishing).rejects.toThrow();expect(await readFile(f.selector)).toEqual(f.before);}
  expect(assertion).toHaveBeenCalledTimes(scenario==='candidate active'?1:2);
  await assertStableServiceMaintenanceLease(f.root,f.lease,f.request.operationId);await f.lease.release();
});

it('keeps known classic host/proxy settings in memory and rejects unknown RELAY settings without inheriting runtime injection',()=>{
  const selection={sourceDirectory:resolve('synthetic-source'),dataDirectory:resolve('synthetic-data')},account={homedir:resolve('synthetic-home'),username:'synthetic-owner'},
    inherited={RELAY_SERVICE_MODE:'friends',RELAY_PUBLIC_ORIGIN:'https://synthetic.invalid',RELAY_TRUSTED_PROXY_IPS:'127.0.0.1',RELAY_MAX_ACCOUNTS:'25',
      RELAY_CODEX_BIN:'/synthetic/codex',RELAY_HERMES_BIN:'/synthetic/hermes',TONGZHOU_BACKUP_RECEIPTS_CONFIG:'/synthetic/backup.json',
      HTTPS_PROXY:'http://127.0.0.1:18888',NO_PROXY:'localhost',NODE_OPTIONS:'--import synthetic-injection',PYTHONPATH:'/synthetic/injection',OPENAI_API_KEY:'synthetic-secret'};
  const env=stableServiceEnvironment(selection,process.execPath,inherited,account);
  for(const key of ['RELAY_SERVICE_MODE','RELAY_PUBLIC_ORIGIN','RELAY_TRUSTED_PROXY_IPS','RELAY_MAX_ACCOUNTS','RELAY_CODEX_BIN','RELAY_HERMES_BIN','TONGZHOU_BACKUP_RECEIPTS_CONFIG','HTTPS_PROXY','NO_PROXY'])expect(env[key]).toBe(inherited[key as keyof typeof inherited]);
  for(const key of ['NODE_OPTIONS','PYTHONPATH','OPENAI_API_KEY'])expect(env[key]).toBeUndefined();
  expect(env).toMatchObject({HOME:account.homedir,RELAY_DATA_DIR:selection.dataDirectory,RELAY_TEST_MODE:'0',PORT:'4317'});
  for(const patch of [{RELAY_UNREVIEWED_SETTING:'synthetic'},{RELAY_TEST_MODE:'1'},{RELAY_DATA_DIR:'/cached/path'},{RELAY_BRIDGE_TOKEN:'synthetic'}])expect(()=>stableServiceEnvironment(selection,process.execPath,patch,account)).toThrow(stableServiceLeaseFailure);
});

it.skipIf(process.platform==='win32')('an earlier cached preview grants no launch after a guarded adoption; a held lease rechecks the marker',async()=>{
  const f=await fixture();
  // A real old compiled launcher can only have cached a legacy v1/v2 result.
  const legacy=JSON.parse(await readFile(f.selector,'utf8'));legacy.schemaVersion=2;delete legacy.minLaunchProtocol;await file(f.selector,JSON.stringify(legacy));
  const cached=await resolveStableService(f.root);
  expect(cached.sourceDirectory).toBe(f.source);
  const maintenance=await acquireStableServiceLease(f.root,{purpose:'adopt'}),marker=join(f.root,'.local/stable-service-handoff.json');
  await file(marker,JSON.stringify({format:'tongzhou-stable-service-handoff',schemaVersion:1,operationId:maintenance.lease.operationId,targetRoot:join(f.root,'target'),selectorHash:hash(await readFile(f.selector))}));
  await maintenance.release();const bytes=await readFile(f.lock).catch(()=>null);expect(bytes).toBeNull();
  await expect(acquireStableServiceLease(f.root,{purpose:'launch'})).rejects.toThrow(stableServiceLeaseFailure);
  expect(existsSync(join(f.data,'server.lock'))).toBe(false);
  await rm(marker);const launch=await acquireStableServiceLease(f.root,{purpose:'launch'});
  await file(marker,JSON.stringify({format:'tongzhou-stable-service-handoff',schemaVersion:1,operationId:randomUUID(),targetRoot:join(f.root,'target'),selectorHash:hash(await readFile(f.selector))}));
  await expect(resolveLeasedStableService(f.root,launch)).rejects.toThrow();await launch.release();
});

it.skipIf(process.platform==='win32').each(['live owner','unknown record','changed hash','live child','dirty WAL'] as const)('never clears a %s during explicit lease recovery',async reason=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:'launch'}),selection=await resolveLeasedStableService(f.root,lease);
  const value={...lease.lease,ownerPid:2147483647,...(['live child','dirty WAL'].includes(reason)?{phase:'running',childPid:reason==='live child'?process.pid:2147483646,selectionHash:hash(JSON.stringify(selection)),dataDirectory:f.data}:{})};
  await lease.release();
  const record=reason==='live owner'?{...value,ownerPid:process.pid}:reason==='unknown record'?{unknown:'synthetic ambiguous owner'}:value;
  await file(f.lock,JSON.stringify(record));if(reason==='dirty WAL')await file(join(f.data,'data/workbench.sqlite-wal'),'unclean synthetic WAL');
  const before=await readFile(f.lock);
  await expect(recoverStableServiceLease(f.root,value.leaseId,reason==='changed hash'?'f'.repeat(64):hash(before))).rejects.toThrow(stableServiceLeaseFailure);
  expect(await readFile(f.lock)).toEqual(before);
});

it.skipIf(process.platform==='win32')('exact stopped lease recovery removes only its receipt and does not repeat a launch',async()=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:'launch'}),value={...lease.lease,ownerPid:2147483647};await lease.release();
  await file(f.lock,JSON.stringify(value));const bytes=await readFile(f.lock),source=await readFile(join(f.data,'data/workbench.sqlite'));
  expect(await recoverStableServiceLease(f.root,value.leaseId,hash(bytes))).toEqual({state:'released',leaseId:value.leaseId});
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(source);
  expect(existsSync(join(f.data,'server.lock'))).toBe(false);
});

it.skipIf(process.platform!=='darwin')('the actual fixed-Node supervisor holds the lease until the synthetic server really exits',async()=>{
  const f=await fixture(),running=invoke(f.root);await ready(running);
  const status=await inspectStableServiceLease(f.root);expect(status).toMatchObject({state:'held',lease:{purpose:'launch',phase:'running',ownerPid:running.child.pid},childState:'present'});
  await expect(acquireStableServiceLease(f.root,{purpose:'adopt'})).rejects.toThrow();
  running.child.kill('SIGTERM');expect(await running.result).toMatchObject({code:0,err:''});
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});expect(existsSync(join(f.data,'server.lock'))).toBe(false);
});

it.skipIf(process.platform!=='darwin')('a foreground process-group SIGINT reaches the detached synthetic server exactly once',async()=>{
  const f=await fixture(),running=invoke(f.root);await ready(running);
  // invoke created this helper as a new process-group leader. Never signal the
  // test runner's group or a PID outside this synthetic fixture.
  process.kill(-running.child.pid!,'SIGINT');const result=await running.result;
  expect(result.code).toBe(0);expect(result.err).toBe('');expect(result.out.match(/synthetic-signal:1/g)).toHaveLength(1);expect(result.out).not.toContain('synthetic-signal:2');
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});

it.skipIf(process.platform!=='darwin')('private IPC go cannot run selected TS before the running receipt has reached disk',async()=>{
  const f=await fixture(),lease=await acquireStableServiceLease(f.root,{purpose:'launch'}),selection=await resolveLeasedStableService(f.root,lease);
  const child=spawn(process.execPath,[entry,'child','--root',f.root,'--lease',lease.lease.leaseId],
    {shell:false,stdio:['ignore','pipe','pipe','ipc'],env:stableServiceEnvironment(selection,process.execPath,{})});children.push(child);
  const finished=new Promise<number|null>(accept=>child.once('exit',code=>accept(code)));
  await lease.registerChild(child.pid!,selection);child.send({start:lease.lease.leaseId});
  expect(await finished).toBe(1);expect(existsSync(join(f.data,'server.lock'))).toBe(false);
  await lease.childExited();await lease.release();
  const source=await readFile(entry,'utf8'),runningAt=source.indexOf('await lease.running();await lease.assertOwned()'),goAt=source.indexOf('child.send({start:lease.lease.leaseId}');
  expect(runningAt).toBeGreaterThan(0);expect(goAt).toBeGreaterThan(runningAt);
});

it.skipIf(process.platform!=='darwin')('a synthetic startup failure retains unknown, while direct bootstrap cannot execute selected TS',async()=>{
  const f=await fixture("throw Error('synthetic startup failure');"),before=await readFile(join(f.data,'data/workbench.sqlite'));
  const failed=invoke(f.root);expect(await failed.result).toMatchObject({code:1});const state=await inspectStableServiceLease(f.root);expect(state).toMatchObject({state:'unknown',ownerState:'exited',childState:'exited'});
  const bootstrap=invoke(f.root,'child',['--lease',randomUUID()]);expect(await bootstrap.result).toMatchObject({code:1});
  expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(before);expect(existsSync(f.lock)).toBe(true);
  if(!('lease'in state))throw Error('missing unknown receipt');expect(await recoverStableServiceLease(f.root,state.lease.leaseId,state.leaseHash)).toMatchObject({state:'released'});
});

it.skipIf(process.platform!=='darwin').each(['server.lock','data/workbench.sqlite-wal'] as const)('zero exit with an uncleared synthetic %s retains unknown and refuses recovery',async relative=>{
  const body=`import {writeFile} from 'node:fs/promises';import {join} from 'node:path';await writeFile(join(process.env.RELAY_DATA_DIR,${JSON.stringify(relative)}),${JSON.stringify(relative==='server.lock'?JSON.stringify({pid:2147483647}):'synthetic unclean WAL')},{mode:0o600});`;
  const f=await fixture(body),before=await readFile(join(f.data,'data/workbench.sqlite')),failed=invoke(f.root);
  expect(await failed.result).toMatchObject({code:1});const state=await inspectStableServiceLease(f.root);expect(state).toMatchObject({state:'unknown',ownerState:'exited',childState:'exited'});
  if(!('lease'in state))throw Error('missing unknown receipt');await expect(recoverStableServiceLease(f.root,state.lease.leaseId,state.leaseHash)).rejects.toThrow();
  expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(before);expect(existsSync(join(f.data,relative))).toBe(true);
});

it.skipIf(process.platform!=='darwin')('a killed supervisor retains an unknown lease and refuses recovery while its exact synthetic child remains live',async()=>{
  const f=await fixture(),running=invoke(f.root);await ready(running);
  const held=await inspectStableServiceLease(f.root);if(!('lease'in held))throw Error('missing synthetic lease');
  const receipt=await readFile(f.lock);
  running.child.kill('SIGKILL');await running.result;
  const orphan=await inspectStableServiceLease(f.root);expect(orphan).toMatchObject({state:'unknown',ownerState:'exited',childState:'present'});
  await expect(recoverStableServiceLease(f.root,held.lease.leaseId,held.leaseHash)).rejects.toThrow();
  // This PID was created by this test's IPC-gated fixture; no daily process is inspected or signalled.
  process.kill(held.lease.childPid!,'SIGTERM');
  for(let attempt=0;attempt<100&&existsSync(join(f.data,'server.lock'));attempt++)await new Promise(accept=>setTimeout(accept,10));
  const stopped=await inspectStableServiceLease(f.root);if(!('lease'in stopped))throw Error('missing retained lease');
  // SIGTERM above deliberately ends this fixture. A present/zombie snapshot
  // can become ESRCH during the next await, so it cannot predict recovery's
  // later probe. The live-child refusal was verified before sending any stop.
  expect(existsSync(join(f.data,'server.lock'))).toBe(false);
  expect(stopped).toMatchObject({state:'unknown',ownerState:'exited',leaseHash:held.leaseHash});
  expect(await readFile(f.lock)).toEqual(receipt);
});
