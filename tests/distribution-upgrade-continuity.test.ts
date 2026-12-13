import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {chmod,link,lstat,mkdir,mkdtemp,readFile,readdir,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {Store} from '../apps/server/src/store.js';
import {createDistributionLifecycle,distributionStatus} from '../scripts/distribution/lifecycle.js';
import {preflightDistributionData} from '../scripts/distribution/preflight.js';
import {installationMachineBinding,preserveSameMachineConnections,assertSameSourceZCodeRescueAvailable,inspectSameSourceZCodeRescueInput,type SameMachineHostRoots} from '../scripts/distribution/upgrade-continuity.js';
import * as rescueRegistration from '../scripts/distribution/zcode-rescue-registration.js';
import * as maintenanceDeployment from '../scripts/distribution/legacy-zcode-deployment.js';
import * as zcodeHostMigration from '../scripts/distribution/zcode-host-migration.js';
import * as zcodeUsageContinuity from '../scripts/distribution/zcode-usage-continuity.js';
import * as zcodePublisher from '../apps/worker/src/zcode-publisher.js';
import {saveApiSecret,readApiSecret} from '../apps/worker/src/api-secrets.js';
import {Engine} from '../apps/server/src/engine.js';
import {Collab} from '../apps/server/src/collab.js';
import {Auth} from '../apps/server/src/auth.js';
import {AgentGateway} from '../apps/server/src/agent-gateway.js';
import {runtimeReference} from '../apps/server/src/runtime-releases.js';
import type {RuntimeRelease} from '../packages/contracts/src/plugins.js';

vi.mock('../apps/worker/src/qoder-process.js',async()=>({qoderRelease:'1.1.63',qoderBinaryHash:(await import('node:crypto')).createHash('sha256').update('synthetic reviewed Qoder').digest('hex')}));
const roots:string[]=[],hash=(s:string)=>createHash('sha256').update(s).digest('hex');
// These lifecycle fixtures have a mocked Host, not a compiled official client.
// Real bounded file continuity is covered independently in its own test file.
beforeEach(()=>{vi.spyOn(zcodeUsageContinuity,'preserveZCodeUsageClient').mockResolvedValue({hash:hash('synthetic compiled client'),sourceHash:hash('synthetic entry'),bytes:1,reused:false});});
afterEach(async()=>{vi.restoreAllMocks();for(const r of roots.splice(0))await rm(r,{recursive:true,force:true});});
async function file(path:string,body:string|Buffer,mode=0o600){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,body,{mode});await chmod(path,mode);}
// These component fixtures parse the real discovery schema but mock the
// separate migrator. Full asset/policy verification has its own Host tests.
function syntheticHostRegistration(version:1|2=1) {return JSON.stringify({version,hostDirectory:'zcode-host-stable-1234abcd-recovery',
 ...(version===2?{policyContract:'agent-execution-policy-v2',policyHash:hash('synthetic policy')}:{}),
 files:[{path:'apps/worker/src/zcode-runtime.ts',hash:hash('synthetic source')}]});}
async function fixture(){
 const root=await mkdtemp(join(realpathSync(tmpdir()),'tongzhou-continuity-'));roots.push(root);await chmod(root,0o700);
 let machine:string|undefined='a'.repeat(64),oldSource=hash('old');
 const lifecycle=createDistributionLifecycle({target:()=> 'darwin-arm64',machineBinding:async()=>machine});
 const options={verifyRelease:async(directory:string)=>{const id=basename(directory);await mkdir(join(directory,'source'),{recursive:true,mode:0o700});return {sourceDirectory:join(directory,'source'),manifest:{releaseId:id,version:id,target:'darwin-arm64',sourceHash:id==='old'?oldSource:hash(id)}};},preflight:async(_source:string,data:string)=>preflightDistributionData(data)};
 const old=(await lifecycle.activateDistribution(root,'old',undefined,options)).current;
 return {root,old,lifecycle,options,machine:(v:string|undefined)=>machine=v,changedOld:()=>oldSource=hash('different old program')};
}
async function seed(root:string){
 const store=new Store(join(root,'data')),user='test-owner',at=new Date().toISOString();
 const identity={deviceId:'local-mac',platform:'darwin' as const,arch:'arm64' as const,upstreamVersion:'test',binaryHash:hash('official'),policyHash:hash('old exact policy'),runtimeFingerprint:hash('old exact identity')};
 store.put('user',{id:user,username:'owner',displayName:'Owner',passwordHash:'test-only',salt:'test-only',createdAt:at});
 store.put('project',{id:'project',name:'Project',visibility:'private',ownerId:user,createdAt:at});
 store.put('task',{id:randomUUID(),projectId:'project',ownerId:user,kind:'document',title:'Test',state:'draft',createdAt:at});
 for(const agent of ['codex','hermes','qoder-cn','zcode','model-api'])store.put('agent_connection',{id:agent,ownerId:user,agent,name:agent,health:'ready',state:'enabled',deviceId:'local-mac',realTaskVerified:true,releaseState:'ready',verificationFingerprint:hash(agent),runtimeIdentity:identity,deviceGrant:{approvalId:'old-runtime-permit'}});
 const release:RuntimeRelease={id:randomUUID(),ownerId:user,connectionId:'codex',pluginId:'agent-codex',pluginVersion:'0.1.0',contractVersion:'1',upstreamVersion:'test',digest:hash('stable release'),identity,source:{url:'https://github.com/openai/codex',publisherId:'openai'},license:{spdx:'NOASSERTION',sourceUrl:'https://github.com/openai/codex'},changeKind:'permissions',validationRequirement:'acceptance',createdAt:at};
 store.put('runtime_release',release);store.put('runtime_selection',{id:'runtime-selection:codex',ownerId:user,connectionId:'codex',stable:runtimeReference(release),history:[],generation:1,selectedAt:at,state:'active'});
 store.put('agent_connection',{...store.get<any>('agent_connection','codex'),runtimeRef:runtimeReference(release)});
 store.put('run',{id:randomUUID(),state:'running'});store.put('execution_request',{id:randomUUID(),state:'pending'});
 const device=randomUUID(),pair=randomUUID();
 store.put('execution_device',{id:device,ownerId:user,state:'active',pairingId:pair,tokenHash:hash('device'),seenEpoch:'old-epoch',lastSequence:7});
 store.put('device_pairing',{id:pair,ownerId:user,deviceId:device,closed:true,epoch:'old-epoch',tokenHash:hash('pair')});
 store.close();
 const ref=await saveApiSecret(root,'synthetic-key-for-upgrade-test');
 const next=new Store(join(root,'data'));const api=next.get<any>('agent_connection','model-api');next.put('agent_connection',{...api,api:{credentialRef:ref}});next.close();
 await file(join(root,'tools/qoder-cn-1.1.63/qoderclicn'),'synthetic reviewed Qoder',0o700);
 await file(join(root,'agent-profiles/qoder-cn/.auth/user'),'{"syntheticLogin":"preserved"}');
 await file(join(root,'agent-profiles/qoder-cn/settings.json'),'{"extensions":"must not migrate"}');
 await file(join(root,'agent-profiles/qoder-cn/logs/old.log'),'old runtime log',0o644);
 await symlink('old.log',join(root,'agent-profiles/qoder-cn/logs/latest'));
 await file(join(root,'proofs/qoder-offline-policy.json'),'{"historical":true}');
 // Do not fabricate a deployment. Without an exact registered Host the
 // restored ZCode connection remains unavailable, while other identities stay.
 return {user,identity,ref,release};
}

it('same-machine upgrades preserve exact native identities and platform login files without replaying permissions',async()=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory),before=await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'));
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(result.continuity).toMatchObject({mode:'same-machine',preservedConnections:4,needsRecheck:['zcode']});
 expect(await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'))).toEqual(before);
 const db=new Store(join(result.dataDirectory,'data'));
 try{
  for(const name of ['codex','hermes','qoder-cn','model-api']){
   expect(db.get<any>('agent_connection',name)).toMatchObject({health:'ready',runtimeIdentity:s.identity,verificationFingerprint:hash(name)});
   expect(db.get<any>('agent_connection',name).deviceGrant).toBeUndefined();
  }
  expect(db.get<any>('agent_connection','zcode')).toMatchObject({health:'unchecked',releaseState:'verification_only',realTaskVerified:false,recheckReason:{code:'identity-unavailable'}});
  expect(db.get<any>('runtime_selection','runtime-selection:codex')).toMatchObject({state:'active',stable:runtimeReference(s.release),history:[],generation:1});
  expect(db.get('runtime_release',s.release.id)).toEqual(s.release);
  // Continuity never issues a new success, changes the bound policy or labels
  // the candidate platform as an already accepted upstream runtime.
  expect(db.all('runtime_evidence')).toHaveLength(0);
  expect(db.all<any>('execution_device')).toMatchObject([{state:'active',lastSequence:7,tokenHash:hash('device')}]);
  expect(db.all<any>('execution_device')[0].seenEpoch).toBeUndefined();
  expect(db.all<any>('run')).toMatchObject([{state:'unknown'}]);expect(db.all<any>('execution_request')).toMatchObject([{state:'expired'}]);
 }finally{db.close();}
 expect(await readApiSecret(result.dataDirectory,s.ref)).toBe('synthetic-key-for-upgrade-test');
 expect(await readFile(join(result.dataDirectory,'agent-profiles/qoder-cn/.auth/user'),'utf8')).toContain('preserved');
 expect(existsSync(join(result.dataDirectory,'agent-profiles/qoder-cn/settings.json'))).toBe(false);
 expect(existsSync(join(result.dataDirectory,'agent-profiles/qoder-cn/logs'))).toBe(false);
 expect(await readFile(join(result.dataDirectory,'tools/qoder-cn-1.1.63/qoderclicn'),'utf8')).toBe('synthetic reviewed Qoder');
 expect(existsSync(join(result.dataDirectory,'zcode-host-deployment.json'))).toBe(false);
 expect(existsSync(join(f.root,'backups',result.backupId!,'api-secrets'))).toBe(false);
});

