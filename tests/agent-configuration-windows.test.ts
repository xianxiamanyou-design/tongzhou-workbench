/** Real private metadata files plus a deliberately simulated Windows protocol.
 * No NTFS write, vendor program, model or product-dispatch approval is claimed. */
import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest';
import * as fs from 'node:fs';
import {join,win32} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {createWindowsConfigurationOperations,type WindowsConfigurationGoal} from '../apps/server/src/agent-config-windows.mjs';
const standalone=vi.hoisted(()=>({prepare:vi.fn(),client:vi.fn()}));
vi.mock('../packages/local-files/src/windows-preservation.mjs',async original=>({
 ...await original<typeof import('../packages/local-files/src/windows-preservation.mjs')>(),
 prepareWindowsPreservationComponents:standalone.prepare,createWindowsPreservationClient:standalone.client,
}));
import {createWindowsConfigurationBackend,createStandaloneWindowsConfigurationBackend,assertWindowsConfigurationBackend,type ConfigurationJournalHooks} from '../apps/server/src/agent-config-windows-backend.mjs';
import {windowsPreservationComponentDirectory} from '../packages/local-files/src/windows-preservation.mjs';
import {WindowsPreservationError,type WindowsFileIdentity,type WindowsPreservationReceipt,type WindowsPreservationRequest,type WindowsPreservationResult,type WindowsPreservationVerification,type WindowsPreservationRecoveryContext} from '../packages/local-files/src/windows-preservation.mjs';

