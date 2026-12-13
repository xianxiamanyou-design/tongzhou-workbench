/** Actual local filesystem and DeviceClient validation with synthetic fixed
 * documents and an in-memory HTTP transport. No server, Agent or model. */
import {afterAll,beforeAll,describe,expect,it,onTestFinished} from 'vitest';
import {lstatSync,mkdirSync,readFileSync,readdirSync,writeFileSync,realpathSync,rmSync,rmdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {LocalWorkspaceStore,InterruptedWorkspaceWriteback,type LocalWorkspaceOptions} from '../apps/worker/src/local-workspace.js';
import {DeviceClient} from '../apps/worker/src/device-client.js';
import {localWorkspaceRevisionSchema,type LocalWorkspaceRevision} from '../packages/contracts/src/local-workspace.js';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const versionHash=(documentHash:string)=>hash(JSON.stringify([{path:'document.md',hash:documentHash}]));
const runId=randomUUID(),evidence=resolve('.local/validation-c53-20261016/local-workspace-revision');
const area=join(realpathSync(tmpdir()),`tongzhou-c53-workspace-revision-${runId}`);
const temporaryCases:{root:string;state:'pending'|'cleaned'|'retained-failed'}[]=[];
const documentPath='文稿 子目录/说明 中文.md',readOnlyPath='只读 资料.txt';
function assertNonGitAncestors(path:string){
  for(let at=path;;at=dirname(at)){
    try{lstatSync(join(at,'.git'));throw Error('Synthetic revision fixture must not inherit a Git repository');}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(dirname(at)===at)break;
  }
}
beforeAll(()=>{mkdirSync(evidence,{recursive:true,mode:0o700});mkdirSync(area,{mode:0o700});assertNonGitAncestors(area);});
afterAll(()=>{
  const remaining=readdirSync(area);if(!remaining.length)rmdirSync(area);
  writeFileSync(join(evidence,`tmp-cleanup-${runId}.safe.json`),JSON.stringify({format:'tongzhou-revision-non-git-fixtures',runId,temporaryRoot:area,nonGitAncestorsChecked:true,cases:temporaryCases,remaining,rootRemoved:!remaining.length},null,2)+'\n',{flag:'wx',mode:0o600});
});
function fixture(options:Partial<LocalWorkspaceOptions>={}){
  const root=join(area,randomUUID()),original=join(root,'原目录 中文 空格'),copies=join(root,'副本根 中文 空格'),privateDirectory=join(root,'私有登记');
  for(const path of [original,copies,privateDirectory])mkdirSync(path,{recursive:true,mode:0o700});
  assertNonGitAncestors(root);
  const entry={root,state:'pending' as 'pending'|'cleaned'|'retained-failed'};temporaryCases.push(entry);
  onTestFinished(context=>{if(context.task.result?.state==='pass'){rmSync(root,{recursive:true});entry.state='cleaned';}else entry.state='retained-failed';});
  mkdirSync(join(original,'文稿 子目录'),{mode:0o700});
  writeFileSync(join(original,documentPath),'合成本机原稿\n',{mode:0o600});writeFileSync(join(original,readOnlyPath),'只读合成资料，不得修改\n',{mode:0o600});
  const ownerId='synthetic-owner',deviceId=randomUUID(),store=new LocalWorkspaceStore(privateDirectory,{ownerId,deviceId,...options});
  const binding=store.register({originalDirectory:original,copyRoot:copies,files:[{path:documentPath,writable:true},{path:readOnlyPath,writable:false}]}),base=store.registrationSnapshot(binding.bindingId);
  const content='共同编辑后采纳的合成固定稿\n无模型，无真实资料。\n',documentHash=hash(content);
  const revision:LocalWorkspaceRevision={protocolVersion:1,kind:'manual-document',ownerId,deviceId,bindingId:binding.bindingId,baseManifestHash:base.baseManifestHash,taskId:randomUUID(),initialVersionId:randomUUID(),versionId:randomUUID(),versionHash:versionHash(documentHash),documentPath,documentHash,content};
  const originalText=()=>readFileSync(join(original,documentPath),'utf8'),readonlyText=()=>readFileSync(join(original,readOnlyPath),'utf8');
  return {root,original,copies,privateDirectory,ownerId,deviceId,store,binding,revision,originalText,readonlyText};
}
function prepare(f:ReturnType<typeof fixture>){const copy=f.store.receiveRevision(f.revision),proposal=f.store.propose(copy.copyId);return {copy,proposal,input:{copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:f.ownerId,confirmation:'WRITE_BACK' as const,revision:f.revision}};}
function changedContent(revision:LocalWorkspaceRevision,content:string):LocalWorkspaceRevision{const documentHash=hash(content);return {...revision,content,documentHash,versionHash:versionHash(documentHash)};}
function client(f:ReturnType<typeof fixture>,reply:unknown,status=200){
  const calls:{url:string;method:string|undefined;authorization:string|null}[]=[],origin='https://synthetic-workspace.example.invalid';
  const credential={version:1 as const,origin,deviceId:f.deviceId,deviceToken:'a'.repeat(64)};
  const transport:typeof fetch=async(url,init)=>{calls.push({url:String(url),method:init?.method,authorization:new Headers(init?.headers).get('authorization')});return Response.json(reply,{status});};
  return {calls,credential,api:new DeviceClient(origin,credential,transport)};
}

describe('manual adopted revision receives a local copy without fabricating a run',()=>{
  it('binds an authenticated exact GET, preserves the original and readonly files, and carries no local path on wire',async()=>{
    const f=fixture(),c=client(f,f.revision),received=await c.api.workspaceRevision(f.binding.bindingId,f.revision.taskId,f.revision.versionId);
    expect(c.calls).toEqual([{url:`${c.credential.origin}/executor/v1/devices/${f.deviceId}/workspaces/${f.binding.bindingId}/revisions/${f.revision.taskId}/${f.revision.versionId}`,method:'GET',authorization:`Bearer ${c.credential.deviceToken}`}]);
    expect(JSON.stringify(received)).not.toContain(f.root);
    const copy=f.store.receiveRevision(received),directory=f.store.localDirectory(copy.copyId);expect(copy.kind).toBe('copy');
    expect(readFileSync(join(directory,documentPath),'utf8')).toBe(f.revision.content);expect(readFileSync(join(directory,readOnlyPath),'utf8')).toBe(f.readonlyText());
    expect(f.originalText()).toBe('合成本机原稿\n');expect(f.store.execution(copy.copyId)).toBeUndefined();expect(f.store.revision(copy.copyId)).toEqual(f.revision);
    expect(()=>f.store.setRun(copy.copyId,{runId:randomUUID(),taskId:f.revision.taskId,documentPath})).toThrow('固定人工成果');
    expect(()=>f.store.tools(copy.copyId,f.ownerId,{baseManifestHash:copy.baseManifestHash,files:copy.files})).toThrow('固定人工成果');
  });
  it('idempotently returns the same copy across reopen and after writeback, without creating another directory',()=>{
    const f=fixture(),copy=f.store.receiveRevision(f.revision),directories=readdirSync(f.copies);
    const reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.deviceId);
    expect(reopened.receiveRevision(f.revision).copyId).toBe(copy.copyId);expect(reopened.revision(copy.copyId)).toEqual(f.revision);expect(readdirSync(f.copies)).toEqual(directories);
    const proposal=reopened.propose(copy.copyId),input={copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:f.ownerId,confirmation:'WRITE_BACK' as const,revision:{...f.revision}};
    expect(reopened.confirmWriteback(input)).toMatchObject({state:'applied',duplicate:false});expect(f.originalText()).toBe(f.revision.content);
    expect(reopened.confirmWriteback(input)).toMatchObject({state:'applied',duplicate:true});expect(reopened.receiveRevision(f.revision)).toMatchObject({copyId:copy.copyId,state:'applied'});
    expect(readdirSync(f.copies)).toEqual(directories);expect(f.readonlyText()).toBe('只读合成资料，不得修改\n');expect(reopened.execution(copy.copyId)).toBeUndefined();
  });
  it.each(['creating','recovery_required'] as const)('recovers %s before directory identity persistence and reports the same rolled-back copy on duplicate receive',state=>{
    const f=fixture(),copy=f.store.receiveRevision(f.revision),directories=readdirSync(f.copies),recordPath=join(f.privateDirectory,`copy-${copy.copyId}.json`);
    // Reachable crash window: initial creating record is durable, copy files
    // exist, but the final directoryIdentity/ready save has not reached disk.
    const interrupted=JSON.parse(readFileSync(recordPath,'utf8'));interrupted.copy.state=state;delete interrupted.directoryIdentity;
    writeFileSync(recordPath,JSON.stringify(interrupted),{mode:0o600});
    const reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.deviceId);
    expect(reopened.recover(copy.copyId)).toEqual({copyId:copy.copyId,state:'rolled_back'});
    const afterRecovery=JSON.parse(readFileSync(recordPath,'utf8'));expect(afterRecovery.directoryIdentity).toBeUndefined();
    expect(reopened.receiveRevision(f.revision)).toMatchObject({copyId:copy.copyId,state:'rolled_back'});expect(reopened.listCopies()).toHaveLength(1);expect(readdirSync(f.copies)).toEqual(directories);
    expect(f.originalText()).toBe('合成本机原稿\n');expect(f.readonlyText()).toBe('只读合成资料，不得修改\n');
  });
  it('receives and applies C after a real applied B under the same registration/task/initial version, using the exact post-B original baseline',()=>{
    const f=fixture(),first=prepare(f);expect(f.store.confirmWriteback(first.input)).toMatchObject({state:'applied',duplicate:false});
    const revisionC={...changedContent(f.revision,'再次共同编辑并采纳的合成C稿\n'),versionId:randomUUID()},postB=f.store.registrationSnapshot(f.binding.bindingId).baseManifestHash;
    expect(revisionC.baseManifestHash).toBe(f.revision.baseManifestHash);expect(postB).not.toBe(revisionC.baseManifestHash);
    const reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.deviceId),copyC=reopened.receiveRevision(revisionC);
    expect(copyC.copyId).not.toBe(first.copy.copyId);expect(copyC.baseManifestHash).toBe(postB);expect(f.originalText()).toBe(f.revision.content);
    expect(readFileSync(join(reopened.localDirectory(copyC.copyId),documentPath),'utf8')).toBe(revisionC.content);expect(reopened.revision(copyC.copyId)).toEqual(revisionC);expect(reopened.execution(copyC.copyId)).toBeUndefined();
    const proposal=reopened.propose(copyC.copyId);expect(reopened.confirmWriteback({copyId:copyC.copyId,proposalHash:proposal.proposalHash,ownerId:f.ownerId,confirmation:'WRITE_BACK',revision:revisionC})).toMatchObject({state:'applied',duplicate:false});
    expect(f.originalText()).toBe(revisionC.content);expect(f.readonlyText()).toBe('只读合成资料，不得修改\n');expect(reopened.listCopies()).toHaveLength(2);
  });
  it.each([documentPath,readOnlyPath])('does not use an old applied receipt to bless an additional original edit of %s',path=>{
    const f=fixture(),first=prepare(f);f.store.confirmWriteback(first.input);
    const revisionC={...changedContent(f.revision,'合法下一版C稿'),versionId:randomUUID()};writeFileSync(join(f.original,path),'B写回后额外外改必须保留');
    const directories=readdirSync(f.copies),reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.deviceId);
    expect(()=>reopened.receiveRevision(revisionC)).toThrow();expect(reopened.listCopies()).toHaveLength(1);expect(readdirSync(f.copies)).toEqual(directories);
    expect(readFileSync(join(f.original,path),'utf8')).toBe('B写回后额外外改必须保留');
    if(path===readOnlyPath)expect(f.originalText()).toBe(f.revision.content);else expect(f.readonlyText()).toBe('只读合成资料，不得修改\n');
  });
  it.each([
    ['owner',(r:LocalWorkspaceRevision)=>({...r,ownerId:'someone-else'})],
    ['device',(r:LocalWorkspaceRevision)=>({...r,deviceId:randomUUID()})],
    ['binding',(r:LocalWorkspaceRevision)=>({...r,bindingId:randomUUID()})],
    ['absolute path',(r:LocalWorkspaceRevision)=>({...r,documentPath:'/tmp/not-authorized.md'})],
    ['traversal',(r:LocalWorkspaceRevision)=>({...r,documentPath:'../not-authorized.md'})],
    ['readonly file',(r:LocalWorkspaceRevision)=>({...r,documentPath:readOnlyPath})],
    ['base hash',(r:LocalWorkspaceRevision)=>({...r,baseManifestHash:'b'.repeat(64)})],
    ['content hash',(r:LocalWorkspaceRevision)=>({...r,content:'被替换的合成正文'})],
    ['document hash',(r:LocalWorkspaceRevision)=>({...r,documentHash:'c'.repeat(64)})],
    ['version hash',(r:LocalWorkspaceRevision)=>({...r,versionHash:'d'.repeat(64)})],
    ['fake run',(r:LocalWorkspaceRevision)=>({...r,runId:randomUUID()})],
    ['cloud directory',(r:LocalWorkspaceRevision)=>({...r,originalDirectory:'/tmp/remote-path'})],
    ['unknown kind',(r:LocalWorkspaceRevision)=>({...r,kind:'ai-run'})],
  ] as const)('rejects a forged %s before creating any copy or changing originals',(_label,patch)=>{
    const f=fixture();expect(()=>f.store.receiveRevision(patch(f.revision))).toThrow();expect(f.store.listCopies()).toEqual([]);expect(readdirSync(f.copies)).toEqual([]);expect(f.originalText()).toBe('合成本机原稿\n');
  });
  it('does not let a different local caller read or receive another owner revision',()=>{
    const f=fixture(),copy=f.store.receiveRevision(f.revision);expect(()=>f.store.revision(copy.copyId,'someone-else')).toThrow('所有者');expect(()=>f.store.receiveRevision(f.revision,'someone-else')).toThrow('所有者');
  });
  it('refuses external original edits made before receive instead of replacing the shared baseline',()=>{
    const f=fixture();writeFileSync(join(f.original,documentPath),'外部编辑保留');expect(()=>f.store.receiveRevision(f.revision)).toThrow('未取回覆盖');expect(f.store.listCopies()).toEqual([]);expect(f.originalText()).toBe('外部编辑保留');
  });
});