it.each(['different','unavailable','legacy'] as const)('%s machine binding uses restored revocation and does not copy credentials',async mode=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),'{"syntheticUntrustedHost":true}');
 const hostMigration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockRejectedValue(Error('must not run without continuity'));
 if(mode==='different')f.machine('b'.repeat(64));else if(mode==='unavailable')f.machine(undefined);
 else await rm(join(f.root,'activations',`${f.old.activationId}.continuity.json`));
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(hostMigration).not.toHaveBeenCalled();
 expect(result.continuity?.mode).toBe('recheck');expect(existsSync(join(result.dataDirectory,'api-secrets'))).toBe(false);
 const db=new Store(join(result.dataDirectory,'data'));try{expect(db.all<any>('agent_connection').every(c=>c.health==='unchecked')).toBe(true);expect(db.all<any>('execution_device')).toMatchObject([{state:'revoked',tokenHash:''}]);}finally{db.close();}
});

it.skipIf(process.platform!=='darwin')('same-install upgrade carries only the ZCode artifact location, without opening its image or copying verification state',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const imagePath=join(f.root,'未下载的 官方镜像.dmg'),reference=JSON.stringify({format:1,imagePath});
 await file(join(f.old.dataDirectory,'proofs/zcode-publisher-source.json'),reference);
 const status={format:1,id:randomUUID(),ownerPid:process.pid,imagePath,imageHash:'0'.repeat(64),mountDev:0,mountIno:0,phase:'complete',code:'publisher-verified'};
 await file(join(f.old.dataDirectory,'proofs/zcode-publisher-check/status.json'),JSON.stringify(status));
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(await readFile(join(result.dataDirectory,'proofs/zcode-publisher-source.json'),'utf8')).toBe(reference);
 expect(existsSync(imagePath)).toBe(false);
 expect(existsSync(join(result.dataDirectory,'proofs/zcode-publisher-check'))).toBe(false);
 const db=new Store(join(result.dataDirectory,'data'));
 try{expect(db.all('runtime_evidence')).toHaveLength(0);expect(db.get<any>('agent_connection','zcode').realTaskVerified).toBe(false);}finally{db.close();}
 const rolled=(await f.lifecycle.rollbackDistribution(f.root,f.old.activationId,f.options)).current;
 expect(existsSync(join(rolled.dataDirectory,'proofs/zcode-publisher-source.json'))).toBe(false);
 expect(await readFile(join(result.dataDirectory,'proofs/zcode-publisher-source.json'),'utf8')).toBe(reference);
});

it.skipIf(process.platform!=='darwin').each(['invalid-reference','unknown-check','unknown-without-reference'] as const)('ZCode %s stops continuity before Host maintenance and preserves the current installation',async mode=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const imagePath=join(f.root,'官方镜像.dmg');
 if(mode!=='unknown-without-reference')await file(join(f.old.dataDirectory,'proofs/zcode-publisher-source.json'),JSON.stringify(mode==='invalid-reference'?{format:1,imagePath,passed:true}:{format:1,imagePath}));
 if(mode!=='invalid-reference')await file(join(f.old.dataDirectory,'proofs/zcode-publisher-check/.lock'),JSON.stringify({id:randomUUID(),ownerPid:process.pid}));
 const before=await readFile(join(f.root,'current.json')),oldDB=await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'));
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost');
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow();
 expect(migration).not.toHaveBeenCalled();
 expect(await readFile(join(f.root,'current.json'))).toEqual(before);
 expect(await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'))).toEqual(oldDB);
 expect(existsSync(imagePath)).toBe(false);
});

it.skipIf(process.platform!=='darwin')('an artifact location edited during final status observation refuses upgrade without overwriting either installation',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const referencePath=join(f.old.dataDirectory,'proofs/zcode-publisher-source.json');
 const changed=JSON.stringify({format:1,imagePath:join(f.root,'改过的 镜像.dmg')});
 await file(referencePath,JSON.stringify({format:1,imagePath:join(f.root,'原来的 镜像.dmg')}));
 await mkdir(join(f.old.dataDirectory,'proofs/zcode-publisher-check'),{mode:0o700});
 const observe=zcodePublisher.inspectZCodePublisherSource;let calls=0;
 vi.spyOn(zcodePublisher,'inspectZCodePublisherSource').mockImplementation(async root=>{
  const result=await observe(root);if(++calls===2)await writeFile(referencePath,changed);return result;
 });
 const before=await readFile(join(f.root,'current.json')),oldDB=await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'));
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost');
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow();
 expect(calls).toBe(2);expect(migration).not.toHaveBeenCalled();
 expect(await readFile(join(f.root,'current.json'))).toEqual(before);
 expect(await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'))).toEqual(oldDB);
 expect(await readFile(referencePath,'utf8')).toBe(changed);
});

it('rollback revokes even on the same machine and retains all newer files',async()=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory);
 const newer=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 const result=(await f.lifecycle.rollbackDistribution(f.root,f.old.activationId,f.options)).current;
 expect(result.continuity?.mode).toBe('recheck');expect(existsSync(join(result.dataDirectory,'api-secrets'))).toBe(false);
 expect(await readApiSecret(newer.dataDirectory,s.ref)).toBe('synthetic-key-for-upgrade-test');
 expect((await distributionStatus(f.root)).history).toHaveLength(3);
});

it('a modified old release cannot confer connection continuity',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);f.changedOld();
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),'{"syntheticUntrustedHost":true}');
 const hostMigration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockRejectedValue(Error('must not run with replaced old release'));
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(hostMigration).not.toHaveBeenCalled();
 expect(result.continuity?.mode).toBe('recheck');expect(existsSync(join(result.dataDirectory,'api-secrets'))).toBe(false);
});

it('a mismatched continuity receipt fails before copying credentials or changing the pointer',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const path=join(f.root,'activations',`${f.old.activationId}.continuity.json`),receipt=JSON.parse(await readFile(path,'utf8'));
 await writeFile(path,JSON.stringify({...receipt,sourceHash:hash('another activation')}));
 const pointer=await readFile(join(f.root,'current.json'));
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow('版本记录身份不一致');
 expect(await readFile(join(f.root,'current.json'))).toEqual(pointer);
});

it('machine identity is checked again immediately before publishing the candidate',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);const pointer=await readFile(join(f.root,'current.json'));
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,{...f.options,preflight:async(source,data)=>{const report=await f.options.preflight(source,data);f.machine('b'.repeat(64));return report;}})).rejects.toThrow('本机身份在升级期间改变');
 expect(await readFile(join(f.root,'current.json'))).toEqual(pointer);
});

it('candidate failure never moves the current pointer or alters original credentials',async()=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory),pointer=await readFile(join(f.root,'current.json'));
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,{...f.options,preflight:async()=>{throw Error('synthetic preflight failure');}})).rejects.toThrow('synthetic preflight failure');
 expect(await readFile(join(f.root,'current.json'))).toEqual(pointer);
 expect(await readApiSecret(f.old.dataDirectory,s.ref)).toBe('synthetic-key-for-upgrade-test');
});

it.each(['link','changed-binary','active-profile'] as const)('refuses unsafe %s migration and leaves the prior installation selected',async mode=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory);
 if(mode==='link')await symlink(join(f.old.dataDirectory,'api-secrets',s.ref),join(f.old.dataDirectory,'agent-profiles/qoder-cn/.auth/linked'));
 if(mode==='changed-binary')await writeFile(join(f.old.dataDirectory,'tools/qoder-cn-1.1.63/qoderclicn'),'unreviewed binary');
 if(mode==='active-profile')await file(join(f.old.dataDirectory,'agent-profiles/qoder-cn/.auth/auth.db-wal'),'unfinished write');
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow();
 expect((await distributionStatus(f.root)).current?.activationId).toBe(f.old.activationId);
});

