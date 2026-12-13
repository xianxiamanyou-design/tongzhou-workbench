import {afterEach,expect,it} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,realpathSync} from 'node:fs';
import {chmod,copyFile,link,mkdir,mkdtemp,readFile,readdir,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {Store} from '../apps/server/src/store.js';
import {runtimeReference} from '../apps/server/src/runtime-releases.js';
import {saveDeepSeekAccountSecret,readDeepSeekAccountSecret} from '../apps/worker/src/deepseek-account-secrets.js';
import {saveApiSecret,readApiSecret} from '../apps/worker/src/api-secrets.js';
import {preserveSameMachineConnections} from '../scripts/distribution/upgrade-continuity.js';
import {createDistributionLifecycle} from '../scripts/distribution/lifecycle.js';
import {preflightDistributionData} from '../scripts/distribution/preflight.js';
import {backup,restore} from '../scripts/backup.js';
import type {RuntimeRelease} from '../packages/contracts/src/plugins.js';

// Every grant, account, runtime and acceptance flag below is synthetic. These
// checks never launch a client or promote a synthetic result into real evidence.
const roots:string[]=[],hash=(s:string)=>createHash('sha256').update(s).digest('hex');
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){
  const root=await mkdtemp(join(realpathSync(tmpdir()),'tongzhou-dsh-upgrade-'));roots.push(root);await chmod(root,0o700);
  let machine:string|undefined='a'.repeat(64);
  const lifecycle=createDistributionLifecycle({target:()=> 'darwin-arm64',machineBinding:async()=>machine});
  const options={verifyRelease:async(directory:string)=>{const id=basename(directory);await mkdir(join(directory,'source'),{recursive:true,mode:0o700});
    return {sourceDirectory:join(directory,'source'),manifest:{releaseId:id,version:id,target:'darwin-arm64',sourceHash:hash(id)}};},
    preflight:async(_source:string,data:string)=>preflightDistributionData(data)};
  const old=(await lifecycle.activateDistribution(root,'old',undefined,options)).current;
  return {root,source:old.dataDirectory,old,lifecycle,options,machine:(next:string|undefined)=>machine=next};
}
const identity={deviceId:'local-mac',platform:'darwin' as const,arch:'arm64' as const,upstreamVersion:'synthetic-only',
  binaryHash:hash('signed sample'),policyHash:hash('exact existing policy'),runtimeFingerprint:hash('exact existing runtime')};