describe('manual revision writeback requires a fresh exact receipt and fixed local contents',()=>{
  it.each([
    ['missing',(r:LocalWorkspaceRevision):undefined=>undefined],
    ['owner',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>({...r,ownerId:'someone-else'})],
    ['device',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>({...r,deviceId:randomUUID()})],
    ['task',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>({...r,taskId:randomUUID()})],
    ['initial version',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>({...r,initialVersionId:randomUUID()})],
    ['adopted version',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>({...r,versionId:randomUUID()})],
    ['base',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>({...r,baseManifestHash:'e'.repeat(64)})],
    ['different valid content',(r:LocalWorkspaceRevision):LocalWorkspaceRevision=>changedContent(r,'另一个合法固定稿')],
  ] as const)('rejects a %s fresh receipt and leaves the original untouched',(_label,patch)=>{
    const f=fixture(),{copy,input}=prepare(f);expect(()=>f.store.confirmWriteback({...input,revision:patch(f.revision)})).toThrow();expect(f.originalText()).toBe('合成本机原稿\n');expect(f.store.publicCopy(copy.copyId).state).toBe('proposed');
  });
  it('rejects edited copy content both before and after proposal sealing',()=>{
    for(const beforeProposal of [true,false]){
      const f=fixture(),copy=f.store.receiveRevision(f.revision);if(beforeProposal)writeFileSync(join(f.store.localDirectory(copy.copyId),documentPath),'本人另改副本');
      const proposal=f.store.propose(copy.copyId);if(!beforeProposal)writeFileSync(join(f.store.localDirectory(copy.copyId),documentPath),'固定差异之后另改');
      expect(()=>f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:f.ownerId,confirmation:'WRITE_BACK',revision:f.revision})).toThrow('已采纳人工文稿');expect(f.originalText()).toBe('合成本机原稿\n');
    }
  });
  it('refuses an external readonly-copy edit and never writes that file to originals',()=>{
    const f=fixture(),copy=f.store.receiveRevision(f.revision);writeFileSync(join(f.store.localDirectory(copy.copyId),readOnlyPath),'试图变更只读文件');expect(()=>f.store.propose(copy.copyId)).toThrow('只读文件');expect(f.readonlyText()).toBe('只读合成资料，不得修改\n');expect(f.originalText()).toBe('合成本机原稿\n');
  });
  it('keeps an external original edit as a conflict even with a correct fresh receipt',()=>{
    const f=fixture(),{copy,input}=prepare(f);writeFileSync(join(f.original,documentPath),'外部最终原稿');expect(()=>f.store.confirmWriteback(input)).toThrow('外部修改');expect(f.originalText()).toBe('外部最终原稿');expect(f.store.publicCopy(copy.copyId).state).toBe('conflicted');
  });
  it.each(['intent-persisted','file-applied'] as const)('preserves and explicitly recovers the original value after %s interruption without rerunning receive',point=>{
    const f=fixture({fault:stage=>{if(stage===point)throw new InterruptedWorkspaceWriteback('合成中断');}}),{copy,input}=prepare(f),directories=readdirSync(f.copies);
    expect(()=>f.store.confirmWriteback(input)).toThrow('合成中断');expect(f.store.publicCopy(copy.copyId).state).toBe('recovery_required');
    expect(f.store.receiveRevision(f.revision)).toMatchObject({copyId:copy.copyId,state:'recovery_required'});expect(readdirSync(f.copies)).toEqual(directories);
    const reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.deviceId);expect(reopened.recover(copy.copyId)).toMatchObject({state:'rolled_back'});expect(f.originalText()).toBe('合成本机原稿\n');expect(f.readonlyText()).toBe('只读合成资料，不得修改\n');expect(reopened.revision(copy.copyId)).toEqual(f.revision);expect(reopened.execution(copy.copyId)).toBeUndefined();
  });
  it('does not overwrite an external edit made after an interrupted original write',()=>{
    const f=fixture({fault:stage=>{if(stage==='file-applied')throw new InterruptedWorkspaceWriteback('合成中断');}}),{copy,input}=prepare(f);expect(()=>f.store.confirmWriteback(input)).toThrow();writeFileSync(join(f.original,documentPath),'中断后本人新改');expect(()=>f.store.recover(copy.copyId)).toThrow('外部修改');expect(f.originalText()).toBe('中断后本人新改');expect(f.store.publicCopy(copy.copyId).state).toBe('recovery_required');
  });
  it('preserves the existing AI-run adoption path and does not reinterpret a manual receipt as run evidence',()=>{
    const f=fixture(),copy=f.store.createCopy(f.binding.bindingId),runId=randomUUID();f.store.setRun(copy.copyId,{runId,taskId:f.revision.taskId,documentPath});
    const tool=f.store.tools(copy.copyId,f.ownerId,{baseManifestHash:copy.baseManifestHash,files:copy.files});tool({action:'write',path:documentPath,content:'合成已有AI运行成果'});
    const proposal=f.store.propose(copy.copyId),input={copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:f.ownerId,confirmation:'WRITE_BACK' as const};
    expect(f.store.revision(copy.copyId)).toBeUndefined();expect(()=>f.store.confirmWriteback({...input,revision:f.revision})).toThrow('须先采纳');
    expect(f.store.confirmWriteback({...input,adoption:{runId,taskId:f.revision.taskId,versionId:randomUUID(),versionHash:'f'.repeat(64),documentHash:hash('合成已有AI运行成果')}})).toMatchObject({state:'applied'});expect(f.originalText()).toBe('合成已有AI运行成果');
  });
});