it('same-machine OAuth/Agent identities survive; pending authorizations and tokens in backups remain revoked',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const engine=new Engine(f.old.dataDirectory,()=>{throw Error('禁止模型调用');},true),collab=new Collab(engine,new Auth(engine.store)),gateway=new AgentGateway(engine,collab);
 const enrollment=gateway.prepare('test-owner',{name:'Test external',agentLabel:'Test',projectIds:['project'],scopes:['project.read']});
 const clientSecret=randomBytes(32).toString('hex'),claimed=gateway.claim({enrollmentId:enrollment.enrollmentId,token:enrollment.token,clientId:randomUUID(),clientSecret,platform:'darwin'});
 const id=randomUUID(),token=hash('OAuth token');
 engine.store.put('agent_oauth_client',{id,clientName:'Fixture'});
 engine.store.put('agent_oauth_access',{id:token,connectionId:claimed.connection.id,clientId:id,expiresAt:new Date(Date.now()+3600000).toISOString()});
 engine.store.put('agent_oauth_code',{id:hash('pending code'),connectionId:claimed.connection.id});
 engine.store.close();
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 const resumed=new Engine(result.dataDirectory,()=>{throw Error('禁止模型调用');},true);
 try{
  const g=new AgentGateway(resumed,new Collab(resumed,new Auth(resumed.store)));expect(g.authenticate(clientSecret).connectionId).toBe(claimed.connection.id);
  expect(resumed.store.all('agent_oauth_access')).toHaveLength(1);expect(resumed.store.all('agent_oauth_client')).toHaveLength(1);expect(resumed.store.all('agent_oauth_code')).toHaveLength(0);
 }finally{resumed.store.close();}
 const backup=new Store(join(f.root,'backups',result.backupId!,'data'));try{expect(backup.all('agent_oauth_access')).toHaveLength(0);expect(backup.all<any>('agent_gateway_connection')).toMatchObject([{state:'revoked',credentialHash:''}]);}finally{backup.close();}
});

it('machine bindings are hashes only and bind the physical installation path',async()=>{
 const f=await fixture(),a=await installationMachineBinding(f.root),b=await installationMachineBinding(f.old.dataDirectory);
 if(a!==undefined){expect(a).toMatch(/^[a-f0-9]{64}$/);expect(a).not.toBe(b);}
});

async function readonlyHostFixture() {
 const base=await mkdtemp(join(realpathSync(tmpdir()),'tongzhou-sealed-continuity-'));roots.push(base);await chmod(base,0o700);
 const source=join(base,'原 data 中文 #?'),target=join(base,'restored data'),sourceRoot=join(base,'old source'),targetRoot=join(base,'sealed candidate');
 for(const path of [source,target,sourceRoot,targetRoot])await mkdir(path,{mode:0o700});
 const identity={deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'old original',binaryHash:hash('old binary'),policyHash:hash('old policy'),runtimeFingerprint:hash('old runtime')};
 const original={id:'original-zcode',ownerId:'owner',agent:'zcode',name:'原有 ZCode',deviceId:'local-mac',state:'enabled',health:'ready',
  defaultModel:'original-model',models:[{id:'original-model',name:'原模型'}],projectIds:['original-project'],sharedSubscriptionGroupId:'original-subscription',
  runtimeIdentity:identity,verificationFingerprint:hash('zcode'),realTaskVerified:true,releaseState:'ready',configVersion:9,deviceGrant:{approvalId:'old-only'}};
 const unknown={id:'original-unknown',state:'unknown',agent:'codex',connectionId:'original-codex',simulated:false};
 for(const [directory,restored] of [[source,false],[target,true]] as const) {
  const store=new Store(join(directory,'data'));
  store.put('user',{id:'owner',username:'synthetic',createdAt:new Date().toISOString()});
  const {deviceGrant,verificationFingerprint,...revoked}=original;
  store.put('agent_connection',restored?{...revoked,health:'unchecked',releaseState:'verification_only',realTaskVerified:false}:original);
  store.put('agent_connection',{...original,id:'original-codex',agent:'codex',verificationFingerprint:hash('codex'),deviceGrant:restored?undefined:deviceGrant});
  store.put('runtime_selection',{id:'selection-zcode',connectionId:original.id,state:restored?'needs-recheck':'active',stable:{releaseId:'old'},history:[]});
  store.put('run',unknown);store.close();await chmod(join(directory,'data/workbench.sqlite'),0o600);
 }
 const sourceManifest=join(sourceRoot,'.local/zcode-host-deployment.json'),targetManifest=join(targetRoot,'.local/zcode-host-deployment.json');
 await file(sourceManifest,syntheticHostRegistration(2));await file(targetManifest,syntheticHostRegistration(2));
 await file(join(targetRoot,'.local/zcode-host-stable-1234abcd-recovery/sealed-asset'),'synthetic sealed program input; never executed');
 return {source,target,sourceRoot,targetRoot,sourceManifest,targetManifest,original,unknown};
}
function preparedReport():Awaited<ReturnType<typeof zcodeHostMigration.inspectZCodePreparedTargetContinuity>> {
 return {version:1,status:'prepared-target',sourcePrepared:true,sourceDeploymentFingerprint:hash('zcode'),targetPrepared:true,
  hostDirectory:'zcode-host-stable-1234abcd-recovery',targetDeploymentFingerprint:hash('new independent Host'),targetWritten:false,
  profileCopied:false,executable:false,previousHostStopped:false,requiresCheck:true,accountReference:'matched',detail:'独立封存 Host 已只读核验；必须检查当前程序与权限，未继承旧验收'};
}
async function treeSnapshot(root:string):Promise<unknown[]> {
 const out:unknown[]=[];
 for(const path of ['',...(await readdir(root,{recursive:true})).sort()]) {
  const full=join(root,path),s=await lstat(full);out.push([path,s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeMs,s.ctimeMs,s.isFile()?hash((await readFile(full)).toString('hex')):null]);
 }
 return out;
}
it.skipIf(process.platform!=='darwin')('sealed-candidate keeps the original connection and unresolved run while leaving the sealed source byte-for-byte untouched',async()=>{
 const f=await readonlyHostFixture(),sourceDB=await readFile(join(f.source,'data/workbench.sqlite')),tree=await treeSnapshot(f.targetRoot);
 const inspect=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity').mockResolvedValue(preparedReport()),migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost');
 const result=await preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'});
 expect(inspect).toHaveBeenCalledWith({sourceRoot:f.sourceRoot,sourceDataRoot:f.source,targetRoot:f.targetRoot,targetDataRoot:f.target});expect(migration).not.toHaveBeenCalled();
 expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();expect(result).toMatchObject({preservedConnections:1,needsRecheck:['zcode']});
 const db=new Store(join(f.target,'data'));try {
  const c=db.get<any>('agent_connection',f.original.id);expect(c).toMatchObject({id:f.original.id,name:f.original.name,ownerId:'owner',defaultModel:f.original.defaultModel,
   models:f.original.models,projectIds:f.original.projectIds,sharedSubscriptionGroupId:f.original.sharedSubscriptionGroupId,runtimeIdentity:f.original.runtimeIdentity,
   configVersion:9,health:'unchecked',releaseState:'verification_only',realTaskVerified:false,recheckReason:{code:'policy-changed'}});
  expect(c.verificationFingerprint).toBeUndefined();expect(c.deviceGrant).toBeUndefined();expect(c.capabilityReport.start).toBe('unknown');
  expect(db.get<any>('runtime_selection','selection-zcode').state).toBe('needs-recheck');expect(db.get('run',f.unknown.id)).toEqual(f.unknown);expect(db.all('runtime_evidence')).toEqual([]);
 }finally{db.close();}
 expect(await treeSnapshot(f.targetRoot)).toEqual(tree);expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(sourceDB);
 expect(existsSync(join(f.target,'zcode-host-deployment.json'))).toBe(false);
});
it.skipIf(process.platform!=='darwin').each(['missing-host','missing-identity'] as const)('a %s predecessor never acquires the new target Host identity or blocks other connections',async mode=>{
 const f=await readonlyHostFixture(),report=preparedReport();
 if(mode==='missing-host'){await rm(f.sourceManifest);delete report.sourceDeploymentFingerprint;delete report.sourcePrepared;report.accountReference='source-unavailable';}
 else {const db=new Store(join(f.source,'data'));const c=db.get<any>('agent_connection',f.original.id);delete c.runtimeIdentity;db.put('agent_connection',c);db.close();}
 vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity').mockResolvedValue(report);
 const result=await preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'});expect(result.needsRecheck).toEqual(['zcode']);
 const db=new Store(join(f.target,'data'));try{expect(db.get<any>('agent_connection',f.original.id)).toMatchObject({health:'unchecked',realTaskVerified:false,recheckReason:{code:'identity-unavailable'}});
  expect(db.get<any>('agent_connection',f.original.id).verificationFingerprint).toBeUndefined();expect(db.get<any>('agent_connection','original-codex').health).toBe('ready');}finally{db.close();}
});
it.skipIf(process.platform!=='darwin').each(['source','primary'] as const)('only a %s registration uses the corresponding exact predecessor identity rules, without restoring acceptance',async provenance=>{
 const f=await readonlyHostFixture(),report=preparedReport(),raw=hash('raw current predecessor');report.sourceDeploymentFingerprint=raw;report.sourcePrepared=provenance==='source';
 if(provenance==='primary')await file(join(f.source,'zcode-host-deployment.json'),syntheticHostRegistration());
 await file(join(f.source,'proofs/zcode-local-maintenance.json'),JSON.stringify({kind:'audited-compatible-local-update',product:'zcode',currentDigest:raw,previousDigest:hash('zcode'),
  nativeRuntimeSourcesUnchanged:true,realModelCalls:0,reviewedAuthorityChanges:'restrictive-or-device-isolated',reviewArchiveHash:hash('review'),reviewedFiles:['synthetic source'],checkedAt:new Date().toISOString()}));
 vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity').mockResolvedValue(report);
 await preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'});
 const db=new Store(join(f.target,'data'));try{expect(db.get<any>('agent_connection',f.original.id)).toMatchObject({health:'unchecked',releaseState:'verification_only',realTaskVerified:false,
  recheckReason:{code:provenance==='source'?'identity-unavailable':'policy-changed'}});}finally{db.close();}
 expect(existsSync(join(f.target,'proofs/zcode-local-maintenance.json'))).toBe(false);
});
it.skipIf(process.platform!=='darwin')('a malformed primary blocks sealed continuity before the prepared inspector, instead of falling back to source',async()=>{
 const f=await readonlyHostFixture(),tree=await treeSnapshot(f.targetRoot);await file(join(f.source,'zcode-host-deployment.json'),'invalid primary');
 const inspect=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity');
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'})).rejects.toThrow();
 expect(inspect).not.toHaveBeenCalled();expect(await treeSnapshot(f.targetRoot)).toEqual(tree);
});
it.skipIf(process.platform!=='darwin').each(['source-leaf','source-local','target-local'] as const)('a dangling %s is invalid, never a genuinely missing Host registration',async mode=>{
 const f=await readonlyHostFixture(),where=mode==='source-leaf'?f.sourceManifest:join(mode==='source-local'?f.sourceRoot:f.targetRoot,'.local');
 await rm(where,{recursive:true,force:true});await symlink(join(f.sourceRoot,'not-created'),where);
 const inspect=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity'),migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost');
 const before=await readFile(join(f.target,'data/workbench.sqlite'));
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'})).rejects.toThrow();
 expect(inspect).not.toHaveBeenCalled();expect(migration).not.toHaveBeenCalled();expect(await readFile(join(f.target,'data/workbench.sqlite'))).toEqual(before);
});
it.skipIf(process.platform!=='darwin')('a predecessor registration changed during prepared inspection aborts before restoring any connection',async()=>{
 const f=await readonlyHostFixture(),before=await readFile(join(f.target,'data/workbench.sqlite'));
 vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity').mockImplementation(async()=>{
  await file(f.sourceManifest,syntheticHostRegistration(2).replace(hash('synthetic policy'),hash('replacement policy')));return preparedReport();
 });
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'})).rejects.toThrow('接续期间改变');
 expect(await readFile(join(f.target,'data/workbench.sqlite'))).toEqual(before);expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
});
it.skipIf(process.platform!=='darwin').each(['target-absent','old-primary-invalid','target-invalid'] as const)('a %s ordinary candidate never falls back to copying into its source',async mode=>{
 const f=await readonlyHostFixture();await rm(f.sourceManifest);
 if(mode!=='target-invalid')await rm(f.targetManifest);else await file(f.targetManifest,'invalid target');
 if(mode==='old-primary-invalid')await file(join(f.source,'zcode-host-deployment.json'),'invalid primary');
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost'),inspect=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity').mockRejectedValue(Error('strict prepared target invalid'));
 const tree=await treeSnapshot(f.targetRoot),work=preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode:'sealed-candidate'});
 if(mode==='target-absent'){expect((await work).needsRecheck).toEqual(['zcode']);expect(inspect).not.toHaveBeenCalled();}
 else await expect(work).rejects.toThrow();
 expect(migration).not.toHaveBeenCalled();expect(await treeSnapshot(f.targetRoot)).toEqual(tree);expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
});
it.skipIf(process.platform!=='darwin').each(['registered','missing','wrong-root'] as const)('source-only rescue with %s input keeps revocation and never migrates or rewrites a Host',async mode=>{
 const f=await readonlyHostFixture();if(mode==='missing')await rm(f.sourceManifest);
 const inspect=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity'),migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost');
 const check=vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 const tree=await treeSnapshot(f.sourceRoot),work=preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:mode==='wrong-root'?f.targetRoot:f.sourceRoot,mode:'source-only'});
 if(mode==='wrong-root')await expect(work).rejects.toThrow('同一准确源码');
 else {expect((await work).needsRecheck).toEqual(['zcode']);const db=new Store(join(f.target,'data'));try{expect(db.get<any>('agent_connection',f.original.id)).toMatchObject({health:'unchecked',realTaskVerified:false,runtimeIdentity:f.original.runtimeIdentity});expect(db.get<any>('runtime_selection','selection-zcode').state).toBe('needs-recheck');}finally{db.close();}}
 expect(check).toHaveBeenCalledTimes(mode==='registered'?2:0);expect(inspect).not.toHaveBeenCalled();expect(migration).not.toHaveBeenCalled();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();expect(await treeSnapshot(f.sourceRoot)).toEqual(tree);
});

