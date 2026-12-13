import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import childProcess,{spawn,type ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,copyFile,lstat,mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {
  captureMacProcessQuiescenceBoundary,classifyMacProcessQuiescenceEvidence,observeMacProcessQuiescence,
  prepareMacSourceQuiescence,issueMacSourceQuiescencePermit,recoverMacSourceQuiescencePermit,assertMacSourceQuiescencePermit,
} from '../scripts/distribution/mac-process-quiescence.mjs';
import {createStableService,switchStableService} from '../scripts/resolve-stable-service.mjs';
import {acquireStableServiceLease,inspectStableServiceLease,recoverStableServiceMaintenanceLease,withStableServiceMaintenanceLease,type StableServiceLease} from '../scripts/stable-service-lease.mjs';
import {createStableServiceFence,recoverStableServiceFence,type StableServiceFenceDescriptor,type StableServiceFenceSpec} from '../scripts/distribution/stable-service-fence.mjs';
import {pathToFileURL} from 'node:url';

const expected={ownerUid:501,checkerPid:11,observerPid:12,rootCount:2,runtimeCount:1};
const processRecord=(pid:number,patch:Record<string,unknown>={})=>({pid,ppid:1,pgid:pid,uid:501,ruid:501,startSeconds:String(1000+pid),startMicros:123,
  kernelState:'live',identitySource:'libproc',metadataComplete:true,identityStable:true,fdComplete:true,rootHits:[],runtimeHits:[],fdRootHits:[],...patch});
function fixture() {
  const checker=processRecord(11,{runtimeHits:[0]}),observer=processRecord(12,{ppid:11});
  return {format:'tongzhou-mac-process-metadata',schemaVersion:2,...expected,samples:[0,1].map(()=>({enumerationComplete:true,processes:[structuredClone(checker),structuredClone(observer)]}))};
}
const classify=(evidence:unknown)=>classifyMacProcessQuiescenceEvidence(evidence,expected);
const zombieRecord=(pid:number,patch:Record<string,unknown>={})=>processRecord(pid,{kernelState:'zombie',identitySource:'sysctl-zombie',metadataComplete:false,fdComplete:false,...patch});
function add(value:ReturnType<typeof fixture>,p:ReturnType<typeof processRecord>){for(const sample of value.samples)sample.processes.push(structuredClone(p));return value;}

describe('metadata-only Mac process classification',()=>{
  it('permits only a complete reviewed observation and describes its coverage limitation',()=>{
    expect(classify(fixture())).toMatchObject({state:'permit',reason:'reviewed-processes-quiescent',scope:'reviewed-fixed-node-macos-launchers-only'});
    expect(classify(fixture()).limitation).toContain('Other interpreters');
  });
  it.each(['cwd/executable','open vnode'] as const)('blocks a protected process without any server.lock via %s',kind=>{
    const value=add(fixture(),processRecord(30,kind==='open vnode'?{fdRootHits:[1]}:{rootHits:[0]}));
    expect(classify(value)).toMatchObject({state:'blocked',counts:{protected:1}});
  });
  it('does not mistake the same fixed Node with an unrelated or orphan cwd for an idle system',()=>{
    expect(classify(add(fixture(),processRecord(30,{runtimeHits:[0]})))).toMatchObject({state:'unknown',reason:'unattributed-runtime-or-incomplete-metadata'});
  });
  it('counts the proven descendant of an old controller even after cwd/executable change',()=>{
    const value=add(add(fixture(),processRecord(30,{rootHits:[0]})),processRecord(31,{ppid:30}));
    expect(classify(value)).toMatchObject({state:'blocked',counts:{protected:2}});
  });
  it('does not generalize the checker exclusion to another fixed-Node process',()=>{
    const value=add(fixture(),processRecord(13,{ppid:11,runtimeHits:[0],rootHits:[0]}));
    expect(classify(value)).toMatchObject({state:'blocked'});
  });
  it.each([{uid:501,ruid:0},{uid:0,ruid:501}])('accepts an ordinary owner match through either UID or RUID: %j',owner=>{
    expect(classify(add(fixture(),processRecord(30,owner)))).toMatchObject({state:'permit'});
    expect(classify(add(fixture(),processRecord(30,{...owner,runtimeHits:[0]})))).toMatchObject({state:'unknown'});
  });
  it('does not accept a process matching neither owner, or weaken the checker/helper dual-owner identity',()=>{
    expect(classify(add(fixture(),processRecord(30,{uid:0,ruid:0})))).toMatchObject({state:'unknown'});
    for(const role of [0,1])for(const key of ['uid','ruid']){
      const evidence=fixture();for(const sample of evidence.samples)sample.processes[role][key as 'uid'|'ruid']=0;
      expect(classify(evidence)).toMatchObject({state:'unknown',reason:'observer-identity-unproven'});
    }
  });
  it.each([{uid:501,ruid:501},{uid:501,ruid:0},{uid:0,ruid:501}])('permits a two-sample kernel-confirmed zombie with honest unavailable vnode/FD metadata: %j',owner=>{
    expect(classify(add(fixture(),zombieRecord(30,owner)))).toMatchObject({state:'permit',counts:{ambiguous:0}});
  });
  it.each(['rootHits','fdRootHits'] as const)('keeps a zombie %s and its observed descendants positively blocked',hit=>{
    const value=add(add(fixture(),zombieRecord(30,{[hit]:[0]})),processRecord(31,{ppid:30}));
    expect(classify(value)).toMatchObject({state:'blocked',counts:{protected:2}});
  });
  it('does not let a proven zombie exempt its still-live fixed-runtime child',()=>{
    const value=add(add(fixture(),zombieRecord(30)),processRecord(31,{ppid:30,runtimeHits:[0]}));
    expect(classify(value)).toMatchObject({state:'unknown',counts:{ambiguous:1}});
  });
  it('keeps a still-live child FD hit blocked even when its parent is a proven zombie',()=>{
    const value=add(add(fixture(),zombieRecord(30)),processRecord(31,{ppid:30,runtimeHits:[0],fdRootHits:[0]}));
    expect(classify(value)).toMatchObject({state:'blocked',counts:{protected:1}});
  });
  it.each(['single sample','zero birth','unstable identity','forged complete metadata','forged complete FD','runtime hit','unowned','live libproc','unknown unavailable','zombie libproc','live sysctl','sleeping','stopped'] as const)('refuses a zombie exception for %s',reason=>{
    const value=add(fixture(),zombieRecord(30));
    for(const sample of value.samples){const p=sample.processes[2];
      if(reason==='zero birth')Object.assign(p,{startSeconds:'0',startMicros:0});
      if(reason==='unstable identity')p.identityStable=false;
      if(reason==='forged complete metadata')p.metadataComplete=true;
      if(reason==='forged complete FD')p.fdComplete=true;
      if(reason==='runtime hit')Object.assign(p,{runtimeHits:[0]});
      if(reason==='unowned')Object.assign(p,{uid:0,ruid:0});
      if(reason==='live libproc')Object.assign(p,{kernelState:'live',identitySource:'libproc'});
      if(reason==='unknown unavailable')Object.assign(p,{kernelState:'unknown',identitySource:'unavailable'});
      if(reason==='zombie libproc')p.identitySource='libproc';
      if(reason==='live sysctl')p.kernelState='live';
      if(reason==='sleeping')p.kernelState='sleeping';
      if(reason==='stopped')p.kernelState='stopped';
    }
    if(reason==='single sample')value.samples[1].processes.pop();
    expect(classify(value)).toMatchObject({state:'unknown'});
  });
  it.each(['pid','ppid','pgid','uid','ruid','startSeconds','startMicros','kernelState','identitySource'] as const)('requires the complete zombie identity to match both kernel samples: %s',key=>{
    const value=add(fixture(),zombieRecord(30)),p=value.samples[1].processes[2];
    if(key==='startSeconds')p.startSeconds='9999';
    else if(key==='kernelState')p.kernelState='unknown';
    else if(key==='identitySource')p.identitySource='unavailable';
    else (p[key] as number)++;
    expect(classify(value)).toMatchObject({state:'unknown'});
  });
  it('rejects old or unrecognized schemas, unknown identity sources and forged zombie self-roles',()=>{
    for(const schemaVersion of [1,3,'2'])expect(classify({...fixture(),schemaVersion})).toMatchObject({state:'unknown',reason:'invalid-observation'});
    expect(classify(add(fixture(),zombieRecord(30,{identitySource:'guessed-zombie'})))).toMatchObject({state:'unknown',reason:'invalid-observation'});
    for(const role of [0,1]){const value=fixture();for(const sample of value.samples)Object.assign(sample.processes[role],zombieRecord(role===0?11:12,{ppid:role===0?1:11}));
      expect(classify(value)).toMatchObject({state:'unknown',reason:'observer-identity-unproven'});}
  });
  it.each(['incomplete enumeration','missing cwd/executable','unstable identity','unreadable vnode metadata'] as const)('stays unknown for %s',kind=>{
    const value=fixture();
    if(kind==='incomplete enumeration')value.samples[0].enumerationComplete=false;
    else add(value,processRecord(30,{[kind==='missing cwd/executable'?'metadataComplete':kind==='unstable identity'?'identityStable':'fdComplete']:false}));
    expect(classify(value).state).toBe('unknown');
  });
  it('rejects reused PIDs and a changed checker start identity',()=>{
    const reused=add(fixture(),processRecord(30));reused.samples[1].processes[2].startSeconds='9999';
    expect(classify(reused)).toMatchObject({state:'unknown',reason:'process-identity-changed'});
    const checker=fixture();checker.samples[1].processes[0].startMicros++;
    expect(classify(checker)).toMatchObject({state:'unknown',reason:'observer-identity-unproven'});
  });
  it('refuses truncated, forged-role and malformed observations',()=>{
    const truncated=fixture();truncated.samples[1].processes.pop();
    expect(classify(truncated).state).toBe('unknown');
    const forged=fixture();for(const sample of forged.samples)sample.processes[1].ppid=99;
    expect(classify(forged).state).toBe('unknown');
    const invalid=add(fixture(),processRecord(30,{rootHits:[2]}));
    expect(classify(invalid)).toMatchObject({state:'unknown',reason:'invalid-observation'});
    expect(classify({...fixture(),args:['not allowed']})).toMatchObject({state:'unknown',reason:'invalid-observation'});
  });
  it('keeps the summary free of paths, command arguments and raw process listings',()=>{
    const result=classify(add(fixture(),processRecord(30,{rootHits:[0]})));
    expect(Object.keys(result).sort()).toEqual(['counts','limitation','reason','scope','state']);
  });
});

describe.runIf(process.platform==='darwin')('source-only authority with real lease/fence and explicitly mocked kernel samples',()=>{
  const areas:string[]=[],leases:StableServiceLease[]=[];
  let kernelState:'permit'|'blocked'|'unknown'='permit',observations=0,observeHook:(()=>Promise<void>)|undefined;
  const helperPath=resolve('scripts/distribution/mac/process-quiescence-helper.bin');
  const fixedHelper={helperPath,helperSha256:'0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe'};
  const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
  async function file(path:string,bytes:string){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o600});await chmod(path,0o600);}
  async function setup() {
    const projectRoot=resolve('.local/validation-c47-20261015/stable-fence',`permit-${randomUUID()}`),sourceRel='.local/stable-services/synthetic/source',dataRel='.local/daily-data/synthetic/data';areas.push(projectRoot);
    const source=join(projectRoot,sourceRel),sourceDataRoot=join(projectRoot,dataRel);
    for(const [path,body]of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}',
      'apps/server/src/main.ts':'export const synthetic=true;','apps/web/dist/index.html':'<main>Synthetic permit only</main>',
      'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};'}))await file(join(source,path),body);
    await file(join(projectRoot,'.local/data/workbench.sqlite'),'not an actual database');
    await file(join(sourceDataRoot,'data/workbench.sqlite'),'synthetic unopened original');
    await createStableService(projectRoot,sourceRel,'1'.repeat(40));
    const selector=join(projectRoot,'.local/stable-service.json');
    await switchStableService(projectRoot,sourceRel,'2'.repeat(40),dataRel,digest(await readFile(selector)));
    const operationId=randomUUID(),lease=await acquireStableServiceLease(projectRoot,{purpose:'adopt',operationId});leases.push(lease);
    const spec:StableServiceFenceSpec={projectRoot,protectedRoot:sourceDataRoot,operationId,targetRoot:null,purpose:'source-data'};
    const options={projectRoot,sourceDataRoot,operationId,lease,protectedRoots:[projectRoot,source,sourceDataRoot],runtimes:[process.execPath]};
    const expected={projectRoot,sourceDataRoot,operationId,lease};return {projectRoot,sourceDataRoot,source,lease,spec,options,expected};
  }
  async function recoveredSetup() {
    const f=await setup();await f.lease.release();
    // This process only acquires a synthetic maintenance lease and directory
    // fence, then exits normally. No source main, Agent or database is opened.
    const program=`import {acquireStableServiceLease} from ${JSON.stringify(pathToFileURL(resolve('scripts/stable-service-lease.mjs')).href)};import {createStableServiceFence} from ${JSON.stringify(pathToFileURL(resolve('scripts/distribution/stable-service-fence.mjs')).href)};const spec=${JSON.stringify(f.spec)};const lease=await acquireStableServiceLease(spec.projectRoot,{purpose:'adopt',operationId:spec.operationId});const fence=await createStableServiceFence(spec,lease);process.stdout.write(JSON.stringify(fence.descriptor));`;
    const child=spawn(process.execPath,['--input-type=module','-e',program],{shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'}});
    let output='',error='';child.stdout.on('data',b=>output+=String(b));child.stderr.on('data',b=>error+=String(b));
    const code=await new Promise<number|null>((accept,reject)=>{child.once('error',reject);child.once('close',accept);});expect(code).toBe(0);expect(error).toBe('');
    const descriptor=JSON.parse(output) as StableServiceFenceDescriptor,status=await inspectStableServiceLease(f.projectRoot);
    if(!('lease'in status)||status.state!=='unknown'||status.ownerState!=='exited')throw Error('Synthetic old owner did not exit');
    const lease=await recoverStableServiceMaintenanceLease(f.projectRoot,{leaseId:status.lease.leaseId,expectedLeaseHash:status.leaseHash,operationId:f.options.operationId});leases.push(lease);
    const fence=await recoverStableServiceFence(f.spec,descriptor,lease);if(fence.state!=='held')throw Error('Synthetic fence was unexpectedly retired');
    const options={...f.options,lease,fenceCapability:fence.capability,fenceSpec:f.spec};
    return {...f,lease,fence,descriptor,options,expected:{...f.expected,lease}};
  }
  function mockKernel() {
    kernelState='permit';observations=0;observeHook=undefined;
    vi.spyOn(childProcess,'spawn').mockImplementation(((path:string,args:string[])=>{
      if(path!==helperPath)throw Error('Only the pinned native observer is mocked in these logical authority tests');
      const observer=new EventEmitter() as ChildProcess;Object.assign(observer,{pid:2147000000,stdout:new EventEmitter(),stderr:new EventEmitter()});observations++;
      const expectation={ownerUid:process.getuid!(),checkerPid:process.pid,observerPid:observer.pid!,rootCount:args.filter(value=>value==='--root').length,runtimeCount:args.filter(value=>value==='--runtime').length};
      const record=(id:number,extra:Record<string,unknown>={})=>({...processRecord(id),uid:expectation.ownerUid,ruid:expectation.ownerUid,...extra});
      const checker=record(process.pid,{runtimeHits:[0]}),helper=record(observer.pid!,{ppid:process.pid});
      const sample=()=>({enumerationComplete:true,processes:[checker,helper,...(kernelState==='blocked'?[record(30,{rootHits:[0]})]:kernelState==='unknown'?[record(30,{runtimeHits:[0]})]:[])]});
      const evidence={format:'tongzhou-mac-process-metadata',schemaVersion:2,...expectation,samples:[sample(),sample()]};
      queueMicrotask(()=>{void(async()=>{await observeHook?.();observer.stdout!.emit('data',Buffer.from(JSON.stringify(evidence)));observer.emit('close',0,null);})().catch(error=>observer.emit('error',error));});return observer;
    }) as typeof spawn);syncBuiltinESMExports();
  }
  afterEach(async()=>{
    vi.restoreAllMocks();syncBuiltinESMExports();
    for(const lease of leases.splice(0))if(await lease.assertOwned().then(()=>true,()=>false))await lease.release();
    for(const root of areas.splice(0))await rm(root,{recursive:true,force:true});
  });
  it('requires real pre-fence preparation, a genuine source-only fence and fresh observations on every use',async()=>{
    const f=await setup();mockKernel();const boundary=await prepareMacSourceQuiescence(f.options),fence=await createStableServiceFence(f.spec,f.lease);
    const permit=await issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease});
    expect(observations).toBe(2);await assertMacSourceQuiescencePermit(permit,f.expected);await assertMacSourceQuiescencePermit(permit,f.expected);expect(observations).toBe(4);
    await expect(issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease})).rejects.toMatchObject({reason:'prepared-boundary-unavailable'});
    await expect(assertMacSourceQuiescencePermit(JSON.parse(JSON.stringify(permit)),f.expected)).rejects.toMatchObject({reason:'permit-unavailable-or-mismatched'});
    await expect(assertMacSourceQuiescencePermit(permit,{...f.expected,lease:{...f.lease}})).rejects.toThrow();
    await expect(assertMacSourceQuiescencePermit(permit,{...f.expected,operationId:randomUUID()})).rejects.toThrow();
    expect(observations).toBe(4);expect(await readFile(join(f.sourceDataRoot,'data/workbench.sqlite'),'utf8')).toBe('synthetic unopened original');
  });
  it('rechecks the real permit inside the same exclusive maintenance scope without releasing its lease',async()=>{
    const f=await setup();mockKernel();const boundary=await prepareMacSourceQuiescence(f.options),fence=await createStableServiceFence(f.spec,f.lease);
    const permit=await issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease});
    await withStableServiceMaintenanceLease(f.projectRoot,f.lease,f.options.operationId,async assertOwned=>{
      await assertOwned();await assertMacSourceQuiescencePermit(permit,f.expected);
      await expect(f.lease.release()).rejects.toThrow();
      await assertMacSourceQuiescencePermit(permit,f.expected);await assertOwned();
    });
    expect(observations).toBe(4);await f.lease.assertOwned();
  });
  it('cannot turn a genuine diagnostic boundary, a receipt or copied lease methods into authority',async()=>{
    const f=await setup();mockKernel();
    const diagnostic=await captureMacProcessQuiescenceBoundary({protectedRoots:f.options.protectedRoots,runtimes:f.options.runtimes}),fence=await createStableServiceFence(f.spec,f.lease);
    for(const boundary of [diagnostic,JSON.parse(JSON.stringify(diagnostic)),fence.descriptor])
      await expect(issueMacSourceQuiescencePermit({boundary:boundary as typeof diagnostic,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease})).rejects.toMatchObject({reason:'prepared-boundary-unavailable'});
    await expect(prepareMacSourceQuiescence({...f.options,lease:{...f.lease}})).rejects.toThrow();expect(observations).toBe(0);
  });
  it('refuses existing/recovered fences and incomplete protected-root scope before collecting any samples',async()=>{
    const f=await setup();mockKernel();
    await expect(prepareMacSourceQuiescence({...f.options,protectedRoots:[f.sourceDataRoot]})).rejects.toMatchObject({reason:'source-boundary-incomplete'});
    await createStableServiceFence(f.spec,f.lease);
    await expect(prepareMacSourceQuiescence(f.options)).rejects.toMatchObject({reason:'source-fence-already-present'});expect(observations).toBe(0);
  });
  it('rejects caller-self-hashed helper programs even though diagnostic APIs allow arbitrary expected hashes',async()=>{
    const f=await setup();mockKernel();const arbitrary=join(f.projectRoot,'arbitrary-helper');await file(arbitrary,'not a trusted native executable');await chmod(arbitrary,0o700);
    await expect(prepareMacSourceQuiescence({...f.options,helper:{helperPath:arbitrary,helperSha256:digest(await readFile(arbitrary))}})).rejects.toMatchObject({reason:'helper-unverified'});expect(observations).toBe(0);
    expect((await lstat(helperPath)).size).toBe(67664);expect(digest(await readFile(helperPath))).toBe(fixedHelper.helperSha256);
  });
  it.each(['blocked','unknown'] as const)('refuses %s before fencing and cannot reuse an uncertain post-fence issue attempt',async state=>{
    const f=await setup();mockKernel();kernelState=state;
    await expect(prepareMacSourceQuiescence(f.options)).rejects.toMatchObject({code:'ERR_MAC_SOURCE_QUIESCENCE'});
    await expect(lstat(join(f.sourceDataRoot,'server.lock'))).rejects.toMatchObject({code:'ENOENT'});
    kernelState='permit';const boundary=await prepareMacSourceQuiescence(f.options),fence=await createStableServiceFence(f.spec,f.lease);kernelState=state;
    await expect(issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease})).rejects.toMatchObject({code:'ERR_MAC_SOURCE_QUIESCENCE'});
    const calls=observations;kernelState='permit';await expect(issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease})).rejects.toMatchObject({reason:'prepared-boundary-unavailable'});expect(observations).toBe(calls);
  });
  it('requires the exact genuine fence capability; a descriptor or copied object is never sufficient',async()=>{
    const f=await setup();mockKernel();const boundary=await prepareMacSourceQuiescence(f.options),fence=await createStableServiceFence(f.spec,f.lease);
    await expect(issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.descriptor as never,fenceSpec:f.spec,lease:f.lease})).rejects.toThrow();expect(observations).toBe(1);
  });
  it('does not transfer a pre-fence observation to a different selector even when the data directory is unchanged',async()=>{
    const f=await setup();mockKernel();const boundary=await prepareMacSourceQuiescence(f.options),selector=join(f.projectRoot,'.local/stable-service.json');
    const record=JSON.parse(await readFile(selector,'utf8'));record.sourceRef='3'.repeat(40);await file(selector,JSON.stringify(record));
    const fence=await createStableServiceFence(f.spec,f.lease);
    await expect(issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease})).rejects.toMatchObject({reason:'source-selection-changed'});expect(observations).toBe(1);
  });
  it.each(['blocked','unknown'] as const)('invalidates the permit after a fresh %s read rather than retrying with old evidence',async state=>{
    const f=await setup();mockKernel();const boundary=await prepareMacSourceQuiescence(f.options),fence=await createStableServiceFence(f.spec,f.lease);
    const permit=await issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease});kernelState=state;
    await expect(assertMacSourceQuiescencePermit(permit,f.expected)).rejects.toMatchObject({code:'ERR_MAC_SOURCE_QUIESCENCE'});
    const calls=observations;kernelState='permit';await expect(assertMacSourceQuiescencePermit(permit,f.expected)).rejects.toMatchObject({reason:'permit-unavailable-or-mismatched'});expect(observations).toBe(calls);
    expect((await lstat(join(f.sourceDataRoot,'server.lock'))).isDirectory()).toBe(true);
  });
  it('refuses replaced roots and a released lease without relying on an old permit result',async()=>{
    const f=await setup();mockKernel();const boundary=await prepareMacSourceQuiescence(f.options),fence=await createStableServiceFence(f.spec,f.lease);
    const permit=await issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec:f.spec,lease:f.lease});
    await chmod(f.sourceDataRoot,0o500);await expect(assertMacSourceQuiescencePermit(permit,f.expected)).rejects.toThrow();
    await chmod(f.sourceDataRoot,0o700);await f.lease.release();await expect(assertMacSourceQuiescencePermit(permit,f.expected)).rejects.toThrow();
  });
  it('issues a new full live permit from an actual cross-process adopt handoff and recovered source-only fence',async()=>{
    const f=await recoveredSetup(),database=await readFile(join(f.sourceDataRoot,'data/workbench.sqlite'));mockKernel();
    const permit=await recoverMacSourceQuiescencePermit(f.options);expect(observations).toBe(1);
    await withStableServiceMaintenanceLease(f.projectRoot,f.lease,f.options.operationId,async()=>{await assertMacSourceQuiescencePermit(permit,f.expected);await expect(f.lease.release()).rejects.toThrow();});
    expect(observations).toBe(2);expect(await readFile(join(f.sourceDataRoot,'data/workbench.sqlite'))).toEqual(database);
    expect(f.fence.descriptor.receipt).toEqual(f.descriptor.receipt);expect(f.fence.descriptor.holder).toMatchObject({leaseId:f.lease.lease.leaseId,leaseHash:f.lease.leaseHash,ownerPid:process.pid});
    await expect(assertMacSourceQuiescencePermit(JSON.parse(JSON.stringify(permit)),f.expected)).rejects.toThrow();
    await expect(recoverMacSourceQuiescencePermit(f.options)).rejects.toMatchObject({reason:'recovered-capability-unavailable'});expect(observations).toBe(2);
  });
  it('never treats an ordinary newly created source fence as a recovered capability',async()=>{
    const f=await setup(),fence=await createStableServiceFence(f.spec,f.lease);mockKernel();
    await expect(recoverMacSourceQuiescencePermit({...f.options,fenceCapability:fence.capability,fenceSpec:f.spec})).rejects.toMatchObject({reason:'recovered-fence-required'});expect(observations).toBe(0);
  });
  it.each(['copied lease','JSON capability','wrong operation','wrong root','incomplete roots','self-hashed helper','changed selector','replaced fence','changed holder','released lease'] as const)('refuses %s before issuing any recovered source permit',async reason=>{
    const f=await recoveredSetup(),options={...f.options};mockKernel();
    if(reason==='copied lease')options.lease={...f.lease};
    if(reason==='JSON capability')options.fenceCapability=f.fence.descriptor as never;
    if(reason==='wrong operation'){options.operationId=randomUUID();options.fenceSpec={...f.spec,operationId:options.operationId};}
    if(reason==='wrong root'){options.projectRoot=f.sourceDataRoot;options.fenceSpec={...f.spec,projectRoot:options.projectRoot};}
    if(reason==='incomplete roots')options.protectedRoots=[f.sourceDataRoot];
    if(reason==='self-hashed helper'){const path=join(f.projectRoot,'arbitrary-helper');await file(path,'synthetic untrusted helper');await chmod(path,0o700);Object.assign(options,{helper:{helperPath:path,helperSha256:digest(await readFile(path))}});}
    if(reason==='changed selector'){const path=join(f.projectRoot,'.local/stable-service.json'),record=JSON.parse(await readFile(path,'utf8'));record.sourceRef='f'.repeat(40);await file(path,JSON.stringify(record));}
    if(reason==='replaced fence'){await rename(join(f.sourceDataRoot,'server.lock'),join(f.sourceDataRoot,'old-fence'));await mkdir(join(f.sourceDataRoot,'server.lock'),{mode:0o700});}
    if(reason==='changed holder'){const path=join(f.sourceDataRoot,'server.lock/holder.json');await writeFile(path,Buffer.concat([await readFile(path),Buffer.from('\n')]));}
    if(reason==='released lease')await f.lease.release();
    await expect(recoverMacSourceQuiescencePermit(options)).rejects.toThrow();expect(observations).toBe(0);
    expect(await readFile(join(f.sourceDataRoot,'data/workbench.sqlite'),'utf8')).toBe('synthetic unopened original');
  });
  it.each(['blocked','unknown'] as const)('a fresh recovered %s observation consumes that capability attempt without minting or retrying a permit',async state=>{
    const f=await recoveredSetup();mockKernel();kernelState=state;
    await expect(recoverMacSourceQuiescencePermit(f.options)).rejects.toMatchObject({code:'ERR_MAC_SOURCE_QUIESCENCE'});expect(observations).toBe(1);
    kernelState='permit';await expect(recoverMacSourceQuiescencePermit(f.options)).rejects.toMatchObject({reason:'recovered-capability-unavailable'});expect(observations).toBe(1);
  });
  it.each(['selector','fence','lease','root'] as const)('fresh recovered census cannot issue after its %s changes during the observation',async changed=>{
    const f=await recoveredSetup();mockKernel();
    observeHook=async()=>{
      if(changed==='selector'){const path=join(f.projectRoot,'.local/stable-service.json'),record=JSON.parse(await readFile(path,'utf8'));record.sourceRef='e'.repeat(40);await file(path,JSON.stringify(record));}
      if(changed==='fence'){await rename(join(f.sourceDataRoot,'server.lock'),join(f.sourceDataRoot,'unknown-old-lock'));await mkdir(join(f.sourceDataRoot,'server.lock'),{mode:0o700});}
      if(changed==='lease')await f.lease.release();
      if(changed==='root'){await rename(f.sourceDataRoot,f.sourceDataRoot+'-old');await mkdir(f.sourceDataRoot,{mode:0o700});await rename(join(f.sourceDataRoot+'-old','server.lock'),join(f.sourceDataRoot,'server.lock'));}
    };
    await expect(recoverMacSourceQuiescencePermit(f.options)).rejects.toThrow();expect(observations).toBe(1);
  });
  it('rejects concurrent recovered issue calls before they can share a boundary or repeat the native observation',async()=>{
    const f=await recoveredSetup();mockKernel();let arrived!:()=>void,resume!:()=>void;
    const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);observeHook=async()=>{arrived();await gate;};
    const issuing=recoverMacSourceQuiescencePermit(f.options);await paused;
    await expect(recoverMacSourceQuiescencePermit(f.options)).rejects.toMatchObject({reason:'recovered-capability-unavailable'});expect(observations).toBe(1);
    resume();const permit=await issuing;observeHook=undefined;await assertMacSourceQuiescencePermit(permit,f.expected);expect(observations).toBe(2);
  });
  it.each(['blocked','unknown'] as const)('a recovered permit is permanently invalidated by a subsequent fresh %s observation',async state=>{
    const f=await recoveredSetup();mockKernel();const permit=await recoverMacSourceQuiescencePermit(f.options);kernelState=state;
    await expect(assertMacSourceQuiescencePermit(permit,f.expected)).rejects.toMatchObject({code:'ERR_MAC_SOURCE_QUIESCENCE'});const calls=observations;
    kernelState='permit';await expect(assertMacSourceQuiescencePermit(permit,f.expected)).rejects.toMatchObject({reason:'permit-unavailable-or-mismatched'});expect(observations).toBe(calls);
  });
});