const folders:string[]=[];
beforeEach(()=>{standalone.prepare.mockReset();standalone.client.mockReset();});
afterEach(()=>{for(const p of folders.splice(0))fs.rmSync(p,{recursive:true,force:true});});
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const old='model="SYNTHETIC-PRIVATE-KEEP"\r\n',next=old+'# SYNTHETIC-TONGZHOU-ENTRY\r\n',acl=sha('SYNTHETIC-NTFS-ACL');
const parent={dev:'123',ino:'18446744073709551001'},basename='config.toml';
const file=(content:string,ino:string):WindowsFileIdentity=>({dev:parent.dev,ino,bytes:Buffer.byteLength(content),sha256:sha(content),aclSha256:acl,ownerSid:'S-1-5-21-1-2-3-1001',groupSid:'S-1-5-21-1-2-3-513',readOnly:false,encrypted:false});
const before=file(old,'456'),after=file(next,'457'),restored=file(old,'458');
const durability='file-flushed-directory-durability-unverified' as const;
describe('standalone Windows candidate wiring (simulated component authority)',()=>{
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
 const options=()=>({configPath:"D:\\本人 中文 '配置\\config.toml",journalRoot:"E:\\同舟 私有记录",scope:{clientId:'5004ba1f-b104-41ab-9fa8-ec94ece564fb',target:'codex',entryName:'tongzhou_0123456789abcdef'},privacyCheck:vi.fn(async()=>{})});
 async function open(extra:Record<string,unknown>={},platform='win32'){
  Object.defineProperty(process,'platform',{...descriptor,value:platform});
  try{return await createStandaloneWindowsConfigurationBackend({...options(),...extra} as any);}
  finally{Object.defineProperty(process,'platform',descriptor);}
 }
 it('waits for exact private component preparation and returns the original branded binding',async()=>{
  const o=options(),directory=windowsPreservationComponentDirectory(o.journalRoot);let release!:()=>void;
  standalone.prepare.mockImplementation(async()=>{await new Promise<void>(resolve=>{release=resolve;});return {directory,state:'prepared',compiled:false,dispatchValidated:false};});
  const execute=vi.fn();standalone.client.mockReturnValue({execute});
  const promise=open({...o,prepareComponents:true});await new Promise<void>(resolve=>setImmediate(resolve));
  expect(standalone.client).not.toHaveBeenCalled();release();const backend=await promise;
  expect(standalone.prepare).toHaveBeenCalledExactlyOnceWith({storageRoot:o.journalRoot,checkPrivateStorage:o.privacyCheck});
  expect(standalone.client).toHaveBeenCalledExactlyOnceWith({componentDirectory:directory,checkPrivateStorage:o.privacyCheck});
  expect(()=>assertWindowsConfigurationBackend(backend,{configPath:o.configPath,journalRoot:o.journalRoot,...o.scope})).not.toThrow();expect(execute).not.toHaveBeenCalled();
 });
 it('only locates existing components for inspect/rollback and never silently prepares them',async()=>{
  const o=options(),execute=vi.fn();standalone.client.mockReturnValue({execute});await open({...o,prepareComponents:false});
  expect(standalone.prepare).not.toHaveBeenCalled();expect(standalone.client).toHaveBeenCalledExactlyOnceWith({componentDirectory:windowsPreservationComponentDirectory(o.journalRoot),checkPrivateStorage:o.privacyCheck});expect(execute).not.toHaveBeenCalled();
 });
 it('rejects a malformed connection binding before preparing files or constructing a native client',async()=>{
  const o=options();await expect(open({...o,scope:{...o.scope,clientId:'not-an-id'},prepareComponents:true})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_ID'});
  expect(standalone.prepare).not.toHaveBeenCalled();expect(standalone.client).not.toHaveBeenCalled();
 });
 it('does not accept a preparation claim that changes location or grants dispatch/compilation',async()=>{
  const directory=windowsPreservationComponentDirectory(options().journalRoot);
  for(const value of [{directory:'D:\\other',state:'prepared',compiled:false,dispatchValidated:false},{directory,state:'prepared',compiled:true,dispatchValidated:false},{directory,state:'prepared',compiled:false,dispatchValidated:true}]){
   standalone.prepare.mockResolvedValue(value);await expect(open({prepareComponents:true})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_WINDOWS_COMPONENTS'});
  }
  expect(standalone.client).not.toHaveBeenCalled();
 });
 it('keeps failed private preparation before any native configuration operation and hides raw details',async()=>{
  standalone.prepare.mockRejectedValue(Error('SYNTHETIC-PRIVATE-PATH-AND-ACL'));
  const error=await open({prepareComponents:true}).catch(error=>error);expect(error).toMatchObject({diagnosticCode:'TZ_CONFIG_WINDOWS_COMPONENTS'});expect(error.message).not.toContain('SYNTHETIC');expect(standalone.client).not.toHaveBeenCalled();
 });
 it('reports overlong private locations before preparing files',async()=>{
  const error=await open({journalRoot:'D:\\'+'长'.repeat(185),prepareComponents:true}).catch(error=>error);
  expect(error).toMatchObject({diagnosticCode:'TZ_CONFIG_WINDOWS_COMPONENTS'});expect(error.message).toContain('过长');expect(standalone.prepare).not.toHaveBeenCalled();expect(standalone.client).not.toHaveBeenCalled();
 });
 it('refuses another operating system or an untyped preparation flag without side effects',async()=>{
  await expect(open({prepareComponents:true},'darwin')).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_ID'});
  await expect(open({prepareComponents:'yes'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_ID'});expect(standalone.prepare).not.toHaveBeenCalled();expect(standalone.client).not.toHaveBeenCalled();
 });
});
const hashes=(id:string)=>({'prepared.json':sha(id+'prepare'),'captured.json':sha(id+'capture'),'complete.json':sha(id+'complete'),'conflict.json':null});
function completed(id:string,source:WindowsFileIdentity|null=before,draft:WindowsFileIdentity|null=after,policy:WindowsPreservationReceipt['desiredAclPolicy']=source?'preserve-source':'private-current-user'):WindowsPreservationVerification{
 const receipt:WindowsPreservationReceipt={format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'applied',code:draft?'published':'deleted',phase:'complete',nativeErrorCode:0,operationId:id,basename,recoveryDirectory:'.tongzhou-preserve-'+id,parent:{...parent},privateArtifactsCreated:true,originalMutationAttempted:!!source||!!draft,captured:!!source,published:!!draft,restored:false,capturedIdentity:source,draftIdentity:draft,expectedSha256:source?.sha256??null,expectedAclSha256:source?.aclSha256??null,desiredAclPolicy:policy,dispatchValidated:false,durability};
 return {format:'tongzhou-windows-preservation-verification',schemaVersion:1,state:'applied',reason:'terminal-observed',operationId:id,basename,parent:{...parent},terminal:true,active:false,relatedActive:false,retired:false,phaseHashes:hashes(id),
  phases:{'prepared.json':{...receipt,state:'prepared',phase:'prepare',code:'draft-file-flushed',originalMutationAttempted:false,captured:false,published:false,capturedIdentity:null},'captured.json':{...receipt,state:'captured',phase:'capture',code:'actual-source-captured',originalMutationAttempted:!!source,published:false},'complete.json':receipt},
  receipt,capturedFile:source,draftFile:null,targetFile:draft,capturedChanged:false,draftChanged:false,targetChanged:false,recoveryContext:null,contextSha256:null,contextRole:null,dispatchValidated:false,durability};
}
function absent(id:string):WindowsPreservationVerification{
 return {...completed(id),state:'absent',reason:'operation-not-created',terminal:false,phaseHashes:{'prepared.json':null,'captured.json':null,'complete.json':null,'conflict.json':null},phases:{},receipt:null,capturedFile:null,targetFile:null};
}
async function fixture(){
 const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'tz-win-config-journal-')));folders.push(root);
 const journalRoot=join(root,'中文 私有操作');fs.mkdirSync(journalRoot,{mode:0o700});
 const id=randomUUID(),clientId=randomUUID(),calls:WindowsPreservationRequest[]=[],graphs=new Map<string,WindowsPreservationVerification>();
 const goal:WindowsConfigurationGoal={operationId:id,scope:{clientId,target:'codex',entryName:'tongzhou_0123456789abcdef'},parentPath:'D:\\中文 空格\\本人配置',expectedParent:{...parent},basename,before:structuredClone(before),after:{sha256:sha(next),bytes:Buffer.byteLength(next)}};
 let current:WindowsFileIdentity|null=structuredClone(before),preserveFault=false,recoverFault=false,release:Promise<void>|undefined;
 const checkPrivateStorage=(path:string,directory:boolean)=>{const st=fs.lstatSync(path);if(st.isSymbolicLink()||directory!==st.isDirectory())throw Error('SYNTHETIC-UNSAFE');};
 const client={execute:async(request:WindowsPreservationRequest):Promise<WindowsPreservationResult>=>{
  calls.push(structuredClone(request));
  if(request.action==='snapshot')return {format:'tongzhou-windows-preservation-snapshot',schemaVersion:1,parent:{...parent},basename,source:current,dispatchValidated:false};
  if(request.action==='verify')return structuredClone(graphs.get(request.operationId)??absent(request.operationId));
  if(request.action==='preserve'){
   if(release)await release;
   const value=completed(request.operationId,current,request.draft?file(Buffer.from(request.draft.base64,'base64').toString('utf8'),'457'):null);graphs.set(request.operationId,value);current=value.targetFile;
   if(preserveFault)throw new WindowsPreservationError('component-result-unverified',true,request);
   return value.receipt!;
  }
  if(request.action==='recover'){
   if(recoverFault)throw new WindowsPreservationError('component-result-unverified',true,request);
   const source=graphs.get(request.operationId)??absent(request.operationId);
   const context:WindowsPreservationRecoveryContext={format:'tongzhou-windows-preservation-recovery',schemaVersion:1,originalOperationId:request.operationId,recoveryOperationId:request.recoveryOperationId,basename,parent:{...parent},expectedBeforeSha256:request.expectedBeforeSha256,expectedBeforeAclSha256:request.expectedBeforeAclSha256,expectedAfterSha256:request.expectedAfterSha256,phaseHashes:{...source.phaseHashes},capturedIdentity:source.capturedFile,childExpectedSha256:current?.sha256??null,childExpectedAclSha256:current?.aclSha256??null};
   const result=completed(request.recoveryOperationId,current,request.expectedBeforeSha256===null?null:restored,request.expectedBeforeSha256===null?(current?'preserve-source':'private-current-user'):'restore-captured');
   result.recoveryContext=context;result.contextRole='recovery';result.contextSha256=sha('SYNTHETIC-PAIRED-'+request.recoveryOperationId);
   graphs.set(request.recoveryOperationId,result);
   current=result.targetFile;
   graphs.set(request.operationId,{...source,state:'retired',reason:'source-permanently-sealed',terminal:false,retired:true,targetFile:current,targetChanged:!!source.receipt,recoveryContext:context,contextRole:'source',contextSha256:result.contextSha256});
   return {format:'tongzhou-windows-recovered-file',schemaVersion:1,state:'recovered',originalOperationId:request.operationId,recoveryOperationId:request.recoveryOperationId,contextSha256:result.contextSha256,duplicate:false,receipt:result.receipt!,dispatchValidated:false,durability};
  }
  throw Error('SYNTHETIC-UNEXPECTED-ACTION');
 }};
 const open=()=>createWindowsConfigurationOperations({journalRoot,client,checkPrivateStorage});
 return {root,journalRoot,id,goal,calls,graphs,client,checkPrivateStorage,open,ops:await open(),setCurrent:(value:WindowsFileIdentity|null)=>{current=value;},loseApply:()=>{preserveFault=true;},loseRecovery:()=>{recoverFault=true;},hold:(value:Promise<void>)=>{release=value;}};
}
async function backendFixture(){
 const f=await fixture(),configPath=win32.join(f.goal.parentPath,basename),binding={configPath,journalRoot:f.journalRoot,...f.goal.scope};
 const journalPath=join(f.journalRoot,'config-codex.json'),events:string[]=[];
 let failCompletedSave=false;
 const hooks:ConfigurationJournalHooks={
  assertParent:actual=>{expect(actual).toMatchObject(parent);},
  saveJournal:journal=>{events.push('save:'+journal.operation.stage);if(failCompletedSave&&journal.operation.stage==='complete')throw Error('SYNTHETIC-SAVE-LOST');fs.writeFileSync(journalPath,JSON.stringify(journal),{mode:0o600});},
  rememberOperation:(journal,operation)=>{events.push('operation');fs.writeFileSync(join(f.journalRoot,`config-operation-${operation.id}.json`),JSON.stringify({clientId:journal.clientId,operation}),{flag:'wx',mode:0o600});},
  rememberRecovery:(journal,operation,recovery)=>{events.push('recovery');fs.writeFileSync(join(f.journalRoot,`config-recovery-${recovery.id}.json`),JSON.stringify({clientId:journal.clientId,operation,recovery}),{flag:'wx',mode:0o600});}
 };
 const open=()=>createWindowsConfigurationBackend({...binding,scope:f.goal.scope,privacyCheck:f.checkPrivateStorage,client:f.client});
 const journal={version:2,...binding,previous:null,desired:{command:'SYNTHETIC-CLIENT'},state:'prepared'};
 // POSIX mode is deliberately different: native NTFS ACLs remain authoritative.
 const approved={text:old,exists:true,mode:0o666,parent:{...parent,birthtimeNs:'1',uid:'0',gid:'0',mode:'0'}};
 return {...f,binding,hooks,journal,approved,backend:open(),openBackend:open,events,readJournal:()=>JSON.parse(fs.readFileSync(journalPath,'utf8')),failCompletedSave:()=>{failCompletedSave=true;}};
}
describe('Windows backend in the shared configuration workflow (simulated native protocol)',()=>{
 it('requires a locally constructed backend bound to the exact connection, scope and path',async()=>{
  const f=await backendFixture();expect(()=>assertWindowsConfigurationBackend(f.backend,f.binding)).not.toThrow();
  expect(()=>assertWindowsConfigurationBackend({...f.backend},f.binding)).toThrow('上下文');
  for(const changed of [{clientId:randomUUID()},{entryName:'tongzhou_ffffffffffffffff'},{configPath:'D:\\other\\config.toml'},{journalRoot:join(f.root,'other')}])expect(()=>assertWindowsConfigurationBackend(f.backend,{...f.binding,...changed})).toThrow('上下文');
  expect(f.calls).toEqual([]);expect(fs.readdirSync(f.journalRoot)).toEqual([]);
 });
 it('saves metadata before its one native write, retaining ACL evidence rather than POSIX mode',async()=>{
  const f=await backendFixture(),execute=f.client.execute;
  // Construct another local backend after installing an observation hook.
  f.client.execute=async request=>{if(request.action==='preserve'){expect(f.events.slice(0,2)).toEqual(['operation','save:started']);expect(f.readJournal()).toMatchObject({version:3,operation:{stage:'started',expectedAclSha256:acl}});}return execute(request);};
  const backend=f.openBackend(),written=await backend.write(f.approved,next,f.journal,'configure',f.hooks);
  expect(written).toMatchObject({version:3,operation:{platform:'win32',stage:'complete',expectedAclSha256:acl,result:{state:'applied',dispatchValidated:false,durability}}});
  expect(written.operation.expectedMode).toBeUndefined();expect(written.operation.goalSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(await f.openBackend().inspect(f.readJournal(),f.hooks)).toMatchObject({receipt:{state:'applied'}});
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
  for(const name of fs.readdirSync(f.journalRoot))expect(fs.readFileSync(join(f.journalRoot,name),'utf8')).not.toContain('SYNTHETIC-PRIVATE-KEEP');
 });
 it('reopens a lost write response by reading the existing operation, without another write',async()=>{
  const f=await backendFixture();f.loseApply();
  await expect(f.backend.write(f.approved,next,f.journal,'configure',f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN',preservationOperation:{stage:'uncertain'}});
  const pending=f.readJournal();expect(pending.state).toBe('needs-reconciliation');
  expect(await f.openBackend().inspect(pending,f.hooks)).toMatchObject({receipt:{state:'applied'},operation:{stage:'complete'}});
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('keeps the original durable operation when saving its completed metadata fails',async()=>{
  const f=await backendFixture();f.failCompletedSave();
  await expect(f.backend.write(f.approved,next,f.journal,'configure',f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(await f.openBackend().inspect(f.readJournal(),f.hooks)).toMatchObject({receipt:{state:'applied'}});
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('distinguishes a later vendor save from an unfinished earlier mutation',async()=>{
  const f=await backendFixture(),written=await f.backend.write(f.approved,next,f.journal,'configure',f.hooks),id=written.operation.id,graph=f.graphs.get(id)!;
  f.graphs.set(id,{...graph,targetFile:{...after,ino:'888'},targetChanged:true,reason:'target-changed'});
  expect(await f.openBackend().inspect(written,f.hooks)).toMatchObject({receipt:{state:'target-changed'},operation:{stage:'complete'}});
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('rejects journal goal or scope changes before contacting the native component',async()=>{
  const f=await backendFixture(),written=await f.backend.write(f.approved,next,f.journal,'configure',f.hooks),prior=f.calls.length;
  await expect(f.openBackend().inspect({...written,clientId:randomUUID()},f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  await expect(f.openBackend().inspect({...written,operation:{...written.operation,desiredBytes:1}},f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(f.calls).toHaveLength(prior);
 });
 it('uses a separate explicit recovery and only inspects a completed recovery after reopen',async()=>{
  const f=await backendFixture(),written=await f.backend.write(f.approved,next,f.journal,'configure',f.hooks);
  const recovered=await f.backend.recover(written,'rollback',f.hooks);
  expect(recovered).toMatchObject({recovery:{version:2,sourceOperationId:written.operation.id,decision:'rollback',stage:'complete',result:{state:'recovered'}}});
  expect(recovered.recovery.id).not.toBe(written.operation.id);
  expect(await f.openBackend().recover(recovered,'repair',f.hooks)).toEqual(recovered);
  expect(f.calls.filter(r=>r.action==='recover')).toHaveLength(1);expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('does not replay an interrupted recovery or mistake it for a fresh configuration',async()=>{
  const f=await backendFixture(),written=await f.backend.write(f.approved,next,f.journal,'configure',f.hooks);f.loseRecovery();
  await expect(f.backend.recover(written,'repair',f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  const pending=f.readJournal();expect(pending.recovery.stage).toBe('uncertain');
  await expect(f.openBackend().inspect(pending,f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  await expect(f.openBackend().recover(pending,'rollback',f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(f.calls.filter(r=>r.action==='recover')).toHaveLength(1);
 });
 it('stops on a changed approved source before writing metadata or dispatching a mutation',async()=>{
  const f=await backendFixture();f.setCurrent(file(old+'SYNTHETIC-NEW','999'));
  await expect(f.backend.write(f.approved,next,f.journal,'configure',f.hooks)).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_CHANGED'});
  expect(f.calls.map(r=>r.action)).toEqual(['snapshot']);expect(fs.readdirSync(f.journalRoot)).toEqual([]);
 });
});
describe('Windows configuration operation controller (simulated native protocol)',()=>{
 it('waits for local private-storage authority before creating or reading a journal',async()=>{
  const f=await fixture();let reject!:(error:Error)=>void;
  const gate=new Promise<void>((_,r)=>{reject=r;}),pending=createWindowsConfigurationOperations({journalRoot:f.journalRoot,client:f.client,checkPrivateStorage:()=>gate});
  await new Promise<void>(r=>setImmediate(r));expect(fs.readdirSync(f.journalRoot)).toEqual([]);expect(f.calls).toEqual([]);
  reject(Error('SYNTHETIC-STORAGE-DENIED'));await expect(pending).rejects.toThrow('SYNTHETIC-STORAGE-DENIED');
 });
 it('prepares the same immutable goal once, without storing vendor text, credentials or draft contents',async()=>{
  const f=await fixture(),first=await f.ops.prepare(f.goal);expect(await f.ops.prepare(structuredClone(f.goal))).toEqual(first);
  expect(fs.readdirSync(f.journalRoot)).toEqual([`windows-config-intent-${f.id}.json`]);
  const text=fs.readFileSync(join(f.journalRoot,`windows-config-intent-${f.id}.json`),'utf8');expect(text).not.toContain('SYNTHETIC-PRIVATE-KEEP');expect(text).not.toContain('SYNTHETIC-TONGZHOU-ENTRY');
  await expect(f.ops.prepare({...f.goal,scope:{...f.goal.scope,clientId:randomUUID()}})).rejects.toMatchObject({reason:'operation-already-bound',unknown:true});
  await expect(f.ops.prepare({...f.goal,operationId:randomUUID(),content:old} as any)).rejects.toMatchObject({reason:'invalid-goal'});expect(f.calls).toEqual([]);
 });
 it('binds a write to exact source identity, ACL, bytes and a one-way started marker',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);
  expect(await f.ops.inspect(f.id)).toMatchObject({state:'not-started',terminal:false,dispatchValidated:false});
  expect(await f.ops.apply(f.id,next)).toMatchObject({state:'applied',terminal:true,dispatchValidated:false,durability});
  const writes=f.calls.filter(r=>r.action==='preserve');expect(writes).toHaveLength(1);expect(writes[0]).toMatchObject({expectedSha256:sha(old),expectedAclSha256:acl,draft:{sha256:sha(next),bytes:Buffer.byteLength(next),base64:Buffer.from(next).toString('base64')}});
  const reopened=await f.open();await expect(reopened.apply(f.id,next)).rejects.toMatchObject({reason:'operation-already-begun',unknown:true});
  expect(await reopened.inspect(f.id)).toMatchObject({state:'applied'});expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('rejects a different draft and an identical-text replacement source before reserving or mutating',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);
  await expect(f.ops.apply(f.id,next+'extra')).rejects.toMatchObject({reason:'draft-not-approved',unknown:false});expect(f.calls).toEqual([]);
  f.setCurrent({...before,ino:'999'});await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'approved-source-changed',unknown:false});
  expect(fs.readdirSync(f.journalRoot)).toEqual([`windows-config-intent-${f.id}.json`]);expect(f.calls.filter(r=>r.action==='preserve')).toEqual([]);
 });
 it('waits for the original asynchronous writer and does not allow a concurrent request to duplicate it',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);let release!:()=>void;f.hold(new Promise<void>(r=>{release=r;}));
  const running=f.ops.apply(f.id,next);let ended=false;void running.then(()=>{ended=true;});
  for(let n=0;n<30&&!f.calls.some(r=>r.action==='preserve');n++)await new Promise<void>(r=>setImmediate(r));
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);expect(ended).toBe(false);
  await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'operation-already-begun',unknown:true});
  release();expect(await running).toMatchObject({state:'applied'});expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('reconciles an actually completed but lost response after reopen without redispatching',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);f.loseApply();
  await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({unknown:true});
  const reopened=await f.open();expect(await reopened.inspect(f.id)).toMatchObject({state:'applied'});
  await expect(reopened.apply(f.id,next)).rejects.toMatchObject({reason:'operation-already-begun'});expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('keeps a replaced target or a mismatching native goal distinct from an applied configuration',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);await f.ops.apply(f.id,next);
  const graph=f.graphs.get(f.id)!;f.graphs.set(f.id,{...graph,targetFile:{...after,ino:'888'},targetChanged:true,reason:'target-changed'});
  expect(await f.ops.inspect(f.id)).toMatchObject({state:'target-changed',terminal:false});
  f.graphs.set(f.id,completed(f.id,{...before,ino:'999'},after));expect(await f.ops.inspect(f.id)).toMatchObject({state:'unknown',terminal:false});
 });
 it('recovers with a separate persisted identity; duplicate recovery reads the pair and never repeats a write',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);await f.ops.apply(f.id,next);const recoveryId=randomUUID();
  expect(await f.ops.recover(f.id,recoveryId)).toMatchObject({state:'recovered',recoveryOperationId:recoveryId,terminal:true,dispatchValidated:false});
  const reopened=await f.open();expect(await reopened.recover(f.id,recoveryId)).toMatchObject({state:'recovered'});
  await expect(reopened.recover(f.id,randomUUID())).rejects.toMatchObject({reason:'recovery-already-reserved',unknown:true});
  expect(f.calls.filter(r=>r.action==='recover')).toHaveLength(1);await expect(reopened.apply(f.id,next)).rejects.toMatchObject({reason:'operation-already-begun'});
 });
 it('never replays an interrupted recovery, even if the current target still looks correct',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);await f.ops.apply(f.id,next);f.loseRecovery();const recoveryId=randomUUID();
  await expect(f.ops.recover(f.id,recoveryId)).rejects.toMatchObject({unknown:true});
  const reopened=await f.open();expect(await reopened.inspect(f.id)).toMatchObject({state:'unknown',terminal:false});
  await expect(reopened.recover(f.id,recoveryId)).rejects.toMatchObject({reason:'recovery-incomplete-no-replay',unknown:true});expect(f.calls.filter(r=>r.action==='recover')).toHaveLength(1);
 });
 it('binds recovery to the original ACL and source, not merely a successful native recovery receipt',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);await f.ops.apply(f.id,next);const recoveryId=randomUUID();await f.ops.recover(f.id,recoveryId);
  const source=f.graphs.get(f.id)!,child=f.graphs.get(recoveryId)!;
  // Both protocol reports remain individually consistent, but they disagree
  // on the paired immutable context. The controller must reject the pair.
  const another=sha('SYNTHETIC-ANOTHER-PAIR');f.graphs.set(recoveryId,{...child,contextSha256:another});
  expect(await f.ops.inspect(f.id)).toMatchObject({state:'unknown',terminal:false});expect(f.graphs.get(f.id)).toEqual(source);
 });
 it('detects a changed intent before any native operation, and refuses a linked journal',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);const path=join(f.journalRoot,`windows-config-intent-${f.id}.json`),record=JSON.parse(fs.readFileSync(path,'utf8'));
  record.goal.before.aclSha256=sha('SYNTHETIC-FORGED-ACL');fs.writeFileSync(path,JSON.stringify(record));
  await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'intent-binding-mismatch',unknown:true});expect(f.calls).toEqual([]);
  const retained=join(f.root,'retained.json');fs.renameSync(path,retained);
  // An ordinary Windows account need not enable Developer Mode or acquire
  // symlink privileges just to exercise metadata-alias refusal.
  if(process.platform==='win32')fs.linkSync(retained,path);else fs.symlinkSync(retained,path);
  await expect(f.ops.inspect(f.id)).rejects.toMatchObject({reason:'unsafe-journal-file',unknown:true});expect(f.calls).toEqual([]);
 });
 it.each(['new-file','delete-file'] as const)('binds the %s case without inventing a source ACL or empty document',async mode=>{
  const f=await fixture();
  if(mode==='new-file'){f.goal.before=null;f.setCurrent(null);}else f.goal.after=null;
  await f.ops.prepare(f.goal);expect(await f.ops.apply(f.id,mode==='new-file'?next:null)).toMatchObject({state:'applied'});
  const request=f.calls.find(r=>r.action==='preserve')!;
  expect(request).toMatchObject(mode==='new-file'?{expectedSha256:null,expectedAclSha256:null,desiredAclPolicy:'private-current-user'}:{draft:null,expectedSha256:sha(old),expectedAclSha256:acl});
  const recoveryId=randomUUID();expect(await f.ops.recover(f.id,recoveryId)).toMatchObject({state:'recovered'});
  expect(await (await f.open()).inspect(f.id)).toMatchObject({state:'recovered'});
 });
 it('refuses recovery of an active original before creating a recovery reservation',async()=>{
  const f=await fixture();await f.ops.prepare(f.goal);await f.ops.apply(f.id,next);
  f.graphs.set(f.id,{...absent(f.id),state:'active',reason:'operation-active',active:true});
  expect(await f.ops.inspect(f.id)).toMatchObject({state:'unknown',terminal:false});
  await expect(f.ops.recover(f.id,randomUUID())).rejects.toMatchObject({reason:'recovery-source-unavailable',unknown:true});
  expect(fs.readdirSync(f.journalRoot).some(name=>name.startsWith('windows-config-recovery-'))).toBe(false);expect(f.calls.filter(r=>r.action==='recover')).toEqual([]);
 });
 it('retains the begun marker when a native write is explicitly rejected, rather than silently retrying it',async()=>{
  const f=await fixture(),execute=f.client.execute;
  f.client.execute=async request=>{if(request.action==='preserve'){f.calls.push(request);throw new WindowsPreservationError('source-acl-conflict',false,request);}return execute(request);};
  await f.ops.prepare(f.goal);await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'native-rejected',unknown:false});
  expect(await (await f.open()).inspect(f.id)).toMatchObject({state:'unknown',terminal:false});
  await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'operation-already-begun',unknown:true});expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('stops after its journal directory is replaced while awaiting the native writer',async()=>{
  const f=await fixture(),execute=f.client.execute,retained=join(f.root,'retained-journal');
  f.client.execute=async request=>{const result=await execute(request);if(request.action==='preserve'){fs.renameSync(f.journalRoot,retained);fs.mkdirSync(f.journalRoot,{mode:0o700});}return result;};
  await f.ops.prepare(f.goal);await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'journal-root-changed',unknown:true});
  expect(fs.readdirSync(f.journalRoot)).toEqual([]);expect(fs.existsSync(join(retained,`windows-config-begun-${f.id}.json`))).toBe(true);
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);
 });
 it('can explicitly seal an original interrupted before capture while binding the child to the exact still-present source',async()=>{
  const f=await fixture(),execute=f.client.execute;
  f.client.execute=async request=>{if(request.action==='preserve'){f.calls.push(request);throw new WindowsPreservationError('component-not-started',false,request);}return execute(request);};
  await f.ops.prepare(f.goal);await expect(f.ops.apply(f.id,next)).rejects.toMatchObject({reason:'native-rejected',unknown:false});
  const recoveryId=randomUUID();expect(await f.ops.recover(f.id,recoveryId)).toMatchObject({state:'recovered',terminal:true});
  expect(f.graphs.get(f.id)?.recoveryContext?.capturedIdentity).toBeNull();expect(f.graphs.get(recoveryId)?.receipt?.capturedIdentity).toEqual(before);
  const child=f.graphs.get(recoveryId)!,other={...before,ino:'999'};
  const changed=completed(recoveryId,other,restored,'restore-captured');changed.recoveryContext=child.recoveryContext;changed.contextRole='recovery';changed.contextSha256=child.contextSha256;
  f.graphs.set(recoveryId,changed);expect(await f.ops.inspect(f.id)).toMatchObject({state:'unknown',terminal:false});
  expect(f.calls.filter(r=>r.action==='preserve')).toHaveLength(1);expect(f.calls.filter(r=>r.action==='recover')).toHaveLength(1);
 });
});