it.skipIf(process.platform!=='darwin').each(['missing','prepared','data-only','both-registrations','invalid-primary','changed-assets'] as const)('same-source rescue preflight for %s is repeatably read-only and never creates a registration or permit',async mode=>{
 const f=await readonlyHostFixture();
 if(mode==='missing'||mode==='data-only')await rm(f.sourceManifest);
 if(['data-only','both-registrations','invalid-primary'].includes(mode))await file(join(f.source,'zcode-host-deployment.json'),mode==='invalid-primary'?'invalid primary':syntheticHostRegistration());
 const check=vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:mode!=='changed-assets',mode:'current',executable:false});
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost'),inspect=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity');
 const dataTree=await treeSnapshot(f.source),sourceTree=await treeSnapshot(f.sourceRoot),targetTree=await treeSnapshot(f.targetRoot);
 for(let n=0;n<2;n++) {
  const work=assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot);
  if(mode==='missing'||mode==='prepared')await expect(work).resolves.toBeUndefined();
  else if(mode==='data-only'||mode==='both-registrations')await expect(work).rejects.toMatchObject({code:'ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED',message:expect.stringContaining('保留原版，需维护迁移')});
  else await expect(work).rejects.toThrow();
 }
 expect(check).toHaveBeenCalledTimes(mode==='missing'||mode==='invalid-primary'?0:2);
 expect(migration).not.toHaveBeenCalled();expect(inspect).not.toHaveBeenCalled();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
 expect(await treeSnapshot(f.source)).toEqual(dataTree);expect(await treeSnapshot(f.sourceRoot)).toEqual(sourceTree);expect(await treeSnapshot(f.targetRoot)).toEqual(targetTree);
});
it.skipIf(process.platform!=='darwin').each(['missing','prepared','data-only','both-registrations'] as const)('readonly rescue inspection classifies %s without converting its diagnosis into authority',async mode=>{
 const f=await readonlyHostFixture();if(mode==='missing'||mode==='data-only')await rm(f.sourceManifest);
 if(mode==='data-only'||mode==='both-registrations')await file(join(f.source,'zcode-host-deployment.json'),syntheticHostRegistration(2));
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('old inspected deployment'),matches:true,mode:'c41-historical',executable:false});
 const before=await treeSnapshot(f.source),sourceBefore=await treeSnapshot(f.sourceRoot),targetBefore=await treeSnapshot(f.target);
 for(let n=0;n<2;n++) {
  const inspection=await inspectSameSourceZCodeRescueInput(f.source,f.sourceRoot);
  expect(inspection).toEqual(mode==='missing'?{status:'missing'}:{status:mode==='prepared'?'source-prepared':'data-primary',
   registrationHash:hash(syntheticHostRegistration(2)),sourceDeploymentFingerprint:hash('old inspected deployment'),fingerprintMode:'c41-historical'});
 }
 if(mode==='data-only'||mode==='both-registrations')await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toMatchObject({code:'ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED'});
 expect(await treeSnapshot(f.source)).toEqual(before);expect(await treeSnapshot(f.sourceRoot)).toEqual(sourceBefore);expect(await treeSnapshot(f.target)).toEqual(targetBefore);
});
it.skipIf(process.platform!=='darwin').each(['disabled-owner','missing-owner','disabled-connection','remote-local','other-device','candidate'] as const)('a %s ZCode record cannot impose an unrelated data-only rescue requirement',async mode=>{
 const f=await readonlyHostFixture(),db=new Store(join(f.source,'data')),c=db.get<any>('agent_connection',f.original.id);
 if(mode==='disabled-owner')db.put('user',{...db.get<any>('user','owner'),disabledAt:new Date().toISOString()});
 if(mode==='missing-owner')c.ownerId='not-an-active-owner';if(mode==='disabled-connection')c.state='disabled';
 if(mode==='remote-local')c.deviceLocalConnectionId='remote-id';if(mode==='other-device')c.deviceId='paired-device';if(mode==='candidate')c.runtimeAcceptanceId='candidate-id';
 db.put('agent_connection',c);db.close();await file(join(f.source,'zcode-host-deployment.json'),'invalid registration outside selected local identity');
 const check=vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource');
 await expect(inspectSameSourceZCodeRescueInput(f.source,f.sourceRoot)).resolves.toEqual({status:'not-required'});
 await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).resolves.toBeUndefined();expect(check).not.toHaveBeenCalled();
});
it.skipIf(process.platform!=='darwin')('lack of an old runtime identity does not bypass the data-only rescue precondition for an otherwise selected connection',async()=>{
 const f=await readonlyHostFixture(),db=new Store(join(f.source,'data')),c=db.get<any>('agent_connection',f.original.id);delete c.runtimeIdentity;db.put('agent_connection',c);db.close();
 await file(join(f.source,'zcode-host-deployment.json'),syntheticHostRegistration());
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toMatchObject({code:'ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED'});
});
it.skipIf(process.platform!=='darwin')('source-only rescue rechecks after an earlier successful preflight and rejects a newly introduced primary before target changes',async()=>{
 const f=await readonlyHostFixture();vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 await assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot);await file(join(f.source,'zcode-host-deployment.json'),syntheticHostRegistration());
 const before=await treeSnapshot(f.target),sourceTree=await treeSnapshot(f.sourceRoot),migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost');
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only'})).rejects.toMatchObject({code:'ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED'});
 expect(await treeSnapshot(f.target)).toEqual(before);expect(await treeSnapshot(f.sourceRoot)).toEqual(sourceTree);expect(migration).not.toHaveBeenCalled();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
});
it.skipIf(process.platform!=='darwin')('immutable rescue preflight repeatedly preserves a private zero WAL and 32KiB SHM byte-for-byte',async()=>{
 const f=await readonlyHostFixture(),path=join(f.source,'data/workbench.sqlite');await file(path+'-wal','');await file(path+'-shm',Buffer.alloc(32768));
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 const before=await treeSnapshot(f.source);for(let n=0;n<2;n++)await assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot);
 expect(await treeSnapshot(f.source)).toEqual(before);
});
it.skipIf(process.platform!=='darwin').each(['nonempty-wal','journal','wrong-shm-size'] as const)('immutable rescue preflight never ignores or removes %s',async mode=>{
 const f=await readonlyHostFixture(),path=join(f.source,'data/workbench.sqlite');await file(path+(mode==='journal'?'-journal':mode==='nonempty-wal'?'-wal':'-shm'),mode==='nonempty-wal'?'synthetic uncheckpointed bytes':'');const before=await treeSnapshot(f.source);
 const check=vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource');
 await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toMatchObject({code:'ERR_ZCODE_RESCUE_DATABASE_BUSY'});
 expect(check).not.toHaveBeenCalled();expect(await treeSnapshot(f.source)).toEqual(before);
});
it.skipIf(process.platform!=='darwin').each(['linked-wal','hardlinked-shm','public-shm'] as const)('immutable rescue preflight refuses unsafe %s instead of trusting or repairing it',async mode=>{
 const f=await readonlyHostFixture(),path=join(f.source,'data/workbench.sqlite'),target=join(f.sourceRoot,'synthetic auxiliary');
 if(mode==='linked-wal'){await file(target,'');await symlink(target,path+'-wal');}
 else {await file(path+'-shm',Buffer.alloc(32768));if(mode==='hardlinked-shm')await link(path+'-shm',target);else await chmod(path+'-shm',0o644);}
 const before=await treeSnapshot(f.source);await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toThrow();expect(await treeSnapshot(f.source)).toEqual(before);
});
it.skipIf(process.platform!=='darwin').each(['bytes','inode','permissions'] as const)('a SHM %s change during source inspection is rejected and preserved for review',async mode=>{
 const f=await readonlyHostFixture(),path=join(f.source,'data/workbench.sqlite-shm');await file(path,Buffer.alloc(32768));
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockImplementation(async()=>{
  if(mode==='inode'){const replacement=path+'.synthetic-replacement';await file(replacement,Buffer.alloc(32768));await rename(replacement,path);}
  else if(mode==='permissions')await chmod(path,0o644);else await writeFile(path,Buffer.alloc(32768,1));
  return {entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false};
 });
 const main=await readFile(join(f.source,'data/workbench.sqlite'));
 await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toThrow();expect(existsSync(path)).toBe(true);expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(main);
});
it.skipIf(process.platform!=='darwin').each(['public-main','public-data','public-source-data'] as const)('rescue preflight refuses %s before SQL or program inspection',async mode=>{
 const f=await readonlyHostFixture(),path=mode==='public-main'?join(f.source,'data/workbench.sqlite'):mode==='public-data'?join(f.source,'data'):f.source;
 await chmod(path,mode==='public-main'?0o644:0o777);const check=vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource');
 const before=await treeSnapshot(f.source);await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toThrow();expect(check).not.toHaveBeenCalled();expect(await treeSnapshot(f.source)).toEqual(before);
});
it.skipIf(process.platform!=='darwin').each(['source-data','data'] as const)('rescue preflight rejects replacement of the %s parent even when the exact same DB inode is moved back under its original pathname',async mode=>{
 const f=await readonlyHostFixture(),main=join(f.source,'data/workbench.sqlite'),inode=(await lstat(main)).ino,before=await readFile(main);
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockImplementation(async()=>{
  if(mode==='data') {
   const old=join(f.source,'old-data-parent');await rename(join(f.source,'data'),old);await mkdir(join(f.source,'data'),{mode:0o700});await rename(join(old,'workbench.sqlite'),main);
  } else {
   const old=f.source+'-old-parent';await rename(f.source,old);await mkdir(f.source,{mode:0o700});await rename(join(old,'data'),join(f.source,'data'));
  }
  return {entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false};
 });
 await expect(assertSameSourceZCodeRescueAvailable(f.source,f.sourceRoot)).rejects.toThrow('父目录身份变化');expect((await lstat(main)).ino).toBe(inode);expect(await readFile(main)).toEqual(before);
});