async function seed(source:string,provider:'deepseek-account'|'deepseek-official'='deepseek-account',ownerId='owner'){
  const id=randomUUID(),accountId=`synthetic-${id}`,token=`synthetic-token-${id}`;
  const ref=provider==='deepseek-account'?await saveDeepSeekAccountSecret(source,{issuer:'https://platform.deepseek.com',accountId,token},{ownerId,connectionId:id}):
    await saveApiSecret(source,token);
  const at=new Date().toISOString(),db=new Store(join(source,'data'));
  try {
    db.put('user',{id:ownerId,username:ownerId,displayName:ownerId,passwordHash:'synthetic',salt:'synthetic',createdAt:at});
    const release:RuntimeRelease={id:randomUUID(),ownerId,connectionId:id,pluginId:'agent-deepseek-harness',pluginVersion:'0.1.0',contractVersion:'1',
      upstreamVersion:identity.upstreamVersion,digest:hash(id),identity,source:{url:'https://github.com/deepseek-ai/deepseek-harness',publisherId:'deepseek-ai'},
      license:{spdx:'NOASSERTION',sourceUrl:'https://github.com/deepseek-ai/deepseek-harness'},changeKind:'permissions',validationRequirement:'acceptance',createdAt:at};
    const connection={id,ownerId,agent:'deepseek-harness',productId:'deepseek-harness',executionKind:'native-agent',deviceId:'local-mac',
      state:'enabled',health:'ready',releaseState:'ready',realTaskVerified:true,defaultModel:'deepseek-flash',models:[{id:'deepseek-flash',name:'Flash'}],
      deepseek:{provider,model:'deepseek-flash',credentialId:ref,thinking:'disabled',reasoningEffort:'off',maxOutputTokens:2048,streamIdleTimeoutMs:30000},
      ...(provider==='deepseek-account'?{deepseekAccount:{accountId,connectionId:id}}:{}),
      runtimeIdentity:identity,runtimeRef:runtimeReference(release),verificationFingerprint:hash('existing exact proof'),
      capabilityReport:{authentication:'supported',start:'supported',stop:'unknown',reconcile:'unknown'},
      deviceGrant:{approvalId:'never-replay'},configVersion:7,deepseekRevision:9,createdAt:at};
    db.put('agent_connection',connection);db.put('runtime_release',release);
    db.put('runtime_selection',{id:`runtime-selection:${id}`,ownerId,connectionId:id,stable:runtimeReference(release),history:[],generation:3,selectedAt:at,state:'active'});
    return {id,ref,ownerId,accountId,token,connection,release};
  }finally{db.close();}
}
function edit(source:string,kind:string,id:string,patch:Record<string,unknown>){const db=new Store(join(source,'data'));try{db.put(kind,{...db.get<any>(kind,id),...patch});}finally{db.close();}}
function get(source:string,kind:string,id:string){const db=new Store(join(source,'data'));try{return db.get<any>(kind,id);}finally{db.close();}}
async function restored(f:Awaited<ReturnType<typeof fixture>>){
  const target=join(f.root,'候选 数据 空格');await mkdir(join(target,'data'),{recursive:true,mode:0o700});
  await copyFile(join(f.source,'data/workbench.sqlite'),join(target,'data/workbench.sqlite'));
  const db=new Store(join(target,'data'));try{
    for(const c of db.all<any>('agent_connection'))db.put('agent_connection',{...c,health:'unchecked',releaseState:'verification_only',realTaskVerified:false,deviceGrant:undefined});
    for(const r of db.all<any>('runtime_selection'))db.put('runtime_selection',{...r,state:'needs-recheck'});
  }finally{db.close();}return target;
}
async function selectedToken(root:string,s:Awaited<ReturnType<typeof seed>>){return s.connection.deepseek.provider==='deepseek-account'?
  readDeepSeekAccountSecret(root,s.ref,{ownerId:s.ownerId,connectionId:s.id,accountId:s.accountId}):readApiSecret(root,s.ref);}

it('same-install carries only selected DSH and API ciphertexts, preserving IDs, model, billing, runtime and unknown capabilities',async()=>{
  const f=await fixture(),account=await seed(f.source),second=await seed(f.source,'deepseek-account','second'),official=await seed(f.source,'deepseek-official');
  const modelRef=await saveApiSecret(f.source,'synthetic-other-model-api');
  const pendingApi=await saveApiSecret(f.source,'synthetic-unconsumed-api');
  const pendingAccount=await saveDeepSeekAccountSecret(f.source,{issuer:'https://platform.deepseek.com',accountId:'pending',token:'synthetic-pending'},
    {ownerId:account.ownerId,connectionId:randomUUID()});
  const db=new Store(join(f.source,'data'));try{
    db.put('agent_connection',{id:'existing-model-api',ownerId:'owner',agent:'model-api',state:'enabled',health:'ready',deviceId:'local-mac',
      runtimeIdentity:identity,api:{credentialRef:modelRef},defaultModel:'keep-model',realTaskVerified:true});
    db.put('runtime_evidence',{id:'synthetic-unchanged-evidence',connectionId:account.id,simulated:true,note:'existing synthetic record only'});
  }finally{db.close();}
  // Unrelated entries are not even traversed; no secrets directory sweep.
  await symlink('missing-unrelated',join(f.source,'dsh-account-secrets','unrelated-link'));
  await symlink('missing-unrelated',join(f.source,'api-secrets','unrelated-link'));
  const target=await restored(f),before=await readFile(join(f.source,'data/workbench.sqlite'));
  const result=await preserveSameMachineConnections(f.source,target);
  expect(result).toMatchObject({mode:'same-machine',preservedConnections:4,needsRecheck:[]});
  for(const s of [account,second,official]){
    const {deviceGrant:_,...expected}=s.connection;
    expect(get(target,'agent_connection',s.id)).toEqual(expected);
    expect(await selectedToken(target,s)).toBe(s.token);
    expect(get(target,'runtime_release',s.release.id)).toEqual(s.release);
    expect(get(target,'runtime_selection',`runtime-selection:${s.id}`)).toEqual(get(f.source,'runtime_selection',`runtime-selection:${s.id}`));
  }
  expect(get(target,'runtime_evidence','synthetic-unchanged-evidence')).toEqual(get(f.source,'runtime_evidence','synthetic-unchanged-evidence'));
  expect((await readdir(join(target,'dsh-account-secrets'))).sort()).toEqual([account.ref,second.ref,'master.key'].sort());
  expect((await readdir(join(target,'api-secrets'))).sort()).toEqual([official.ref,modelRef,'master.key'].sort());
  expect(await readApiSecret(target,modelRef)).toBe('synthetic-other-model-api');
  expect(existsSync(join(target,'api-secrets',pendingApi))).toBe(false);
  expect(existsSync(join(target,'dsh-account-secrets',pendingAccount))).toBe(false);
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(before);
});