describe.runIf(process.platform==='darwin')('actual Apple libproc helper with synthetic processes only',()=>{
  const base=resolve('.local/validation-c47-20261015/stable-fence',`native-${randomUUID()}`);
  const helper=join(base,'process-quiescence'),zombieWaiter=join(base,'synthetic-zombie-waiter'),children=new Set<ChildProcess>(),started:number[]=[],exited:number[]=[];let helperSha256='';
  const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
  async function run(command:string,args:string[]) {
    return new Promise<{code:number|null;out:string;err:string}>((accept,reject)=>{
      const child=spawn(command,args,{shell:false,cwd:base,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'C'}});
      let out='',err='';child.stdout.on('data',bytes=>out+=bytes.toString());child.stderr.on('data',bytes=>err+=bytes.toString());
      child.once('error',reject);child.once('close',code=>accept({code,out,err}));
    });
  }
  async function synthetic(cwd:string,openedFile?:string) {
    const code=`const fs=require('node:fs');const fd=process.argv[1]?fs.openSync(process.argv[1],'r'):null;process.send({ready:true});process.on('message',value=>{if(value==='finish'){if(fd!==null)fs.closeSync(fd);process.exit(0);}});`;
    const child=spawn(process.execPath,['-e',code,...(openedFile?[openedFile]:[])],{cwd,shell:false,stdio:['ignore','ignore','pipe','ipc'],env:{PATH:dirname(process.execPath),LANG:'C'}});
    children.add(child);if(child.pid)started.push(child.pid);let stderr='';child.stderr!.on('data',bytes=>stderr+=String(bytes));
    await new Promise<void>((accept,reject)=>{const timer=setTimeout(()=>reject(Error('Synthetic child did not become ready; no retry or signal')),5000);child.once('message',value=>{clearTimeout(timer);value&&typeof value==='object'&&'ready' in value?accept():reject(Error('Invalid synthetic ready'));});child.once('error',reject);child.once('exit',()=>{clearTimeout(timer);reject(Error(`Synthetic child exited before ready: ${stderr.slice(0,200)}`));});});
    return child;
  }
  async function finish(child:ChildProcess) {
    if(child.exitCode!==null||child.signalCode!==null){expect(child.exitCode).toBe(0);expect(child.signalCode).toBeNull();if(child.pid)exited.push(child.pid);children.delete(child);return;}
    const closed=new Promise<void>((accept,reject)=>{const timer=setTimeout(()=>reject(Error('Synthetic child finish unverified; no signal or retry')),5000);child.once('close',(code,signal)=>{clearTimeout(timer);code===0&&!signal?accept():reject(Error('Synthetic child did not exit normally'));});});
    child.send!('finish');await closed;if(child.pid)exited.push(child.pid);children.delete(child);
  }
  async function area(name:string){const path=join(base,name);await mkdir(path,{mode:0o700});return path;}
  beforeAll(async()=>{
    await mkdir(base,{recursive:true,mode:0o700});await chmod(base,0o700);
    const compiled=await run('/usr/bin/clang',['-std=c11','-Wall','-Wextra','-Werror','-O2','-mmacosx-version-min=13.5',resolve('scripts/distribution/mac/process-quiescence.c'),'-lproc','-o',helper]);
    await writeFile(join(base,'compile.log'),compiled.err,{mode:0o600});expect(compiled.code,compiled.err).toBe(0);
    await chmod(helper,0o700);helperSha256=sha(await readFile(helper));
    // This owned parent deliberately leaves only its own already-exited child
    // waitable while the observer samples it, then normally waitpid()s it on
    // stdin completion/EOF. No signal, server or other user's PID is touched.
    const waiterSource=join(base,'synthetic-zombie-waiter.c');
    await writeFile(waiterSource,`#include <sys/types.h>
#include <sys/sysctl.h>
#include <sys/proc.h>
#include <sys/wait.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
int main(void){pid_t child=fork();if(child<0)return 71;if(!child)_exit(17);int ready=0;
for(int i=0;i<3000;i++){int mib[4]={CTL_KERN,KERN_PROC,KERN_PROC_PID,child};struct kinfo_proc info;memset(&info,0,sizeof(info));size_t size=sizeof(info);
if(!sysctl(mib,4,&info,&size,NULL,0)&&size==sizeof(info)&&info.kp_proc.p_pid==child&&info.kp_proc.p_stat==SZOMB){ready=1;break;}struct timespec delay={0,1000000};nanosleep(&delay,NULL);}
if(ready){printf("{\\"pid\\":%d,\\"ready\\":true}\\n",child);fflush(stdout);(void)getchar();}
int status=0;if(waitpid(child,&status,0)!=child||!WIFEXITED(status)||WEXITSTATUS(status)!=17)return 72;return ready?0:73;}
`,{mode:0o600});
    const waiterCompiled=await run('/usr/bin/clang',['-std=c11','-Wall','-Wextra','-Werror','-O2',waiterSource,'-o',zombieWaiter]);
    expect(waiterCompiled.code,waiterCompiled.err).toBe(0);await chmod(zombieWaiter,0o700);
    await writeFile(join(base,'intent.safe.json'),JSON.stringify({format:'synthetic-mac-process-observer-validation',helperSha256,modelCalls:0,dailyMutations:0,credentialsRead:0,signalsSent:0,primarySdkHeaders:['/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/include/libproc.h','/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/include/sys/proc_info.h']}),{mode:0o600});
  },20000);
  afterAll(async()=>{
    for(const child of children)await finish(child);
    await writeFile(join(base,'result.safe.json'),JSON.stringify({helperBytes:(await lstat(helper)).size,helperSha256,syntheticPids:started,normalExitedPids:exited,activeSyntheticChildren:children.size,modelCalls:0,dailyMutations:0,signalsSent:0,credentialsRead:0}),{mode:0o600});
  });
  it('finds a live synthetic old main with no lock and never stops it',async()=>{
    const root=await area('中文 文稿 source'),child=await synthetic(root);
    try{
      const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
      const observed=await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256});
      expect(observed).toMatchObject({state:'blocked',reason:'protected-process-observed'});expect(child.exitCode).toBeNull();
      await writeFile(join(base,'missing-lock.safe.json'),JSON.stringify({...observed,modelCalls:0,signalsSent:0}),{mode:0o600});
    }finally{await finish(child);}
  });
  it('collects an actual waitable zombie as sysctl-only incomplete metadata and normally reaps only that owned child',async()=>{
    const root=await area('synthetic-zombie-unused-root'),parent=spawn(zombieWaiter,[],{shell:false,cwd:base,stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'C'}});
    if(parent.pid)started.push(parent.pid);let out='',err='',zombiePid:number|undefined;
    parent.stdout.on('data',bytes=>out+=String(bytes));parent.stderr.on('data',bytes=>err+=String(bytes));
    const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((accept,reject)=>{parent.once('error',reject);parent.once('close',(code,signal)=>accept({code,signal}));});
    try {
      const ready=await new Promise<{pid:number;ready:boolean}>((accept,reject)=>{
        const timer=setTimeout(()=>reject(Error('Owned zombie fixture did not reach kernel-confirmed SZOMB')),5000);
        const parse=()=>{if(!out.includes('\n'))return;clearTimeout(timer);try{accept(JSON.parse(out.trim()));}catch(error){reject(error);}};
        parent.stdout.on('data',parse);void closed.then(()=>{clearTimeout(timer);reject(Error('Owned zombie parent exited before observation: '+err.slice(0,200)));},reject);parse();
      });
      expect(ready.ready).toBe(true);expect(ready.pid).toBeGreaterThan(0);zombiePid=ready.pid;started.push(zombiePid);
      const r=await lstat(root,{bigint:true}),n=await lstat(process.execPath,{bigint:true});
      const raw=await run(helper,['--root',root,String(r.dev),String(r.ino),'--runtime',process.execPath,String(n.dev),String(n.ino)]);expect(raw.code,raw.err).toBe(0);
      const evidence=JSON.parse(raw.out);expect(evidence.schemaVersion).toBe(2);
      const records=evidence.samples.map((sample:any)=>sample.processes.find((record:any)=>record.pid===zombiePid));
      for(const record of records)expect(record).toMatchObject({pid:zombiePid,ppid:parent.pid,kernelState:'zombie',identitySource:'sysctl-zombie',identityStable:true,metadataComplete:false,fdComplete:false,rootHits:[],runtimeHits:[],fdRootHits:[]});
      expect(records[0]).toEqual(records[1]);expect(records[0].startSeconds).not.toBe('0');
      // Only this test-owned kernel identity is merged into a pure fixture.
      // The live machine's other processes are not filtered into a real permit.
      const sampled=fixture();sampled.ownerUid=evidence.ownerUid;
      for(let index=0;index<2;index++){
        for(const role of sampled.samples[index].processes)Object.assign(role,{uid:evidence.ownerUid,ruid:evidence.ownerUid});
        sampled.samples[index].processes.push(records[index]);
      }
      expect(classifyMacProcessQuiescenceEvidence(sampled,{...expected,ownerUid:evidence.ownerUid})).toMatchObject({state:'permit',counts:{ambiguous:0}});
    }finally{
      parent.stdin.end('reap\n');expect(await closed).toEqual({code:0,signal:null});if(parent.pid)exited.push(parent.pid);if(zombiePid)exited.push(zombiePid);
    }
  },10000);
  it('uses the captured cwd inode when a synthetic directory fence renames the source',async()=>{
    const root=await area('before-fence'),moved=join(base,'after-fence'),child=await synthetic(root);
    try{
      const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
      await rename(root,moved);
      expect(await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256})).toMatchObject({state:'blocked'});
    }finally{await finish(child);}
  });
  it('detects the exact protected file vnode even when the synthetic runtime cwd is elsewhere',async()=>{
    const root=await area('protected-data'),outside=await area('outside-data'),file=join(root,'workbench.sqlite');await writeFile(file,'synthetic public bytes',{mode:0o600});
    const child=await synthetic(outside,file);
    try{
      const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
      expect(await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256})).toMatchObject({state:'blocked'});
    }finally{await finish(child);}
  });
  it('keeps an unrelated same-runtime synthetic process unknown rather than guessing its script',async()=>{
    const root=await area('unused-protected-root'),outside=await area('unattributed-runtime-cwd'),child=await synthetic(outside);
    try {
      const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
      expect(await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256})).toMatchObject({state:'unknown',reason:'unattributed-runtime-or-incomplete-metadata'});
    }finally{await finish(child);}
  });
  it('never permits an empty protected root that disappeared, was replaced, or changed permissions',async()=>{
    const root=await area('empty-root-identity'),moved=join(base,'empty-root-retained');
    const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
    await rename(root,moved);
    expect(await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256})).toMatchObject({state:'unknown',reason:'root-identity-changed'});
    await mkdir(root,{mode:0o700});
    expect(await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256})).toMatchObject({state:'unknown',reason:'root-identity-changed'});
    const current=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});await chmod(root,0o500);
    expect(await observeMacProcessQuiescence(current,{helperPath:helper,helperSha256})).toMatchObject({state:'unknown',reason:'root-identity-changed'});
  });
  it('does not output cwd/argv/environment or accept a serialized boundary',async()=>{
    const root=await area('private-path-must-not-appear'),r=await lstat(root,{bigint:true}),n=await lstat(process.execPath,{bigint:true});
    const raw=await run(helper,['--root',root,String(r.dev),String(r.ino),'--runtime',process.execPath,String(n.dev),String(n.ino)]);
    expect(raw.code).toBe(0);expect(raw.out).not.toContain(root);expect(raw.out).not.toContain(process.execPath);expect(raw.out).not.toMatch(/"(?:cwd|argv|environment|executable|path)"/);
    const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
    expect(await observeMacProcessQuiescence(JSON.parse(JSON.stringify(boundary)),{helperPath:helper,helperSha256})).toMatchObject({state:'unknown',reason:'boundary-unavailable'});
  });
  it('requires the exact precompiled helper bytes and does not run an unpinned helper',async()=>{
    const root=await area('wrong-helper-root'),copy=join(base,'helper-wrong-pin');await copyFile(helper,copy);await chmod(copy,0o700);
    const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[process.execPath]});
    expect(await observeMacProcessQuiescence(boundary,{helperPath:copy,helperSha256:'0'.repeat(64)})).toMatchObject({state:'unknown',reason:'helper-or-runtime-unverified'});
  });
  it('refuses a registered runtime file identity change before spawning its observer',async()=>{
    const root=await area('runtime-change-root'),runtime=join(base,'synthetic-extra-runtime');await copyFile(helper,runtime);await chmod(runtime,0o700);
    const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[root],runtimes:[runtime,process.execPath]});
    await writeFile(runtime,'changed synthetic public runtime',{flag:'a'});
    expect(await observeMacProcessQuiescence(boundary,{helperPath:helper,helperSha256})).toMatchObject({state:'unknown',reason:'runtime-identity-changed'});
  });
});