// The following component fixture deliberately mocks only the proof boundary.
// It tests continuity's dynamic-scope wiring, not a real native proof issue.
function syntheticRescueProofBoundary(f:Awaited<ReturnType<typeof readonlyHostFixture>>,beforeAction?:()=>Promise<void>) {
 const proof=Object.freeze({kind:'zcode-rescue-registration' as const}),locations={sourceRoot:f.sourceRoot,sourceDataRoot:f.source,targetDataRoot:f.target};let active=false;
 const withProof=vi.spyOn(rescueRegistration,'withZCodeRescueRegistrationProof').mockImplementation(async(value,expected,action)=>{
  expect(value).toBe(proof);expect(expected).toEqual(locations);expect(active).toBe(false);active=true;
  try{await beforeAction?.();return await action();}finally{active=false;}
 });
 const assertProof=vi.spyOn(rescueRegistration,'assertZCodeRescueRegistrationProof').mockImplementation(async(value,expected)=>{
  expect(active).toBe(true);expect(value).toBe(proof);expect(expected).toEqual({...locations,registrationHash:hash(syntheticHostRegistration()),sourceDeploymentFingerprint:hash('zcode')});
 });
 return {proof,withProof,assertProof,active:()=>active};
}
it.skipIf(process.platform!=='darwin')('a synthetic valid proof boundary wraps the entire data-primary continuity and retains only unchecked original metadata',async()=>{
 const f=await readonlyHostFixture(),primary=syntheticHostRegistration();await file(join(f.source,'zcode-host-deployment.json'),primary);await file(join(f.target,'zcode-host-deployment.json'),primary);
 await file(join(f.source,'proofs/zcode-local-maintenance.json'),'{"syntheticHistoricalAlias":"must not migrate"}');
 const boundary=syntheticRescueProofBoundary(f),tree=await treeSnapshot(f.sourceRoot),oldDB=await readFile(join(f.source,'data/workbench.sqlite'));
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost'),inspection=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity');
 const result=await preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only',rescueRegistrationProof:boundary.proof});
 expect(boundary.withProof).toHaveBeenCalledOnce();expect(boundary.assertProof).toHaveBeenCalledTimes(3);expect(boundary.active()).toBe(false);
 expect(result.needsRecheck).toEqual(['zcode']);expect(await readFile(join(f.target,'zcode-host-deployment.json'),'utf8')).toBe(primary);
 expect(existsSync(join(f.target,'proofs/zcode-local-maintenance.json'))).toBe(false);
 expect(await treeSnapshot(f.sourceRoot)).toEqual(tree);expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(oldDB);
 const db=new Store(join(f.target,'data'));try {
  const c=db.get<any>('agent_connection',f.original.id);expect(c).toMatchObject({id:f.original.id,name:f.original.name,defaultModel:f.original.defaultModel,
   models:f.original.models,projectIds:f.original.projectIds,sharedSubscriptionGroupId:f.original.sharedSubscriptionGroupId,runtimeIdentity:f.original.runtimeIdentity,
   health:'unchecked',releaseState:'verification_only',realTaskVerified:false,recheckReason:{code:'identity-unavailable'}});
  expect(c.deviceGrant).toBeUndefined();expect(c.verificationFingerprint).toBeUndefined();expect(c.checkedAt).toBeUndefined();
  expect(db.get<any>('runtime_selection','selection-zcode').state).toBe('needs-recheck');expect(db.get('run',f.unknown.id)).toEqual(f.unknown);expect(db.all('runtime_evidence')).toEqual([]);
 }finally{db.close();}
 expect(migration).not.toHaveBeenCalled();expect(inspection).not.toHaveBeenCalled();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
});
it.skipIf(process.platform!=='darwin')('caller mutation during the proof await cannot change the captured source-only roots or enter legacy migration',async()=>{
 const f=await readonlyHostFixture(),primary=syntheticHostRegistration();await file(join(f.source,'zcode-host-deployment.json'),primary);await file(join(f.target,'zcode-host-deployment.json'),primary);
 const unrelated=join(f.targetRoot,'synthetic unrelated root');await mkdir(unrelated,{mode:0o700});
 const requested:SameMachineHostRoots={sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only'};
 const boundary=syntheticRescueProofBoundary(f,async()=>{
  await Promise.resolve();requested.mode='legacy-migrate';requested.sourceRoot=unrelated;requested.targetRoot=unrelated;requested.rescueRegistrationProof=undefined;
 });
 requested.rescueRegistrationProof=boundary.proof;
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockRejectedValue(Error('forbidden legacy route'));
 const inspection=vi.spyOn(zcodeHostMigration,'inspectZCodePreparedTargetContinuity').mockRejectedValue(Error('forbidden prepared route'));
 const sourceTree=await treeSnapshot(f.sourceRoot),targetTree=await treeSnapshot(f.targetRoot);
 const result=await preserveSameMachineConnections(f.source,f.target,requested);
 expect(requested).toMatchObject({mode:'legacy-migrate',sourceRoot:unrelated,targetRoot:unrelated,rescueRegistrationProof:undefined});
 expect(result.needsRecheck).toEqual(['zcode']);expect(boundary.withProof).toHaveBeenCalledOnce();expect(boundary.assertProof).toHaveBeenCalledTimes(3);expect(boundary.active()).toBe(false);
 expect(migration).not.toHaveBeenCalled();expect(inspection).not.toHaveBeenCalled();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
 expect(await treeSnapshot(f.sourceRoot)).toEqual(sourceTree);expect(await treeSnapshot(f.targetRoot)).toEqual(targetTree);
 expect(await readFile(join(f.target,'zcode-host-deployment.json'),'utf8')).toBe(primary);
 const db=new Store(join(f.target,'data'));try{expect(db.get<any>('agent_connection',f.original.id)).toMatchObject({health:'unchecked',releaseState:'verification_only',realTaskVerified:false});expect(db.get<any>('runtime_selection','selection-zcode').state).toBe('needs-recheck');expect(db.get('run',f.unknown.id)).toEqual(f.unknown);}finally{db.close();}
});
it.skipIf(process.platform!=='darwin').each(['fake','json-clone'] as const)('the real proof module refuses a %s token before any continuity write',async mode=>{
 const f=await readonlyHostFixture(),literal={kind:'zcode-rescue-registration' as const},proof=mode==='fake'?literal:JSON.parse(JSON.stringify(literal));
 const before=await treeSnapshot(f.target),check=vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource');
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only',rescueRegistrationProof:proof})).rejects.toThrow();
 expect(check).not.toHaveBeenCalled();expect(await treeSnapshot(f.target)).toEqual(before);
});
it.skipIf(process.platform!=='darwin')('the real proof assertion cannot be called with a plain token outside its dynamic action',async()=>{
 const f=await readonlyHostFixture(),before=await treeSnapshot(f.target);
 await expect(rescueRegistration.assertZCodeRescueRegistrationProof({kind:'zcode-rescue-registration'},
  {sourceRoot:f.sourceRoot,sourceDataRoot:f.source,targetDataRoot:f.target,registrationHash:hash('registration'),sourceDeploymentFingerprint:hash('zcode')})).rejects.toThrow();
 expect(await treeSnapshot(f.target)).toEqual(before);
});
it.skipIf(process.platform!=='darwin').each([undefined,'legacy-migrate','sealed-candidate'] as const)('a proof is rejected in %s mode without entering the authority wrapper',async mode=>{
 const f=await readonlyHostFixture(),before=await treeSnapshot(f.target),withProof=vi.spyOn(rescueRegistration,'withZCodeRescueRegistrationProof');
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot,mode,rescueRegistrationProof:{kind:'zcode-rescue-registration'}})).rejects.toThrow('只用于同源');
 expect(withProof).not.toHaveBeenCalled();expect(await treeSnapshot(f.target)).toEqual(before);
});
it.skipIf(process.platform!=='darwin').each(['prepared','missing'] as const)('source-only %s input refuses any existing target primary without overwriting it',async mode=>{
 for(const kind of ['matching','invalid','symlink','directory']) {
  const f=await readonlyHostFixture();if(mode==='missing')await rm(f.sourceManifest);
  const path=join(f.target,'zcode-host-deployment.json');
  if(kind==='directory')await mkdir(path,{mode:0o700});else if(kind==='symlink')await symlink(join(f.target,'absent-primary'),path);else await file(path,kind==='matching'?syntheticHostRegistration(2):'invalid target primary');
  vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
  const before=await treeSnapshot(f.target);
  await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only'})).rejects.toThrow('已有程序登记');
  expect(await treeSnapshot(f.target)).toEqual(before);
 }
});
it.skipIf(process.platform!=='darwin').each(['prepared','missing'] as const)('a data primary appearing after the %s diagnosis is rejected before target connections change',async mode=>{
 const f=await readonlyHostFixture();if(mode==='missing')await rm(f.sourceManifest);
 await mkdir(join(f.source,'proofs/zcode-publisher-check'),{recursive:true,mode:0o700});
 vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 vi.spyOn(zcodePublisher,'inspectZCodePublisherSource').mockImplementation(async()=>{
  await file(join(f.source,'zcode-host-deployment.json'),syntheticHostRegistration());
  return {cleanupRequired:false} as Awaited<ReturnType<typeof zcodePublisher.inspectZCodePublisherSource>>;
 });
 const before=await readFile(join(f.target,'data/workbench.sqlite'));
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only'})).rejects.toThrow('原登记来源');
 expect(await readFile(join(f.target,'data/workbench.sqlite'))).toEqual(before);expect(existsSync(join(f.target,'zcode-host-deployment.json'))).toBe(false);
});
it.skipIf(process.platform!=='darwin').each(['during-registration','after-target-commit'] as const)('a proof failure %s fails continuity and cannot return a ready result',async mode=>{
 const f=await readonlyHostFixture(),primary=syntheticHostRegistration();await file(join(f.source,'zcode-host-deployment.json'),primary);await file(join(f.target,'zcode-host-deployment.json'),primary);
 const boundary=syntheticRescueProofBoundary(f);vi.spyOn(maintenanceDeployment,'fingerprintMaintenanceZCodeSource').mockResolvedValue({entries:[],fingerprint:hash('zcode'),matches:true,mode:'current',executable:false});
 let checks=0;boundary.assertProof.mockImplementation(async()=>{if(++checks===(mode==='during-registration'?2:3))throw Error('synthetic proof observation lost');});
 const before=await readFile(join(f.target,'data/workbench.sqlite'));
 await expect(preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only',rescueRegistrationProof:boundary.proof})).rejects.toThrow('observation lost');
 expect(boundary.active()).toBe(false);expect(await readFile(join(f.target,'zcode-host-deployment.json'),'utf8')).toBe(primary);
 if(mode==='during-registration')expect(await readFile(join(f.target,'data/workbench.sqlite'))).toEqual(before);
 const db=new Store(join(f.target,'data'));try {expect(db.get<any>('agent_connection',f.original.id)).toMatchObject({health:'unchecked',realTaskVerified:false});expect(db.get<any>('runtime_selection','selection-zcode').state).toBe('needs-recheck');expect(db.get('run',f.unknown.id)).toEqual(f.unknown);}finally{db.close();}
});

it.skipIf(process.platform!=='darwin')('the legacy path discovers a source-only v2 registration instead of silently skipping it',async()=>{
 const f=await readonlyHostFixture();await rm(f.targetManifest);
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockImplementation(async o=>({version:1,status:'requires-rebuild',sourcePrepared:true,phase:'preflight',code:'builtin-boundary-rebuild-required',
  sourceDeploymentFingerprint:hash('zcode'),changedBoundaries:['apps/worker/src/zcode-policy.ts'],profileCopied:false,executable:false,targetWritten:false,previousHostStopped:false,
  previousHost:{hostDirectory:'zcode-host-old',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},detail:'synthetic reviewed rebuild required'}));
 expect((await preserveSameMachineConnections(f.source,f.target,{sourceRoot:f.sourceRoot,targetRoot:f.targetRoot})).needsRecheck).toEqual(['zcode']);
 expect(migration).toHaveBeenCalledOnce();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
});

it.skipIf(process.platform!=='darwin')('same-machine upgrades pass the exact old/new roots into the bounded Host migrator without issuing fresh acceptance',async()=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory);
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),syntheticHostRegistration());
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockImplementation(async options=>({
  version:1,status:'migrated',sourcePrepared:false,hostDirectory:options.hostDirectory,sourceDeploymentFingerprint:hash('zcode'),
  targetDeploymentFingerprint:hash('new independent deployment'),assetCount:1,logicalBytes:1,
  clonedFiles:1,copiedFiles:0,profileCopied:false,executable:false,previousHostStop:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},
  deploymentFile:join(options.targetDataRoot,'zcode-host-deployment.json'),
 }));
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(migration).toHaveBeenCalledTimes(1);
 expect(migration.mock.calls[0][0]).toMatchObject({sourceRoot:f.old.sourceDirectory,
  sourceDataRoot:f.old.dataDirectory,targetRoot:result.sourceDirectory,targetDataRoot:result.dataDirectory});
 const usage=vi.mocked(zcodeUsageContinuity.preserveZCodeUsageClient);
 expect(usage).toHaveBeenCalledOnce();
 expect(usage.mock.calls[0][0]).toEqual({sourceRoot:f.old.sourceDirectory,sourceDataRoot:f.old.dataDirectory,
  targetRoot:result.sourceDirectory,targetDataRoot:result.dataDirectory});
 expect(migration.mock.invocationCallOrder[0]).toBeLessThan(usage.mock.invocationCallOrder[0]);
 expect(result.continuity).toMatchObject({mode:'same-machine',preservedConnections:5,needsRecheck:[]});
 const db=new Store(join(result.dataDirectory,'data'));
 try {
  expect(db.get<any>('agent_connection','zcode')).toMatchObject({health:'ready',runtimeIdentity:s.identity,verificationFingerprint:hash('zcode')});
  expect(db.get<any>('agent_connection','zcode').deviceGrant).toBeUndefined();
  expect(db.all('runtime_evidence')).toHaveLength(0);
 }finally{db.close();}
});