it('a real portable backup/restore excludes both DSH credential stores and cancels unconsumed authorization',async()=>{
  const f=await fixture(),s=await seed(f.source);await seed(f.source,'deepseek-official');
  const db=new Store(join(f.source,'data'));try{db.put('deepseek_account_authorization',{id:randomUUID(),ownerId:s.ownerId,state:'authorized',credentialId:s.ref,mayBeRunning:false});}finally{db.close();}
  const saved=join(f.root,'portable'),target=join(f.root,'portable-restored');await backup(f.source,saved);await restore(saved,target);
  for(const base of [saved,target])for(const dir of ['dsh-account-secrets','api-secrets'])expect(existsSync(join(base,dir))).toBe(false);
  expect(get(target,'agent_connection',s.id)).toMatchObject({id:s.id,defaultModel:'deepseek-flash',health:'unchecked'});
  expect(get(target,'runtime_selection',`runtime-selection:${s.id}`).state).toBe('needs-recheck');
  await expect(selectedToken(target,s)).rejects.toThrow();
  const copy=new Store(join(target,'data'));try{expect(copy.all<any>('deepseek_account_authorization')).toMatchObject([{state:'expired',mayBeRunning:false}]);expect(copy.all<any>('deepseek_account_authorization')[0].credentialId).toBeUndefined();}finally{copy.close();}
});

it.each(['different','unavailable','legacy','rollback'] as const)('%s activation never copies DSH authorization',async mode=>{
  const f=await fixture(),s=await seed(f.source);await seed(f.source,'deepseek-official');
  if(mode==='different')f.machine('b'.repeat(64));if(mode==='unavailable')f.machine(undefined);
  if(mode==='legacy')await rm(join(f.root,'activations',`${f.old.activationId}.continuity.json`));
  const next=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
  const result=mode==='rollback'?(await f.lifecycle.rollbackDistribution(f.root,f.old.activationId,f.options)).current:next;
  expect(result.continuity?.mode).toBe('recheck');
  for(const dir of ['dsh-account-secrets','api-secrets'])expect(existsSync(join(result.dataDirectory,dir))).toBe(false);
  expect(get(result.dataDirectory,'agent_connection',s.id)).toMatchObject({health:'unchecked'});
  expect(get(result.dataDirectory,'runtime_selection',`runtime-selection:${s.id}`).state).toBe('needs-recheck');
  await expect(selectedToken(result.dataDirectory,s)).rejects.toThrow();
  expect(await selectedToken(f.source,s)).toBe(s.token);
});

it.each(['directory','master','ciphertext'] as const)('missing %s keeps the original DSH identity but requires reauthorization',async part=>{
  const f=await fixture(),s=await seed(f.source),target=await restored(f);
  await rm(join(f.source,'dsh-account-secrets',...(part==='directory'?[]:[part==='master'?'master.key':s.ref])),{recursive:part==='directory'});
  const result=await preserveSameMachineConnections(f.source,target);
  expect(result).toMatchObject({preservedConnections:0,needsRecheck:['deepseek-harness']});
  expect(get(target,'agent_connection',s.id)).toMatchObject({id:s.id,ownerId:s.ownerId,deepseek:s.connection.deepseek,deepseekAccount:s.connection.deepseekAccount,
    health:'unchecked',releaseState:'verification_only',realTaskVerified:false,capabilityReport:{authentication:'unknown',start:'unknown'},
    recheckReason:{code:'identity-unavailable',detail:expect.stringContaining('重新授权')}});
  expect(get(target,'runtime_selection',`runtime-selection:${s.id}`).state).toBe('needs-recheck');
  expect(existsSync(join(target,'dsh-account-secrets'))).toBe(false);
});