describe('DeviceClient workspaceRevision exact response validation',()=>{
  it.each(['deviceId','bindingId','taskId','versionId'] as const)('rejects a response for a different %s',async field=>{
    const f=fixture(),c=client(f,{...f.revision,[field]:randomUUID()});await expect(c.api.workspaceRevision(f.binding.bindingId,f.revision.taskId,f.revision.versionId)).rejects.toThrow('不属于');expect(c.calls).toHaveLength(1);
  });
  it.each([
    ['content',(r:LocalWorkspaceRevision)=>({...r,content:'错稿'})],
    ['versionHash',(r:LocalWorkspaceRevision)=>({...r,versionHash:'b'.repeat(64)})],
    ['absolute path',(r:LocalWorkspaceRevision)=>({...r,documentPath:'/tmp/escape.md'})],
    ['unknown field',(r:LocalWorkspaceRevision)=>({...r,command:'write-original'})],
  ] as const)('rejects malformed %s response evidence',async(_label,patch)=>{
    const f=fixture(),c=client(f,patch(f.revision));await expect(c.api.workspaceRevision(f.binding.bindingId,f.revision.taskId,f.revision.versionId)).rejects.toThrow();expect(f.store.listCopies()).toEqual([]);
  });
  it('keeps owner/path/base validation at the private binding boundary after authenticated transport',async()=>{
    for(const patch of [{ownerId:'someone-else'},{documentPath:readOnlyPath},{baseManifestHash:'e'.repeat(64)}]){
      const f=fixture(),c=client(f,{...f.revision,...patch});const received=await c.api.workspaceRevision(f.binding.bindingId,f.revision.taskId,f.revision.versionId);expect(()=>f.store.receiveRevision(received)).toThrow();expect(f.store.listCopies()).toEqual([]);
    }
  });
  it('refuses invalid request IDs before any outbound call and never retries an HTTP conflict',async()=>{
    const f=fixture(),c=client(f,f.revision);await expect(c.api.workspaceRevision('../outside',f.revision.taskId,f.revision.versionId)).rejects.toThrow();expect(c.calls).toEqual([]);
    const conflict=client(f,{message:'已采纳版本改变'},409);await expect(conflict.api.workspaceRevision(f.binding.bindingId,f.revision.taskId,f.revision.versionId)).rejects.toThrow('HTTP 409');expect(conflict.calls).toHaveLength(1);
  });
  it('accepts a valid fixed document larger than the generic metadata reply limit',async()=>{
    const f=fixture(),revision=changedContent(f.revision,'合成文稿'.repeat(6000));expect(Buffer.byteLength(revision.content)).toBeGreaterThan(16384);expect(localWorkspaceRevisionSchema.safeParse(revision).success).toBe(true);
    const c=client(f,revision);expect(await c.api.workspaceRevision(revision.bindingId,revision.taskId,revision.versionId)).toEqual(revision);expect(c.calls).toHaveLength(1);
  });
  it('accepts the 200,000-byte contract edge even with sixfold JSON escaping, then receives only a copy',async()=>{
    const f=fixture(),revision=changedContent(f.revision,'\u0001'.repeat(200000));
    expect(Buffer.byteLength(revision.content)).toBe(200000);expect(Buffer.byteLength(JSON.stringify(revision))).toBeGreaterThan(1200000);
    const c=client(f,revision),received=await c.api.workspaceRevision(revision.bindingId,revision.taskId,revision.versionId),copy=f.store.receiveRevision(received);
    expect(readFileSync(join(f.store.localDirectory(copy.copyId),documentPath),'utf8')).toBe(revision.content);expect(f.originalText()).toBe('合成本机原稿\n');expect(f.store.execution(copy.copyId)).toBeUndefined();
  });
  it.each([['string length','a'.repeat(200001)],['UTF-8 bytes','中'.repeat(66667)]] as const)('rejects an over-contract %s document despite internally consistent hashes',async(_label,content)=>{
    const f=fixture(),revision=changedContent(f.revision,content),c=client(f,revision);
    await expect(c.api.workspaceRevision(revision.bindingId,revision.taskId,revision.versionId)).rejects.toThrow();expect(()=>f.store.receiveRevision(revision)).toThrow();expect(f.store.listCopies()).toEqual([]);expect(f.originalText()).toBe('合成本机原稿\n');
  });
});