it.skipIf(process.platform!=='darwin')('a typed Host boundary preflight preserves the original ZCode model and history as unavailable while other Agents migrate',async()=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory);
 const original=new Store(join(f.old.dataDirectory,'data'));
 try {
  original.put('agent_connection',{...original.get<any>('agent_connection','zcode'),name:'原 ZCode 入口',defaultModel:'synthetic-fixed-model',
   models:[{id:'synthetic-fixed-model',name:'原模型'}],projectIds:['project'],configVersion:7});
 }finally{original.close();}
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),syntheticHostRegistration());
 const database=await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'));
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockResolvedValue({version:1,status:'requires-rebuild',sourcePrepared:false,phase:'preflight',
  code:'builtin-boundary-rebuild-required',sourceDeploymentFingerprint:hash('zcode'),changedBoundaries:['apps/worker/src/zcode-host-guard.ts'],
  profileCopied:false,executable:false,targetWritten:false,previousHostStopped:false,
  previousHost:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},
  detail:'ZCode Host 内置边界已变化，需要重新构建后核对；原连接和隔离账号引用保留，当前不可执行'});
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(result.continuity).toMatchObject({mode:'same-machine',preservedConnections:4,needsRecheck:['zcode']});
 expect(result.continuity?.detail).toContain('需要重新构建后核对');
 expect(migration).toHaveBeenCalledOnce();expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
 const db=new Store(join(result.dataDirectory,'data'));
 try {
  for(const name of ['codex','hermes','qoder-cn','model-api']) {
   expect(db.get<any>('agent_connection',name)).toMatchObject({health:'ready',runtimeIdentity:s.identity,verificationFingerprint:hash(name)});
   expect(db.get<any>('agent_connection',name).deviceGrant).toBeUndefined();
  }
  const zcode=db.get<any>('agent_connection','zcode');
  expect(zcode).toMatchObject({id:'zcode',name:'原 ZCode 入口',defaultModel:'synthetic-fixed-model',models:[{id:'synthetic-fixed-model',name:'原模型'}],
   projectIds:['project'],configVersion:7,runtimeIdentity:s.identity,health:'unchecked',releaseState:'verification_only',realTaskVerified:false,
   recheckReason:{code:'identity-unavailable',detail:expect.stringContaining('需要重新构建后核对')}});
  expect(zcode.deviceGrant).toBeUndefined();expect(zcode.verificationFingerprint).toBeUndefined();
  expect(db.all('runtime_evidence')).toHaveLength(0);
  expect(db.all<any>('run')).toMatchObject([{state:'unknown'}]);expect(db.all<any>('execution_request')).toMatchObject([{state:'expired'}]);
 }finally{db.close();}
 expect(existsSync(join(result.dataDirectory,'zcode-host-deployment.json'))).toBe(false);
 expect(await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'))).toEqual(database);
 expect(await readApiSecret(result.dataDirectory,s.ref)).toBe('synthetic-key-for-upgrade-test');
 expect(await readFile(join(result.dataDirectory,'agent-profiles/qoder-cn/.auth/user'),'utf8')).toContain('preserved');
});