it.each(['ciphertext','master','owner-binding','account-binding','connection-binding','reference'] as const)('rejects %s tampering without changing source or selected installation',async mode=>{
  const f=await fixture(),s=await seed(f.source);
  if(mode==='ciphertext'||mode==='master')await writeFile(join(f.source,'dsh-account-secrets',mode==='master'?'master.key':s.ref),Buffer.alloc(32,1));
  if(mode==='owner-binding'){
    const db=new Store(join(f.source,'data'));try{db.put('user',{id:'other',createdAt:new Date().toISOString()});}finally{db.close();}
    edit(f.source,'agent_connection',s.id,{ownerId:'other'});
  }
  if(mode==='account-binding')edit(f.source,'agent_connection',s.id,{deepseekAccount:{accountId:'other-account',connectionId:s.id}});
  if(mode==='connection-binding')edit(f.source,'agent_connection',s.id,{deepseekAccount:{accountId:s.accountId,connectionId:randomUUID()}});
  if(mode==='reference')edit(f.source,'agent_connection',s.id,{deepseek:{...s.connection.deepseek,credentialId:'../../outside'}});
  const target=await restored(f),before=await readFile(join(f.source,'data/workbench.sqlite')),targetBefore=await readFile(join(target,'data/workbench.sqlite')),
    pointer=await readFile(join(f.root,'current.json'));
  await expect(preserveSameMachineConnections(f.source,target)).rejects.toThrow();
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(before);
  expect(await readFile(join(target,'data/workbench.sqlite'))).toEqual(targetBefore);
  expect(await readFile(join(f.root,'current.json'))).toEqual(pointer);
  expect(existsSync(join(target,'dsh-account-secrets'))).toBe(false);
});

it.each(['symlink','hardlink','directory-link','permissions'] as const)('rejects source %s instead of treating it as missing authorization',async mode=>{
  const f=await fixture(),s=await seed(f.source),target=await restored(f),path=join(f.source,'dsh-account-secrets',s.ref);
  if(mode==='symlink'){await rename(path,`${path}.original`);await symlink(`${path}.original`,path);}
  if(mode==='hardlink')await link(path,`${path}.second`);
  if(mode==='directory-link'){await rename(join(f.source,'dsh-account-secrets'),join(f.source,'original-secrets'));await symlink(join(f.source,'original-secrets'),join(f.source,'dsh-account-secrets'));}
  if(mode==='permissions')await chmod(path,0o644);
  await expect(preserveSameMachineConnections(f.source,target)).rejects.toThrow();
  expect(existsSync(join(target,'dsh-account-secrets'))).toBe(false);
});

it('rejects another original connection ciphertext even when the visible owner/account binding is unchanged',async()=>{
  const f=await fixture(),s=await seed(f.source);
  const otherRef=await saveDeepSeekAccountSecret(f.source,{issuer:'https://platform.deepseek.com',accountId:s.accountId,token:'synthetic-other-connection'},
    {ownerId:s.ownerId,connectionId:randomUUID()});
  edit(f.source,'agent_connection',s.id,{deepseek:{...s.connection.deepseek,credentialId:otherRef}});
  const target=await restored(f),before=await readFile(join(target,'data/workbench.sqlite'));
  await expect(preserveSameMachineConnections(f.source,target)).rejects.toThrow('匹配的本机账号授权');
  expect(await readFile(join(target,'data/workbench.sqlite'))).toEqual(before);
  expect(existsSync(join(target,'dsh-account-secrets'))).toBe(false);
  expect(await selectedToken(f.source,s)).toBe(s.token);
});

it.each(['master','ciphertext','directory-link'] as const)('rejects target %s conflict before copying another selected secret',async mode=>{
  const f=await fixture(),s=await seed(f.source),target=await restored(f),dir=join(target,'dsh-account-secrets');
  if(mode==='directory-link')await symlink(join(f.source,'dsh-account-secrets'),dir);
  else {await mkdir(dir,{mode:0o700});await writeFile(join(dir,mode==='master'?'master.key':s.ref),'existing target value',{mode:0o600});}
  const before=await readFile(join(target,'data/workbench.sqlite'));
  await expect(preserveSameMachineConnections(f.source,target)).rejects.toThrow();
  expect(await selectedToken(f.source,s)).toBe(s.token);
  expect(await readFile(join(target,'data/workbench.sqlite'))).toEqual(before);
  if(mode!=='directory-link')expect(await readFile(join(dir,mode==='master'?'master.key':s.ref),'utf8')).toBe('existing target value');
});