it.skipIf(process.platform!=='darwin')('a Host migration failure or mismatched old identity cannot publish the candidate or restore permits',async()=>{
 for(const mode of ['failure','identity-mismatch','preflight-identity-mismatch','partial-write-failure']) {
  const f=await fixture();await seed(f.old.dataDirectory);
  await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),syntheticHostRegistration());
  const before=await readFile(join(f.root,'current.json'));
  const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockImplementation(async options=>{
   if(mode==='failure')throw Error('ZCode Host 内置边界或通信入口已变化，需要重新构建后核对');
   if(mode==='partial-write-failure') {
    await file(join(options.targetDataRoot,'synthetic-partial-host-write'),'unpublished copied bytes');
    throw Error('synthetic partial Host copy failed');
   }
   if(mode==='preflight-identity-mismatch')return {version:1,status:'requires-rebuild',sourcePrepared:false,phase:'preflight',code:'builtin-boundary-rebuild-required',
    sourceDeploymentFingerprint:hash('other old identity'),changedBoundaries:['apps/worker/src/zcode-host-guard.ts'],
    profileCopied:false,executable:false,targetWritten:false,previousHostStopped:false,
    previousHost:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},
    detail:'ZCode Host 内置边界已变化，需要重新构建后核对'};
   return {version:1,status:'migrated',sourcePrepared:false,hostDirectory:options.hostDirectory,sourceDeploymentFingerprint:hash('other old identity'),
    targetDeploymentFingerprint:hash('new candidate'),assetCount:1,logicalBytes:1,clonedFiles:1,copiedFiles:0,
    profileCopied:false,executable:false,previousHostStop:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},deploymentFile:join(options.targetDataRoot,'zcode-host-deployment.json')};
  });
  await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow(mode==='failure'?'内置边界':mode==='partial-write-failure'?'partial Host copy failed':'旧部署身份不一致');
  expect(zcodeUsageContinuity.preserveZCodeUsageClient).not.toHaveBeenCalled();
  expect(await readFile(join(f.root,'current.json'))).toEqual(before);
  const original=new Store(join(f.old.dataDirectory,'data'));
  try{expect(original.get<any>('agent_connection','zcode')).toMatchObject({health:'ready',deviceGrant:{approvalId:'old-runtime-permit'}});}finally{original.close();}
  migration.mockRestore();
 }
});

it.skipIf(process.platform!=='darwin')('a missing prepared usage client stops after exact Host validation and before connection identity or the pointer is copied',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),syntheticHostRegistration());
 const before=await readFile(join(f.root,'current.json')),oldDatabase=await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'));
 const host=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockImplementation(async options=>({version:1,status:'migrated',sourcePrepared:false,
  hostDirectory:options.hostDirectory,sourceDeploymentFingerprint:hash('zcode'),targetDeploymentFingerprint:hash('new Host'),
  assetCount:1,logicalBytes:1,clonedFiles:1,copiedFiles:0,profileCopied:false,executable:false,previousHostStop:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},
  deploymentFile:join(options.targetDataRoot,'zcode-host-deployment.json')}));
 const usage=vi.mocked(zcodeUsageContinuity.preserveZCodeUsageClient).mockImplementation(async options=>{
  expect(host).toHaveBeenCalledOnce();
  const target=new Store(join(options.targetDataRoot,'data'));
  try {
   expect(target.get<any>('agent_connection','zcode').health).toBe('unchecked');
   expect(target.get<any>('agent_connection','zcode').deviceGrant).toBeUndefined();
   expect(target.all('runtime_evidence')).toHaveLength(0);
  }finally{target.close();}
  throw Error('旧公开额度客户端缺失，候选停止');
 });
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow('额度客户端缺失');
 expect(usage).toHaveBeenCalledOnce();expect(host.mock.invocationCallOrder[0]).toBeLessThan(usage.mock.invocationCallOrder[0]);
 expect(await readFile(join(f.root,'current.json'))).toEqual(before);
 expect(await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'))).toEqual(oldDatabase);
 const original=new Store(join(f.old.dataDirectory,'data'));
 try{expect(original.get<any>('agent_connection','zcode')).toMatchObject({health:'ready',deviceGrant:{approvalId:'old-runtime-permit'}});}finally{original.close();}
});

it.skipIf(process.platform!=='darwin').each(['valid','stale','wrong-product','wrong-previous','public','malformed','target-only'] as const)('a %s historical Host alias is checked against the inspected predecessor without issuing new acceptance',async mode=>{
 const f=await fixture(),s=await seed(f.old.dataDirectory);
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),syntheticHostRegistration());
 const raw=hash('inspected raw predecessor'),record={kind:'audited-compatible-local-update',product:'zcode',
  currentDigest:raw,previousDigest:hash('zcode'),nativeRuntimeSourcesUnchanged:true,realModelCalls:0,
  reviewedAuthorityChanges:'restrictive-or-device-isolated',reviewArchiveHash:hash('bound review'),
  reviewedFiles:['apps/worker/src/zcode-policy.ts'],checkedAt:new Date().toISOString()};
 const path=join(f.old.dataDirectory,'proofs/zcode-local-maintenance.json');
 if(mode!=='target-only')await file(path,mode==='malformed'?'{}':JSON.stringify({...record,...(mode==='stale'?{currentDigest:hash('replaced Host')}:mode==='wrong-product'?{product:'qoder-cn'}:mode==='wrong-previous'?{previousDigest:hash('unrelated connection')}:{})}),mode==='public'?0o644:0o600);
 const before=await readFile(join(f.root,'current.json')),database=await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'));
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockImplementation(async options=>{
  if(mode==='target-only')await file(join(options.targetDataRoot,'proofs/zcode-local-maintenance.json'),JSON.stringify(record));
  return {
  version:1,status:'migrated',sourcePrepared:false,hostDirectory:options.hostDirectory,sourceDeploymentFingerprint:raw,
  targetDeploymentFingerprint:hash('new independent deployment'),assetCount:1,logicalBytes:1,
  clonedFiles:1,copiedFiles:0,profileCopied:false,executable:false,previousHostStop:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},
  deploymentFile:join(options.targetDataRoot,'zcode-host-deployment.json'),
 };});
 if(mode==='valid') {
  const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
  expect(result.continuity).toMatchObject({mode:'same-machine',preservedConnections:5,needsRecheck:[]});
  const db=new Store(join(result.dataDirectory,'data'));
  try {
   expect(db.get<any>('agent_connection','zcode')).toMatchObject({health:'ready',runtimeIdentity:s.identity,verificationFingerprint:hash('zcode')});
   expect(db.get<any>('agent_connection','zcode').deviceGrant).toBeUndefined();
   expect(db.all('runtime_evidence')).toHaveLength(0);
   expect(existsSync(join(result.dataDirectory,'proofs/zcode-local-maintenance.json'))).toBe(false);
  }finally{db.close();}
 }else {
  await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow('旧部署身份不一致');
  expect(await readFile(join(f.root,'current.json'))).toEqual(before);
  expect(await readApiSecret(f.old.dataDirectory,s.ref)).toBe('synthetic-key-for-upgrade-test');
 }
 expect(migration).toHaveBeenCalledTimes(1);
 expect(await readFile(join(f.old.dataDirectory,'data/workbench.sqlite'))).toEqual(database);
});

it.skipIf(process.platform!=='darwin')('a forged Host registration aborts instead of being silently promoted to working ZCode',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),'{"syntheticOldHost":"invalid registration"}');
 const before=await readFile(join(f.root,'current.json'));
 await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow();
 expect(await readFile(join(f.root,'current.json'))).toEqual(before);
});

it.skipIf(process.platform!=='darwin')('a migrated Host only preserves ZCode connections with the exact matching prior deployment',async()=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const original=new Store(join(f.old.dataDirectory,'data'));
 try{original.put('agent_connection',{...original.get<any>('agent_connection','zcode'),id:'different-zcode',verificationFingerprint:hash('different old Host')});}finally{original.close();}
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),syntheticHostRegistration());
 vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockImplementation(async options=>({
  version:1,status:'migrated',sourcePrepared:false,hostDirectory:options.hostDirectory,sourceDeploymentFingerprint:hash('zcode'),
  targetDeploymentFingerprint:hash('new independent deployment'),assetCount:1,logicalBytes:1,
  clonedFiles:1,copiedFiles:0,profileCopied:false,executable:false,previousHostStop:{hostDirectory:'zcode-host-previous-fixture',state:'not-running',signalSent:false,exitCode:null,credentialRead:false,modelCalled:false},deploymentFile:join(options.targetDataRoot,'zcode-host-deployment.json'),
 }));
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(result.continuity).toMatchObject({preservedConnections:5,needsRecheck:['zcode']});
 const db=new Store(join(result.dataDirectory,'data'));
 try {
  expect(db.get<any>('agent_connection','zcode')).toMatchObject({health:'ready',verificationFingerprint:hash('zcode')});
  expect(db.get<any>('agent_connection','different-zcode')).toMatchObject({health:'unchecked',realTaskVerified:false,recheckReason:{code:'identity-unavailable'}});
  expect(db.all('runtime_evidence')).toHaveLength(0);
 }finally{db.close();}
});

it.skipIf(process.platform!=='darwin').each(['disabled-owner','remote-device','runtime-release'] as const)('does not use a %s ZCode connection as the Host migration authority',async mode=>{
 const f=await fixture();await seed(f.old.dataDirectory);
 const original=new Store(join(f.old.dataDirectory,'data'));
 try {
  const connection=original.get<any>('agent_connection','zcode');
  if(mode==='disabled-owner') {
   original.put('user',{...original.get<any>('user','test-owner'),id:'disabled-owner',disabledAt:new Date().toISOString()});
   original.put('agent_connection',{...connection,ownerId:'disabled-owner'});
  }else original.put('agent_connection',{...connection,...(mode==='remote-device'?{deviceId:'paired-windows'}:{runtimeAcceptanceId:'separate-acceptance'})});
 }finally{original.close();}
 await file(join(f.old.dataDirectory,'zcode-host-deployment.json'),'{"syntheticUntrustedHost":true}');
 const migration=vi.spyOn(zcodeHostMigration,'migrateZCodeHost').mockRejectedValue(Error('must not run from an unrelated identity'));
 if(mode==='runtime-release') {
  const before=await readFile(join(f.root,'current.json'));
  await expect(f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).rejects.toThrow('候选连接别名缺少准确验收归属');
  expect(migration).not.toHaveBeenCalled();expect(await readFile(join(f.root,'current.json'))).toEqual(before);return;
 }
 const result=(await f.lifecycle.activateDistribution(f.root,'new',undefined,f.options)).current;
 expect(migration).not.toHaveBeenCalled();
 const db=new Store(join(result.dataDirectory,'data'));
 try{expect(db.get<any>('agent_connection','zcode')).toMatchObject({health:'unchecked',releaseState:'verification_only'});}finally{db.close();}
});