it.each(['acceptance-alias','candidate-alias','archived','disabled','disabled-owner','remote','non-native'] as const)('does not inspect or copy %s DSH credentials',async mode=>{
  const f=await fixture(),s=await seed(f.source);
  const patch=mode==='acceptance-alias'?{runtimeAcceptanceId:'candidate'}:mode==='candidate-alias'?{runtimeCandidateFor:randomUUID()}:
    mode==='archived'||mode==='disabled'?{state:mode}:mode==='remote'?{deviceId:randomUUID(),deviceLocalConnectionId:randomUUID()}:
    mode==='non-native'?{executionKind:'external-agent'}:{};
  edit(f.source,'agent_connection',s.id,patch);
  if(mode==='disabled-owner')edit(f.source,'user',s.ownerId,{disabledAt:new Date().toISOString()});
  // A forbidden source may even be malformed; selecting it would fail this test.
  await writeFile(join(f.source,'dsh-account-secrets',s.ref),'do not inspect');
  const target=await restored(f),result=await preserveSameMachineConnections(f.source,target);
  expect(result.preservedConnections).toBe(0);expect(existsSync(join(target,'dsh-account-secrets'))).toBe(false);
  expect(get(target,'agent_connection',s.id).health).toBe('unchecked');
  expect(get(target,'runtime_selection',`runtime-selection:${s.id}`).state).toBe('needs-recheck');
});

it('lifecycle refuses a changed DSH ciphertext without publishing the new version',async()=>{
  const f=await fixture(),s=await seed(f.source),pointer=await readFile(join(f.root,'current.json'));
  await writeFile(join(f.source,'dsh-account-secrets',s.ref),'synthetic invalid ciphertext');
  const before=await readFile(join(f.source,'data/workbench.sqlite'));
  await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow();
  expect(await readFile(join(f.root,'current.json'))).toEqual(pointer);
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(before);
});

it.each(['local-mac',undefined])('retains a model-api local routing value of %s alongside DSH without assuming the OS',async deviceId=>{
  const f=await fixture();await seed(f.source,'deepseek-official');
  const ref=await saveApiSecret(f.source,'synthetic-existing-model-api'),db=new Store(join(f.source,'data'));
  try{db.put('agent_connection',{id:'existing-model-api',ownerId:'owner',agent:'model-api',state:'enabled',health:'ready',deviceId,
    runtimeIdentity:identity,api:{credentialRef:ref},defaultModel:'original-model'});}finally{db.close();}
  const target=await restored(f),result=await preserveSameMachineConnections(f.source,target);
  expect(result).toMatchObject({preservedConnections:2,needsRecheck:[]});
  expect(await readApiSecret(target,ref)).toBe('synthetic-existing-model-api');
  expect(get(target,'agent_connection','existing-model-api')).toMatchObject({health:'ready',defaultModel:'original-model'});
  expect(get(target,'agent_connection','existing-model-api').deviceId).toBe(deviceId);
});

it.each(['missing','tampered','conflict'] as const)('handles DSH official API %s without falling back to the account provider',async mode=>{
  const f=await fixture(),s=await seed(f.source,'deepseek-official'),target=await restored(f);
  if(mode==='missing')await rm(join(f.source,'api-secrets',s.ref));
  if(mode==='tampered')await writeFile(join(f.source,'api-secrets',s.ref),'broken-ciphertext');
  if(mode==='conflict'){await mkdir(join(target,'api-secrets'),{mode:0o700});await writeFile(join(target,'api-secrets',s.ref),'keep-existing',{mode:0o600});}
  if(mode==='missing'){
    expect(await preserveSameMachineConnections(f.source,target)).toMatchObject({preservedConnections:0,needsRecheck:['deepseek-harness']});
    expect(get(target,'agent_connection',s.id)).toMatchObject({health:'unchecked',releaseState:'verification_only',deepseek:s.connection.deepseek});
  }else await expect(preserveSameMachineConnections(f.source,target)).rejects.toThrow();
  expect(existsSync(join(target,'dsh-account-secrets'))).toBe(false);
});
