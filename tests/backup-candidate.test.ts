import {afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,generateKeyPairSync,randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import Fastify from 'fastify';
import {Store} from '../apps/server/src/store.js';
import {backup} from '../scripts/backup.js';
import {BackupReceipts,registerBackupReceiptRoutes,loadBackupReceiptService} from '../apps/server/src/backup-receipts.js';

const sshMocks=vi.hoisted(()=>({connect:vi.fn()}));
vi.mock('../scripts/cloud-backup-ssh-transport.mjs',async original=>({...await original<any>(),createSshBackupTransport:sshMocks.connect}));
const confirmation=await import(new URL('../scripts/cloud-backup-confirmation.mjs',import.meta.url).href);
const policy=await import(new URL('../scripts/cloud-backup-policy.mjs',import.meta.url).href);
const envelope=await import(new URL('../scripts/cloud-backup-envelope.mjs',import.meta.url).href);
const pull=await import(new URL('../scripts/cloud-backup-pull.mjs',import.meta.url).href);
const receiver=await import(new URL('../scripts/cloud-backup-receiver.mjs',import.meta.url).href);
const cycle=await import(new URL('../scripts/cloud-backup-cycle.mjs',import.meta.url).href);
const sha=(x:any)=>createHash('sha256').update(x).digest('hex');
const json=(x:any)=>JSON.stringify(x)+'\n';
const roots:string[]=[];
let rsaPrivate:Buffer,rsaPublic:Buffer,recipient:string,signPrivate:Buffer,signPublic:string,signer:string,binaries:any;
async function pin(path:string){const hash=createHash('sha256');for await(const b of createReadStream(path))hash.update(b);return {path,sha256:hash.digest('hex')};}
/** Model a completed delivery, not mkdir's umask-dependent intermediate mode.
 * Real delivery keeps the new inode private until the full copy is durable. */
async function cloudDeliveryFixture(source:string,destination:string){
  await fs.mkdir(destination,{mode:0o700});
  for(const name of ['backup.tzenc','delivery.json','intent.json']){await fs.copyFile(join(source,name),join(destination,name));await fs.chmod(join(destination,name),name==='intent.json'?0o600:0o640);}
  await fs.chmod(destination,0o750);return destination;
}
beforeAll(async()=>{
  const rsa=generateKeyPairSync('rsa',{modulusLength:3072});rsaPrivate=Buffer.from(rsa.privateKey.export({format:'pem',type:'pkcs8'}));rsaPublic=Buffer.from(rsa.publicKey.export({format:'pem',type:'spki'}));recipient=sha(rsa.publicKey.export({format:'der',type:'spki'}));
  const ed=generateKeyPairSync('ed25519');signPrivate=Buffer.from(ed.privateKey.export({format:'pem',type:'pkcs8'}));signPublic=String(ed.publicKey.export({format:'pem',type:'spki'}));signer=sha(ed.publicKey.export({format:'der',type:'spki'}));
  binaries={python:await pin('/usr/bin/python3'),extractor:await pin(resolve('scripts/cloud-backup-restore-archive.py')),node:await pin(process.execPath),restore:await pin(resolve('scripts/backup.ts')),loader:await pin(resolve('node_modules/tsx/dist/loader.mjs'))};
},20000);
afterEach(async()=>{vi.restoreAllMocks();for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});});
async function fixture(role='mac',documentBytes:string|Buffer='明确标记的本轮合成恢复资料。\n',schemaVersion:21|22|23=23){
  const base=resolve('.local/test-backup-candidate');await fs.mkdir(base,{recursive:true,mode:0o700});const root=await fs.mkdtemp(join(base,'synthetic-'));roots.push(root);
  for(const p of ['source','work','recovery','outbox','copies','registry','receipts','server','keys'])await fs.mkdir(join(root,p),{mode:0o700});
  if(role==='cloud')await fs.chmod(join(root,'copies'),0o2750);
  if(schemaVersion!==23){
    // A new synthetic historical database, not a relabelled current Store.
    await fs.mkdir(join(root,'source/data'),{mode:0o700});
    const db=new DatabaseSync(join(root,'source/data/workbench.sqlite'));try{db.exec(`CREATE TABLE objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL); PRAGMA user_version=${schemaVersion};`);}finally{db.close();}
  }else{const store=new Store(join(root,'source/data'));store.close();}
  await fs.chmod(join(root,'source/data/workbench.sqlite'),0o600);
  const artifact=join(root,'source/artifacts',randomUUID());await fs.mkdir(artifact,{recursive:true,mode:0o700});await fs.writeFile(join(artifact,'document.md'),documentBytes,{mode:0o600});
  const saved=join(root,'saved');await backup(join(root,'source'),saved);
  const archive=join(root,'original.tar');const child=spawnSync('/usr/bin/python3',['-c',"import os,sys,tarfile\nwith tarfile.open(sys.argv[2],'w',format=tarfile.PAX_FORMAT) as t:\n for p,d,files in os.walk(sys.argv[1]):\n  for n in sorted(files):\n   f=os.path.join(p,n);t.add(f,arcname=os.path.relpath(f,sys.argv[1]),recursive=False)",saved,archive],{encoding:'utf8'});expect(child.status).toBe(0);await fs.chmod(archive,0o600);
  const plaintext=await fs.readFile(archive),manifestSha256=sha(await fs.readFile(join(saved,'manifest.json')));
  await fs.writeFile(join(root,'keys/decrypt.pem'),rsaPrivate,{mode:0o600});await fs.writeFile(join(root,'keys/receipt.pem'),signPrivate,{mode:0o600});
  const configuration={format:'tongzhou-backup-local-verification-v1',expectedDatabaseSchemaVersion:schemaVersion,receivedRoot:join(root,'copies'),workRoot:join(root,'work'),receiptsRoot:join(root,'receipts'),decryptionKeyFile:join(root,'keys/decrypt.pem'),signingKeyFile:join(root,'keys/receipt.pem'),recipientSpkiSha256:recipient,signerSpkiSha256:signer,maxBytes:2*1024**2,minimumFreeBytes:1024**2,...binaries};
  const retention={format:'tongzhou-backup-candidate-policy-v1',role,copyRoot:join(root,'copies'),registryRoot:join(root,'registry'),capacityRoots:{original:join(root,'source'),'working-backup':join(root,'work'),recovery:join(root,'recovery'),outbox:join(root,'outbox'),delivery:join(root,'copies')},maxSourceBytes:1024**2,maxCipherBytes:2*1024**2,maxStoredBytes:20*1024**2,minimumFreeBytes:1024**2,recipientSpkiSha256:recipient,signerPublicKey:signPublic,signerSpkiSha256:signer,deletionEnabled:false};
  async function item(){
    const binding={jobId:randomUUID(),operationsConfigSha256:'1'.repeat(64),sourceIdentity:'2'.repeat(64),serviceConfigurationIdentity:'3'.repeat(64),backupManifestSha256:manifestSha256,outboxConfigSha256:'4'.repeat(64)},itemId=sha(JSON.stringify({...binding,recipientSpkiSha256:recipient})),path=join(root,'copies','item-'+itemId);await fs.mkdir(path,{mode:0o700});
    const cipher=await envelope.encryptRecipientBackupEnvelope({source:async function*(){yield plaintext;},output:join(path,'backup.tzenc'),expectedPlaintextBytes:plaintext.length,expectedPlaintextSha256:sha(plaintext),publicKey:rsaPublic,recipientSpkiSha256:recipient,binding});
    const descriptor={format:'tongzhou-encrypted-backup-delivery-item-v1',status:'ready',itemId,binding,recipientSpkiSha256:recipient,plaintextBytes:plaintext.length,plaintextSha256:sha(plaintext),envelopeBytes:cipher.envelopeBytes,envelopeSha256:cipher.envelopeSha256,sourceReadySha256:sha(JSON.stringify({format:'tongzhou-encrypted-backup-outbox-ready-v1',status:'ready',itemId,binding,recipientSpkiSha256:recipient,plaintextBytes:plaintext.length,plaintextSha256:sha(plaintext),envelopeBytes:cipher.envelopeBytes,envelopeSha256:cipher.envelopeSha256,archiveChildExits:[{exitCode:0,signal:null,spawnError:false},{exitCode:0,signal:null,spawnError:false}],delivery:'not-configured'},null,2)+'\n'),deliveryConfigurationSha256:'6'.repeat(64),gcmAuthenticated:false};
    const pending={format:'tongzhou-encrypted-backup-receiver-pending-v1',status:'received',itemId,receiverConfigurationSha256:'7'.repeat(64),descriptorSha256:sha(json(descriptor)),envelopeBytes:cipher.envelopeBytes,envelopeSha256:cipher.envelopeSha256,sourceReadySha256:descriptor.sourceReadySha256,deliveryConfigurationSha256:descriptor.deliveryConfigurationSha256,confirmation:'pending-local',remoteAcknowledged:false,gcmAuthenticated:false,durable:true};
    await fs.writeFile(join(path,'delivery.json'),json(descriptor),{mode:role==='cloud'?0o640:0o600});await fs.writeFile(join(path,'intent.json'),json({itemId}),{mode:0o600});
    if(role==='cloud'){for(const name of ['backup.tzenc','delivery.json'])await fs.chmod(join(path,name),0o640);await fs.chmod(path,0o750);}else{await fs.writeFile(join(path,'receipt.pending.json'),json(pending),{mode:0o600});await fs.writeFile(join(path,'cursor.ndjson'),'{}\n',{mode:0o600});}
    return {itemId,path,descriptor,pending};
  }
  return {root,retention,configuration,item};
}
async function interruptedCandidate(){
  const f=await fixture('mac',Buffer.alloc(600000,0x73)),x=await f.item(),peer=join(f.root,'peer');await fs.rename(x.path,peer);const cipher=join(peer,'backup.tzenc');await fs.chmod(cipher,0o640);const bytes=await fs.readFile(cipher);await fs.mkdir(join(f.root,'state'),{mode:0o700});
  const c=policy.prepareBackupPullCandidate({stateDir:join(f.root,'state'),maxItems:1,maxRunMs:60000,ssh:{privateIdentityPath:join(f.root,'keys/synthetic-ssh'),knownHostsPath:join(f.root,'keys/synthetic-hosts')},receiver:{format:'tongzhou-encrypted-backup-receiver-v2',destRoot:f.retention.copyRoot,expectedDeliveryConfigurationSha256:x.descriptor.deliveryConfigurationSha256,expectedOutboxConfigSha256:x.descriptor.binding.outboxConfigSha256,expectedOperationsConfigSha256:x.descriptor.binding.operationsConfigSha256,expectedSourceIdentity:x.descriptor.binding.sourceIdentity,expectedServiceConfigurationIdentity:x.descriptor.binding.serviceConfigurationIdentity,recipientSpkiSha256:recipient,maxItemBytes:2*1024**2,maxStoredBytes:20*1024**2,minFreeBytes:1024**2,chunkBytes:262144}},f.retention);
  const ids=['dev','ino','size','mode','uid','gid','nlink','mtimeNs','ctimeNs'];let broken=false,reads=0;const offsets:number[]=[];
  const describe=async()=>{const s=await fs.lstat(cipher,{bigint:true});return {format:'tongzhou-encrypted-backup-delivery-reader-description-v1',descriptor:x.descriptor,descriptorBase64:Buffer.from(json(x.descriptor)).toString('base64'),descriptorSha256:sha(json(x.descriptor)),fileIdentity:Object.fromEntries(ids.map(k=>[k,String((s as any)[k])]))};};
  const session={close:vi.fn().mockResolvedValue({exitCode:0,signal:null}),request:vi.fn(async(req:any)=>{if(req.op==='list')return {format:'tongzhou-encrypted-backup-delivery-reader-list-v1',items:[{itemId:x.itemId,descriptorSha256:sha(json(x.descriptor)),envelopeBytes:bytes.length,envelopeSha256:sha(bytes)}],nextAfter:x.itemId};if(req.op==='describe')return describe();reads++;offsets.push(req.offset);if(!broken&&reads===2){broken=true;throw Object.assign(Error('synthetic disconnect'),{code:'E_SYNTHETIC_DISCONNECT'});}const part=bytes.subarray(req.offset,req.offset+req.length);return {format:'tongzhou-encrypted-backup-delivery-reader-chunk-v1',itemId:x.itemId,descriptorSha256:req.descriptorSha256,fileIdentity:req.fileIdentity,offset:req.offset,length:req.length,dataBase64:part.toString('base64'),chunkSha256:sha(part)};})};sshMocks.connect.mockReset();sshMocks.connect.mockResolvedValue(session);
  const first=await pull.pullEncryptedBackups(c);expect(first).toMatchObject({status:'failed',code:'E_TRANSPORT',resumeAvailable:true,pendingItemId:x.itemId,resumeOffset:262144,sshClosed:true});return {...f,x,c,cipher,bytes,offsets,session,target:join(f.retention.copyRoot,'item-'+x.itemId)};
}
async function cycleFixture({loseFirstAck=false,interruptReadOnce=false,schemaVersion=23}:{loseFirstAck?:boolean;interruptReadOnce?:boolean;schemaVersion?:21|22|23}={}){
  const f=await fixture('mac',interruptReadOnce?Buffer.alloc(600000,0x73):'本轮候选串联的合成文稿。',schemaVersion),x=await f.item(),peer=join(f.root,'cycle-peer');await fs.rename(x.path,peer);const cipher=join(peer,'backup.tzenc');await fs.chmod(cipher,0o640);const bytes=await fs.readFile(cipher);let reads=0,interrupted=false;
  for(const p of ['cycle','state','acks'])await fs.mkdir(join(f.root,p),{mode:0o700});
  // OpenSSH credential filenames require ASCII; test data and destinations
  // remain in the project's Chinese path. These are disposable fake keys.
  const sshRoot=await fs.mkdtemp(join(await fs.realpath(tmpdir()),'tz-cycle-ssh-'));roots.push(sshRoot);await fs.chmod(sshRoot,0o700);
  const identityPath=join(sshRoot,'unused-test-identity'),hostsPath=join(sshRoot,'known-hosts'),hosts='tongzhou-backup-cloud ssh-ed25519 synthetic-public-host\n';
  await fs.writeFile(identityPath,'synthetic unused SSH identity\n',{mode:0o600});await fs.writeFile(hostsPath,hosts,{mode:0o600});
  const pullConfig=policy.prepareBackupPullCandidate({stateDir:join(f.root,'state'),ssh:{host:'127.0.0.1',port:22,user:'tongzhou-backup-pull',hostKeyAlias:'tongzhou-backup-cloud',privateIdentityPath:identityPath,knownHostsPath:hostsPath,expectedKnownHostsSha256:sha(hosts),requestTimeoutMs:15000},receiver:{destRoot:f.retention.copyRoot,expectedDeliveryConfigurationSha256:x.descriptor.deliveryConfigurationSha256,expectedOutboxConfigSha256:x.descriptor.binding.outboxConfigSha256,expectedOperationsConfigSha256:x.descriptor.binding.operationsConfigSha256,expectedSourceIdentity:x.descriptor.binding.sourceIdentity,expectedServiceConfigurationIdentity:x.descriptor.binding.serviceConfigurationIdentity,recipientSpkiSha256:recipient,minFreeBytes:1024**2}},f.retention);
  const ids=['dev','ino','size','mode','uid','gid','nlink','mtimeNs','ctimeNs'];
  const session={close:vi.fn().mockResolvedValue({exitCode:0,signal:null}),request:vi.fn(async(req:any)=>{
    if(req.op==='list')return {format:'tongzhou-encrypted-backup-delivery-reader-list-v1',items:[{itemId:x.itemId,descriptorSha256:sha(json(x.descriptor)),envelopeBytes:bytes.length,envelopeSha256:sha(bytes)}],nextAfter:x.itemId};
    if(req.op==='describe'){const s=await fs.lstat(cipher,{bigint:true});return {format:'tongzhou-encrypted-backup-delivery-reader-description-v1',descriptor:x.descriptor,descriptorBase64:Buffer.from(json(x.descriptor)).toString('base64'),descriptorSha256:sha(json(x.descriptor)),fileIdentity:Object.fromEntries(ids.map(k=>[k,String((s as any)[k])]))};}
    if(interruptReadOnce&&++reads===2&&!interrupted){interrupted=true;throw Error('synthetic read disconnection');}
    const part=bytes.subarray(req.offset,req.offset+req.length);return {format:'tongzhou-encrypted-backup-delivery-reader-chunk-v1',itemId:x.itemId,descriptorSha256:req.descriptorSha256,fileIdentity:req.fileIdentity,offset:req.offset,length:req.length,dataBase64:part.toString('base64'),chunkSha256:sha(part)};
  })};sshMocks.connect.mockReset();sshMocks.connect.mockResolvedValue(session);
  const keyPath=join(f.root,'keys/cycle-tls.pem'),certPath=join(f.root,'keys/cycle-tls.crt'),configPath=join(f.root,'keys/cycle-tls.cnf');await fs.writeFile(configPath,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n',{mode:0o600});
  const made=spawnSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',configPath,'-keyout',keyPath,'-out',certPath]);expect(made.status).toBe(0);await fs.chmod(keyPath,0o600);await fs.chmod(certPath,0o600);const key=await fs.readFile(keyPath),cert=await fs.readFile(certPath);
  const target=()=>({ownerId:'owner',jobId:x.descriptor.binding.jobId,itemId:x.itemId,cipherSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient,descriptorSha256:sha(json(x.descriptor)),backupManifestSha256:x.descriptor.binding.backupManifestSha256,plaintextSha256:x.descriptor.plaintextSha256});
  const service=await new BackupReceipts({root:join(f.root,'server'),signerPublicKey:signPublic,signerSpkiSha256:signer,recipientSpkiSha256:recipient},async id=>id===x.itemId?target():undefined).init(),app=Fastify({https:{key,cert}});let requests=0,drop=loseFirstAck;
  app.post('/api/backups/:itemId/confirm',async(req,reply)=>{requests++;expect(req.headers.cookie).toBeUndefined();expect(req.headers.origin).toBeUndefined();const actor=await service.signedActor((req.params as any).itemId,req.body),result=await service.confirm(actor,x.itemId,req.body);if(drop){drop=false;reply.hijack();reply.raw.destroy();return;}return result;});
  await app.listen({host:'127.0.0.1',port:0});const address=app.server.address() as any;
  const profile={format:'tongzhou-backup-candidate-cycle-v1',stateRoot:join(f.root,'cycle'),pull:pullConfig,verification:f.configuration,confirmation:{format:'tongzhou-backup-signed-confirmation-https-v1',baseUrl:'https://127.0.0.1:'+address.port,acksRoot:join(f.root,'acks'),signerPublicKey:signPublic,signerSpkiSha256:signer,timeoutMs:5000,caFile:certPath,caSha256:sha(cert)},rotateConfirmedCopies:false,cleanupVerifiedWorkspace:true};
  return {...f,x,cipher,bytes,session,service,profile,requests:()=>requests,close:()=>app.close()};
}
async function realCycleCli(f:Awaited<ReturnType<typeof cycleFixture>>){
  const cli=resolve('scripts/cloud-backup-cycle.mjs'),hook=resolve('tests/fixtures/backup-cycle-cli-hook.mjs'),
    path=join(f.root,'cycle-config.json'),configurationPath=join(f.root,'cli-fixture.json'),observations=join(f.root,'cli-observations.ndjson');
  await fs.writeFile(path,json(f.profile),{mode:0o600});
  await fs.writeFile(configurationPath,json({cli,transport:resolve('scripts/cloud-backup-ssh-transport.mjs'),python:binaries.python.path,
    cipher:f.cipher,descriptor:join(f.root,'cycle-peer/delivery.json'),observations}),{mode:0o600});
  const invoke=async(args:string[])=>new Promise<{code:number|null;signal:NodeJS.Signals|null;pid:number;result:any;stderr:string}>((accept,reject)=>{
    const child=spawn(process.execPath,['--import',hook,cli,...args],{
      cwd:f.root,shell:false,stdio:['ignore','pipe','pipe'],timeout:30000,
      env:{PATH:'/usr/bin:/bin',NODE_NO_WARNINGS:'1',NODE_OPTIONS:'',TSX_DISABLE_CACHE:'1',NODE_DISABLE_COMPILE_CACHE:'1',TONGZHOU_SYNTHETIC_CYCLE_FIXTURE:configurationPath},
    });
    let stdout='',stderr='';child.stdout.on('data',bytes=>stdout+=bytes);child.stderr.on('data',bytes=>stderr+=bytes);
    child.once('error',reject);child.once('close',(code,signal)=>{
      try{accept({code,signal,pid:child.pid!,result:JSON.parse(stdout.trim()),stderr});}catch(error){reject(Error('actual backup CLI returned invalid JSON: '+stdout+' '+stderr,{cause:error}));}
    });
  });
  const run=(command:'check'|'run'|'resume',attemptId?:string)=>invoke([command,'--config',path,...(attemptId?['--attempt-id',attemptId]:[])]);
  return {path,run,invoke,observations:async()=>JSON.parse('['+(await fs.readFile(observations,'utf8')).trim().split('\n').join(',')+']') as {pid:number;kind:string;executable?:string;args?:string[]}[]};
}
describe.skipIf(process.platform==='win32')('local backup candidate, real crypto/restore and bounded synthetic copies',()=>{
  it.each([21,22,23] as const)('the actual schema%s prepare CLI creates a complete candidate without importing itself or changing the source configuration',async schemaVersion=>{
    const f=await cycleFixture({schemaVersion});try{
      const cli=await realCycleCli(f),{candidatePolicy,...rawPull}=f.profile.pull,input={format:'tongzhou-backup-cycle-setup-v1',stateRoot:f.profile.stateRoot,
        pull:{...rawPull,format:'tongzhou-encrypted-backup-pull-v1',maxItems:20,maxRunMs:900000},policy:candidatePolicy,verification:f.profile.verification,
        confirmation:f.profile.confirmation,rotateConfirmedCopies:false,cleanupVerifiedWorkspace:true},
        inputPath=join(f.root,'候选 设置.json'),output=join(f.root,'完整 候选.json');
      await fs.writeFile(inputPath,json(input),{mode:0o600});const original=await fs.readFile(inputPath),existing=await fs.readFile(cli.path);
      const result=await cli.invoke(['prepare','--config',inputPath,'--output',output]);
      expect(result,result.stderr).toMatchObject({code:0,signal:null,result:{status:'prepared',schemaVersion,maxRunMs:3600000,activeConfigurationChanged:false,scheduled:false,modelCalled:false}});
      const bytes=await fs.readFile(output),prepared=JSON.parse(bytes.toString());expect((await fs.stat(output)).mode&0o777).toBe(0o600);
      expect(result.result.configurationSha256).toBe(sha(bytes));expect(prepared).toMatchObject({pull:{format:'tongzhou-encrypted-backup-pull-v2',maxItems:1,maxRunMs:3600000},verification:{expectedDatabaseSchemaVersion:schemaVersion}});
      expect(await fs.readFile(inputPath)).toEqual(original);expect(await fs.readFile(cli.path)).toEqual(existing);
      expect(await cli.invoke(['check','--config',output])).toMatchObject({code:0,result:{ready:true,readinessScope:'local-only',preflight:{networkConnected:false,restorationPerformed:false,remoteConnectivityVerified:false,scheduleVerified:false}}});
      expect(await cli.invoke(['prepare','--config',inputPath,'--output',output])).toMatchObject({code:1,result:{status:'failed'}});
      expect(await fs.readFile(output)).toEqual(bytes);expect(await fs.readFile(inputPath)).toEqual(original);
      expect((await cli.observations()).filter(x=>x.kind.startsWith('transport-')||x.kind==='verification-child')).toEqual([]);
      expect(await fs.readdir(f.profile.stateRoot)).toEqual([]);expect(f.requests()).toBe(0);
    }finally{await f.close();}
  },30000);
  it.runIf(process.platform==='darwin')('the actual schedule CLI only prepares fixed inert launchd files without running a backup',async()=>{
    const f=await cycleFixture();try{
      const cli=await realCycleCli(f),inputPath=join(f.root,'日程 设置.json'),output=join(f.root,'新 日程 & 文件'),
        config={format:'tongzhou-backup-cycle-schedule-v1',node:binaries.node,cycle:await pin(resolve('scripts/cloud-backup-cycle.mjs')),configuration:await pin(cli.path),notify:true};
      await fs.writeFile(inputPath,json(config),{mode:0o600});const original=await fs.readFile(inputPath),configuration=await fs.readFile(cli.path);
      const result=await cli.invoke(['schedule','--config',inputPath,'--output',output]);
      expect(result,result.stderr).toMatchObject({code:0,signal:null,result:{status:'prepared',installed:false,scheduled:false,backupExecuted:false,activeConfigurationChanged:false,credentialsRead:false}});
      const binding=JSON.parse(await fs.readFile(join(output,'schedule-binding.json'),'utf8')),plist=await fs.readFile(result.result.plistPath,'utf8');
      expect(binding).toMatchObject({notify:true,startInterval:3600,runAtLoad:false,keepAlive:false,installed:false,activeConfigurationChanged:false});
      expect(plist).toContain('<string>--notify-macos</string>');expect(plist).not.toContain('<string>resume</string>');
      expect(await cli.invoke(['schedule','--config',inputPath,'--output',output])).toMatchObject({code:1,result:{status:'failed'}});
      expect(await fs.readFile(inputPath)).toEqual(original);expect(await fs.readFile(cli.path)).toEqual(configuration);expect(await fs.readFile(result.result.plistPath,'utf8')).toBe(plist);
      expect((await cli.observations()).filter(x=>x.kind.startsWith('transport-')||x.kind==='verification-child')).toEqual([]);
      expect(await fs.readdir(f.profile.stateRoot)).toEqual([]);expect(f.requests()).toBe(0);
    }finally{await f.close();}
  },30000);
  it.runIf(process.platform==='darwin')('the actual cycle notification flag preserves failure and never repeats an uncertain OS request',async()=>{
    const f=await cycleFixture();try{
      f.profile.pull.candidatePolicy.maxStoredBytes=3*1024**2;f.profile.pull.receiver.maxStoredBytes=3*1024**2;
      const cli=await realCycleCli(f),first=await cli.invoke(['run','--config',cli.path,'--notify-macos']);
      expect(first,first.stderr).toMatchObject({code:1,result:{status:'failed',code:'E_POLICY_RETENTION_BUDGET',unknown:false,
        notification:{status:'unknown',code:'E_NOTIFICATION_REQUEST_UNVERIFIED'}}});
      const again=await cli.invoke(['resume','--config',cli.path,'--attempt-id',first.result.attemptId,'--notify-macos']);
      expect(again).toMatchObject({code:1,result:{attemptId:first.result.attemptId,status:'failed',code:'E_POLICY_RETENTION_BUDGET',
        notification:{status:'unknown',code:'E_NOTIFICATION_REQUEST_UNVERIFIED'}}});
      expect(await cli.invoke(['check','--config',cli.path,'--notify-macos'])).toMatchObject({code:1,result:{code:'E_CYCLE_ARGUMENT'}});
      const observations=await cli.observations();expect(observations.filter(x=>x.kind==='blocked-child')).toEqual([
        expect.objectContaining({executable:'/usr/bin/osascript'})]);
      expect(observations.filter(x=>x.kind.startsWith('transport-')||x.kind==='verification-child')).toEqual([]);
      const notice=JSON.parse(await fs.readFile(join(f.profile.stateRoot,'notification.json'),'utf8'));
      expect(notice).toMatchObject({attemptId:first.result.attemptId,entries:[{code:'E_POLICY_RETENTION_BUDGET',disposition:'unknown'}]});
      expect((await fs.readdir(f.profile.stateRoot)).sort()).toEqual(['notification.json','status.json']);expect(f.requests()).toBe(0);
    }finally{await f.close();}
  },30000);
  it.runIf(process.platform==='darwin')('the actual CLI reports an early preflight error without inventing saved progress or requesting a notification',async()=>{
    const f=await cycleFixture();try{
      const cli=await realCycleCli(f);await fs.unlink(f.profile.pull.ssh.knownHostsPath);
      const failed=await cli.invoke(['run','--config',cli.path,'--notify-macos']);
      expect(failed).toMatchObject({code:1,signal:null,result:{status:'failed',code:'E_SSH_SETUP'}});
      expect(failed.result.reason).not.toContain('已保留');expect(failed.result).not.toHaveProperty('attemptId');expect(failed.result).not.toHaveProperty('notification');
      expect(await fs.readdir(f.profile.stateRoot)).toEqual([]);expect(f.requests()).toBe(0);
      expect((await cli.observations()).filter(x=>x.kind.startsWith('transport-')||['verification-child','blocked-child'].includes(x.kind))).toEqual([]);
    }finally{await f.close();}
  },30000);
  it('prepares fresh dedicated receipt keys without printing private material or accepting an existing destination',async()=>{
    const f=await fixture(),privateKeyFile=join(f.root,'keys/new-receipt.pem'),publicKeyFile=join(f.root,'keys/new-receipt-public.pem'),r=await confirmation.createBackupReceiptSigningKey({privateKeyFile,publicKeyFile});expect(r).toMatchObject({purpose:'tongzhou-backup-restoration-confirmation-v1',privateKeyPrinted:false});expect(JSON.stringify(r)).not.toContain('PRIVATE KEY');expect((await fs.stat(privateKeyFile)).mode&0o777).toBe(0o600);expect(confirmation.receiptKey(await fs.readFile(publicKeyFile),r.signerSpkiSha256).sha256).toBe(r.signerSpkiSha256);await expect(confirmation.createBackupReceiptSigningKey({privateKeyFile,publicKeyFile})).rejects.toMatchObject({code:'E_CONFIRM_KEY_EXISTS'});
  });
  it('actually authenticates, extracts and runs product restore before signing; original pending evidence stays false',async()=>{
    const f=await fixture(),x=await f.item(),before=await fs.readFile(join(x.path,'receipt.pending.json'));
    const receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId});expect(confirmation.verifyBackupReceipt(receipt,signPublic,signer)).toEqual(receipt);expect(receipt.payload).toMatchObject({jobId:x.descriptor.binding.jobId,itemId:x.itemId,cipherSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient,restoreExitCode:0,gcmAuthenticated:true,restored:true});expect(await fs.readFile(join(x.path,'receipt.pending.json'))).toEqual(before);
    const work=(await fs.readdir(join(f.root,'work')))[0];expect((await fs.stat(join(f.root,'work',work,'restored/data/workbench.sqlite'))).isFile()).toBe(true);
    expect(()=>confirmation.verifyBackupReceipt({...receipt,payload:{...receipt.payload,cipherSha256:'0'.repeat(64)}},signPublic,signer)).toThrow();expect(()=>confirmation.verifyBackupReceipt(receipt,rsaPublic.toString(),signer)).toThrow();
  },20000);
  it('keeps a failed attempt and refuses to sign altered ciphertext or run an unpinned restore',async()=>{
    const f=await fixture(),x=await f.item(),path=join(x.path,'backup.tzenc'),bytes=await fs.readFile(path);bytes[bytes.length-1]^=1;await fs.writeFile(path,bytes);
    await expect(confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId})).rejects.toBeTruthy();const names=await fs.readdir(join(f.root,'receipts'));expect(names).toHaveLength(1);expect(names[0]).toMatch(/^failed-/);const failure=JSON.parse(await fs.readFile(join(f.root,'receipts',names[0]),'utf8'));expect(failure).toMatchObject({gcmAuthenticated:false,restored:false,remoteAcknowledged:false});
    await expect(confirmation.authenticateAndRestoreBackup({...f.configuration,restore:{...binaries.restore,sha256:'0'.repeat(64)}},{itemId:x.itemId})).rejects.toMatchObject({code:'E_CONFIRM_PIN'});
  });
  it('requires explicit23 before restoring or signing a current backup and preserves each failed default21 attempt',async()=>{
    const f=await fixture(),x=await f.item(),before=await fs.readFile(join(x.path,'receipt.pending.json')),legacy:any={...f.configuration};delete legacy.expectedDatabaseSchemaVersion;
    for(const expectedDatabaseSchemaVersion of [24,null,'23'])await expect(confirmation.authenticateAndRestoreBackup({...f.configuration,expectedDatabaseSchemaVersion},{itemId:x.itemId})).rejects.toMatchObject({code:'E_CONFIRM_DATABASE_SCHEMA'});
    await expect(confirmation.authenticateAndRestoreBackup(legacy,{itemId:x.itemId})).rejects.toMatchObject({code:'E_CONFIRM_DATABASE_SCHEMA'});
    const files=await fs.readdir(join(f.root,'receipts'));expect(files).toHaveLength(1);expect(files[0]).toMatch(/^failed-/);expect(JSON.parse(await fs.readFile(join(f.root,'receipts',files[0]),'utf8'))).toMatchObject({error:'E_CONFIRM_DATABASE_SCHEMA',gcmAuthenticated:false,restored:false,remoteAcknowledged:false});expect(await fs.readFile(join(x.path,'receipt.pending.json'))).toEqual(before);
    for(const name of await fs.readdir(join(f.root,'work')))await expect(fs.lstat(join(f.root,'work',name,'restored'))).rejects.toMatchObject({code:'ENOENT'});
    const receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId});expect(receipt.payload).toMatchObject({restored:true,restoreExitCode:0});expect(await fs.readdir(join(f.root,'receipts'))).toContain(files[0]);
  },20000);
  it('refuses a malicious archive path and never creates an outside file',async()=>{
    const f=await fixture(),archive=join(f.root,'bad.tar'),outside=join(f.root,'escaped');const p=spawnSync('/usr/bin/python3',['-c',"import tarfile,io,sys\nwith tarfile.open(sys.argv[1],'w') as t:\n m=tarfile.TarInfo('../escaped');m.size=1;t.addfile(m,io.BytesIO(b'x'))",archive]);expect(p.status).toBe(0);const r=spawnSync('/usr/bin/python3',[binaries.extractor.path,archive,join(f.root,'bad-extracted'),'1048576']);expect(r.status).toBe(1);await expect(fs.lstat(outside)).rejects.toMatchObject({code:'ENOENT'});
  });
  it('reserves same-filesystem originals, working copies, restore, outbox and eight Mac slots; v2 preparation is inert',async()=>{
    const f=await fixture(),r=await policy.inspectBackupCandidatePolicy(f.retention);expect(r).toMatchObject({ready:true,requiredRecoverable:7,reservedSlots:8,confirmed:0,pending:0,deletionEnabled:false,remoteScheduleVerified:false});expect(r.filesystems).toHaveLength(1);expect(r.capacityRoots.map((x:any)=>x.role)).toEqual(['original','working-backup','recovery','outbox','delivery']);expect(r.filesystems[0].additionalPeakBytes).toBe(String(r.capacityRoots.reduce((n:bigint,x:any)=>n+BigInt(x.additionalPeakBytes),BigInt(r.metadata.additionalPeakBytes))));
    expect((await policy.inspectBackupCandidatePolicy({...f.retention,maxStoredBytes:2*1024**2})).reasons).toContain('E_POLICY_RETENTION_BUDGET');
    const candidate=policy.prepareBackupPullCandidate({stateDir:join(f.root,'state'),maxItems:50,maxRunMs:900000,ssh:{format:'tongzhou-backup-ssh-transport-v1'},receiver:{destRoot:f.retention.copyRoot}},f.retention);expect(candidate).toMatchObject({format:'tongzhou-encrypted-backup-pull-v2',maxRunMs:3600000,receiver:{chunkBytes:262144},candidatePolicy:{deletionEnabled:false}});expect(await fs.readdir(f.retention.registryRoot)).toEqual([]);
  });
  it('stops the actual pull candidate before opening SSH when seven-plus-one capacity is unavailable',async()=>{
    const f=await fixture();await fs.mkdir(join(f.root,'state'),{mode:0o700});const candidate=policy.prepareBackupPullCandidate({stateDir:join(f.root,'state'),maxItems:1,ssh:{privateIdentityPath:join(f.root,'keys/ssh'),knownHostsPath:join(f.root,'keys/known-hosts')},receiver:{destRoot:f.retention.copyRoot,recipientSpkiSha256:recipient}}, {...f.retention,maxStoredBytes:2*1024**2});
    await expect(pull.pullEncryptedBackups(candidate)).rejects.toMatchObject({code:'E_POLICY_RETENTION_BUDGET'});expect(await fs.readdir(join(f.root,'state'))).toEqual([]);
  });
  it('refuses an unknown retained policy lock without reading or reclaiming it',async()=>{
    const f=await fixture(),path=join(f.retention.registryRoot,'.policy.lock'),bytes=Buffer.from('synthetic retained unknown lock\n');await fs.writeFile(path,bytes,{mode:0o600});await expect(policy.inspectBackupCandidatePolicy(f.retention)).rejects.toMatchObject({code:'E_POLICY_BUSY'});expect(await fs.readFile(path)).toEqual(bytes);
  });
  it('records its own exact interrupted job/cursor and resumes only that explicitly selected candidate with full ciphertext and restore validation',async()=>{
    const f=await interruptedCandidate(),before=sshMocks.connect.mock.calls.length;await expect(pull.pullEncryptedBackups(f.c)).rejects.toMatchObject({code:'E_POLICY_EXPLICIT_RESUME_REQUIRED'});expect(sshMocks.connect).toHaveBeenCalledTimes(before);const checkpoint=await policy.expectedBackupReceiveForResume(f.retention,{itemId:f.x.itemId,receiver:f.c.receiver});expect(checkpoint).toMatchObject({jobId:f.x.descriptor.binding.jobId,cipherSha256:sha(f.bytes),snapshot:{offset:262144,complete:false}});const count=f.offsets.length,resumed=await pull.pullEncryptedBackups(f.c,{resumeItemId:f.x.itemId});expect(resumed).toMatchObject({status:'passed',sshClosed:true,items:[{itemId:f.x.itemId,resumedFromOffset:262144,reused:false}]});expect(f.offsets.slice(count)[0]).toBe(262144);expect(await fs.readFile(join(f.target,'backup.tzenc'))).toEqual(f.bytes);const receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:f.x.itemId});expect(receipt.payload).toMatchObject({restored:true,gcmAuthenticated:true});expect(f.session.close).toHaveBeenCalledTimes(2);
  },30000);
  it('refuses a changed remote identity on explicit resume and preserves the exact saved partial/cursor',async()=>{
    const f=await interruptedCandidate(),partial=await fs.readFile(join(f.target,'backup.partial')),cursor=await fs.readFile(join(f.target,'cursor.ndjson'));await fs.writeFile(f.cipher,f.bytes);const count=f.offsets.length,r=await pull.pullEncryptedBackups(f.c,{resumeItemId:f.x.itemId});expect(r).toMatchObject({status:'failed',code:'E_POLICY_EXPECTED_CHANGED',sshClosed:true});expect(f.offsets).toHaveLength(count);expect(await fs.readFile(join(f.target,'backup.partial'))).toEqual(partial);expect(await fs.readFile(join(f.target,'cursor.ndjson'))).toEqual(cursor);await expect(fs.lstat(join(f.target,'receipt.pending.json'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it('rejects unknown mixed files and altered cursor bytes before opening any resume connection',async()=>{
    const f=await interruptedCandidate(),connections=sshMocks.connect.mock.calls.length,unknown=join(f.target,'unknown');await fs.writeFile(unknown,'explicit synthetic unknown',{mode:0o600});await expect(pull.pullEncryptedBackups(f.c,{resumeItemId:f.x.itemId})).rejects.toMatchObject({code:'E_ITEM_INCOMPLETE'});expect(await fs.readFile(unknown,'utf8')).toBe('explicit synthetic unknown');expect(sshMocks.connect).toHaveBeenCalledTimes(connections);await fs.unlink(unknown);await fs.appendFile(join(f.target,'cursor.ndjson'),'{}\n');await expect(pull.pullEncryptedBackups(f.c,{resumeItemId:f.x.itemId})).rejects.toBeTruthy();expect(sshMocks.connect).toHaveBeenCalledTimes(connections);
  });
  it('rechecks same-filesystem peak capacity on resume and refuses a different/unrecorded item without a connection',async()=>{
    const f=await interruptedCandidate(),connections=sshMocks.connect.mock.calls.length;await expect(pull.pullEncryptedBackups(f.c,{resumeItemId:'0'.repeat(64)})).rejects.toMatchObject({code:'E_POLICY_EXPECTED_ITEM'});const actual=fs.statfs.bind(fs);vi.spyOn(fs,'statfs').mockImplementation(async(...args:any[])=>({...await(actual as any)(...args),bsize:4096n,bavail:0n}));await expect(pull.pullEncryptedBackups(f.c,{resumeItemId:f.x.itemId})).rejects.toMatchObject({code:'E_POLICY_PEAK_DISK'});expect(sshMocks.connect).toHaveBeenCalledTimes(connections);expect((await fs.stat(join(f.target,'backup.partial'))).size).toBe(262144);
  });
  it('stores eight real recoverable Mac copies, blocks a ninth, then explicitly deletes only the oldest redundant copy',async()=>{
    const f=await fixture(),items=[];for(let i=0;i<8;i++){const x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId});await policy.registerBackupCopy(f.retention,{itemId:x.itemId,receipt});items.push(x);}
    const before=await policy.inspectBackupCandidatePolicy(f.retention);expect(before).toMatchObject({ready:false,confirmed:8,reservedSlots:8});expect(before.reasons).toContain('E_POLICY_SLOTS_FULL');await expect(policy.rotateBackupCopies(f.retention)).rejects.toMatchObject({code:'E_POLICY_DELETION_DISABLED'});
    const rotated=await policy.rotateBackupCopies({...f.retention,deletionEnabled:true});expect(rotated.deleted).toEqual([items[0].itemId]);await expect(fs.lstat(items[0].path)).rejects.toMatchObject({code:'ENOENT'});for(const x of items.slice(1)){expect((await fs.stat(join(x.path,'backup.tzenc'))).isFile()).toBe(true);expect(JSON.parse(await fs.readFile(join(x.path,'receipt.pending.json'),'utf8'))).toMatchObject({gcmAuthenticated:false,remoteAcknowledged:false});}expect(await policy.inspectBackupCandidatePolicy(f.retention)).toMatchObject({ready:true,confirmed:7});
  },60000);
  it('preserves an unconfirmed eighth Mac copy and retains all files when restoration is absent',async()=>{
    const f=await fixture(),x=await f.item();await policy.registerBackupCopy(f.retention,{itemId:x.itemId});await expect(policy.rotateBackupCopies({...f.retention,deletionEnabled:true})).rejects.toMatchObject({code:'E_POLICY_NO_REDUNDANT_COPY'});expect(await fs.readFile(join(x.path,'backup.tzenc'))).not.toHaveLength(0);expect(await fs.readdir(f.retention.registryRoot)).not.toContain('.policy.lock');
  });
  it('stops deletion on an unknown file or changed registered ciphertext and keeps every recoverable copy',async()=>{
    const f=await fixture(),x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId});await policy.registerBackupCopy(f.retention,{itemId:x.itemId,receipt});await fs.writeFile(join(x.path,'unknown.txt'),'synthetic unknown',{mode:0o600});await expect(policy.rotateBackupCopies({...f.retention,deletionEnabled:true})).rejects.toMatchObject({code:'E_POLICY_COPY_SET'});expect((await fs.stat(join(x.path,'backup.tzenc'))).isFile()).toBe(true);await fs.unlink(join(x.path,'unknown.txt'));const cipher=await fs.readFile(join(x.path,'backup.tzenc'));cipher[cipher.length-1]^=1;await fs.writeFile(join(x.path,'backup.tzenc'),cipher);await expect(policy.rotateBackupCopies({...f.retention,deletionEnabled:true})).rejects.toMatchObject({code:'E_POLICY_DESCRIPTOR'});expect(await fs.readFile(join(x.path,'backup.tzenc'))).toEqual(cipher);
  },20000);
  it('keeps one cloud confirmed plus one pending and never deletes its unique confirmed copy',async()=>{
    const mac=await fixture(),x=await mac.item(),receipt=await confirmation.authenticateAndRestoreBackup(mac.configuration,{itemId:x.itemId}),cloud=await fixture('cloud');
    const toCloud=async(y:typeof x)=>cloudDeliveryFixture(y.path,join(cloud.retention.copyRoot,'item-'+y.itemId));
    const one=await toCloud(x);await policy.registerBackupCopy(cloud.retention,{itemId:x.itemId});expect(await policy.inspectBackupCandidatePolicy(cloud.retention)).toMatchObject({ready:false,pending:1,confirmed:0});await policy.confirmRegisteredBackupCopy(cloud.retention,{receipt});expect((await policy.confirmRegisteredBackupCopy(cloud.retention,{receipt})).reused).toBe(true);
    const y=await mac.item(),two=await toCloud(y);await policy.registerBackupCopy(cloud.retention,{itemId:y.itemId});expect(await policy.inspectBackupCandidatePolicy(cloud.retention)).toMatchObject({ready:false,pending:1,confirmed:1,reservedSlots:2});await expect(policy.rotateBackupCopies({...cloud.retention,deletionEnabled:true})).rejects.toMatchObject({code:'E_POLICY_NO_REDUNDANT_COPY'});expect((await fs.stat(join(one,'backup.tzenc'))).isFile()).toBe(true);expect((await fs.stat(join(two,'backup.tzenc'))).isFile()).toBe(true);
  },30000);
  it('refuses unpublished or over-permissive cloud item directories without relaxing the exact delivery mode',async()=>{
    const mac=await fixture(),x=await mac.item(),cloud=await fixture('cloud'),copy=await cloudDeliveryFixture(x.path,join(cloud.retention.copyRoot,'item-'+x.itemId));
    for(const mode of [0o700,0o2750,0o777]){
      await fs.chmod(copy,mode);
      await expect(policy.registerBackupCopy(cloud.retention,{itemId:x.itemId})).rejects.toMatchObject({code:mode===0o777?'E_CONFIRM_DIRECTORY':'E_CONFIRM_PRIVATE_DIRECTORY'});
      expect(await fs.readdir(cloud.retention.registryRoot)).toEqual([]);
      expect(await fs.readFile(join(copy,'backup.tzenc'))).toEqual(await fs.readFile(join(x.path,'backup.tzenc')));
    }
    await fs.chmod(copy,0o750);expect((await policy.registerBackupCopy(cloud.retention,{itemId:x.itemId})).reused).toBe(false);
  },20000);
  it('rotates the old cloud delivery and registered outbox only after the newer exact ciphertext has a real restoration receipt',async()=>{
    const mac=await fixture(),cloud=await fixture('cloud'),items=[];
    for(let i=0;i<2;i++){const x=await mac.item(),receipt=await confirmation.authenticateAndRestoreBackup(mac.configuration,{itemId:x.itemId}),copy=await cloudDeliveryFixture(x.path,join(cloud.retention.copyRoot,'item-'+x.itemId)),outbox=join(cloud.retention.capacityRoots.outbox,'item-'+x.itemId);await fs.mkdir(outbox,{mode:0o700});await fs.copyFile(join(x.path,'backup.tzenc'),join(outbox,'backup.tzenc'));await fs.writeFile(join(outbox,'intent.json'),json({itemId:x.itemId}),{mode:0o600});await fs.writeFile(join(outbox,'ready.json'),json({itemId:x.itemId,binding:x.descriptor.binding,envelopeSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient}),{mode:0o600});await policy.registerBackupCopy(cloud.retention,{itemId:x.itemId});await policy.confirmRegisteredBackupCopy(cloud.retention,{receipt});items.push({x,copy,outbox});}
    const result=await policy.rotateBackupCopies({...cloud.retention,deletionEnabled:true});expect(result.deleted).toEqual([items[0].x.itemId]);for(const path of [items[0].copy,items[0].outbox])await expect(fs.lstat(path)).rejects.toMatchObject({code:'ENOENT'});for(const path of [items[1].copy,items[1].outbox])expect((await fs.stat(join(path,'backup.tzenc'))).isFile()).toBe(true);expect(await policy.inspectBackupCandidatePolicy(cloud.retention)).toMatchObject({ready:true,confirmed:1,pending:0});
  },30000);
  it('independent endpoint enforces scopes, CSRF, owner and exact job/cipher bindings; confirmation is durable and idempotent',async()=>{
    const f=await fixture(),x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId});const target={ownerId:'owner',jobId:x.descriptor.binding.jobId,itemId:x.itemId,cipherSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient,descriptorSha256:sha(json(x.descriptor)),backupManifestSha256:x.descriptor.binding.backupManifestSha256,plaintextSha256:x.descriptor.plaintextSha256};
    const receipts=await new BackupReceipts({root:join(f.root,'server'),signerPublicKey:signPublic,signerSpkiSha256:signer,recipientSpkiSha256:recipient},async itemId=>itemId===x.itemId?target:undefined).init(),app=Fastify();
    await registerBackupReceiptRoutes(app,receipts,{hosts:new Set(['localhost','localhost:80']),origins:new Set(['http://localhost']),authorize(req,scope){const who=req.headers.cookie;if(!who)throw Object.assign(Error('unauthenticated'),{statusCode:401});if(who==='reader'&&scope==='backup:confirm')throw Object.assign(Error('scope'),{statusCode:403});return {userId:who==='other'?'other':'owner',csrf:'csrf'};}});
    const url='/api/backups/'+x.itemId+'/confirm',headers={cookie:'owner','x-relay-csrf':'csrf'};
    try{expect((await app.inject({method:'POST',url,payload:receipt})).statusCode).toBe(401);expect((await app.inject({method:'POST',url,headers:{cookie:'reader','x-relay-csrf':'csrf'},payload:receipt})).statusCode).toBe(403);expect((await app.inject({method:'POST',url,headers:{cookie:'owner'},payload:receipt})).statusCode).toBe(403);expect((await app.inject({method:'POST',url,headers:{cookie:'other','x-relay-csrf':'csrf'},payload:receipt})).statusCode).toBe(404);expect((await app.inject({method:'POST',url,headers,payload:{...receipt,payload:{...receipt.payload,jobId:randomUUID()}}})).statusCode).toBe(400);target.cipherSha256='0'.repeat(64);expect((await app.inject({method:'POST',url,headers,payload:receipt})).statusCode).toBe(409);target.cipherSha256=x.descriptor.envelopeSha256;
      expect((await app.inject({method:'POST',url,headers,payload:receipt})).json()).toMatchObject({reused:false});expect((await app.inject({method:'POST',url,headers,payload:receipt})).json()).toMatchObject({reused:true});expect((await app.inject({url:'/api/backups/confirmations',headers:{cookie:'owner'}})).json()).toHaveLength(1);expect((await app.inject({url:'/api/backups/confirmations',headers:{cookie:'other'}})).json()).toEqual([]);const reopened=await new BackupReceipts(receipts.configuration,receipts.target).init();expect((await reopened.confirm('owner',x.itemId,receipt)).reused).toBe(true);
    }finally{await app.close();}
  },20000);
  it('preserves a durable independent receipt when the optional cloud policy update fails and replays only that update on retry',async()=>{
    const f=await fixture(),x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId}),target={ownerId:'owner',jobId:x.descriptor.binding.jobId,itemId:x.itemId,cipherSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient,descriptorSha256:sha(json(x.descriptor)),backupManifestSha256:x.descriptor.binding.backupManifestSha256,plaintextSha256:x.descriptor.plaintextSha256},persist=vi.fn().mockRejectedValueOnce(Error('synthetic policy disk failure')).mockResolvedValue(undefined),receipts=await new BackupReceipts({root:join(f.root,'server'),signerPublicKey:signPublic,signerSpkiSha256:signer,recipientSpkiSha256:recipient},async()=>target,persist).init();
    await expect(receipts.confirm('owner',x.itemId,receipt)).rejects.toThrow('synthetic policy disk failure');expect(await fs.readdir(join(f.root,'server'))).toEqual(['confirmed-'+x.itemId+'.json']);expect((await receipts.confirm('owner',x.itemId,receipt)).reused).toBe(true);expect(persist).toHaveBeenCalledTimes(2);expect(persist).toHaveBeenLastCalledWith(receipt);
  },20000);
  it('loads only explicit private service configuration and derives status/confirmation from real registered descriptors',async()=>{
    const mac=await fixture(),x=await mac.item(),receipt=await confirmation.authenticateAndRestoreBackup(mac.configuration,{itemId:x.itemId}),cloud=await fixture('cloud');await cloudDeliveryFixture(x.path,join(cloud.retention.copyRoot,'item-'+x.itemId));await policy.registerBackupCopy(cloud.retention,{itemId:x.itemId});
    const folder=join(cloud.root,'service-config');await fs.mkdir(folder,{mode:0o700});const path=join(folder,'service.json'),configuration={format:'tongzhou-backup-receipt-service-v1',ownerId:'owner',receiptsRoot:join(cloud.root,'server'),policy:cloud.retention};await fs.writeFile(path,json(configuration),{mode:0o600});const service=await loadBackupReceiptService(path);expect(await service.status('owner')).toMatchObject({configured:true,counts:{generated:1,received:0,restored:0,confirmed:0},bytes:{total:x.descriptor.envelopeBytes,pending:x.descriptor.envelopeBytes,confirmed:0},last:{receivedAt:null,restoredAt:null}});await expect(service.status('other')).rejects.toMatchObject({statusCode:404});expect((await service.confirm('owner',x.itemId,receipt)).reused).toBe(false);const status=await service.status('owner');expect(status).toMatchObject({configured:true,counts:{generated:1,received:1,restored:1,confirmed:1},bytes:{pending:0,confirmed:x.descriptor.envelopeBytes},last:{receivedAt:receipt.payload.receivedAt,restoredAt:receipt.payload.verifiedAt}});expect(JSON.stringify(status)).not.toContain(cloud.root);expect(JSON.stringify(status)).not.toContain('PUBLIC KEY');
    const symlink=join(folder,'link.json');await fs.symlink(path,symlink);await expect(loadBackupReceiptService(symlink)).rejects.toThrow('配置文件不安全');await fs.chmod(path,0o644);await expect(loadBackupReceiptService(path)).rejects.toThrow('配置文件不安全');await fs.chmod(path,0o600);await fs.writeFile(path,json({...configuration,unexpected:true}));await expect(loadBackupReceiptService(path)).rejects.toBeTruthy();
  },30000);
  it('accepts only a bound signed machine actor, keeping browser CSRF and refusing signature tampering without a cookie',async()=>{
    const f=await fixture(),x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId}),target={ownerId:'owner',jobId:x.descriptor.binding.jobId,itemId:x.itemId,cipherSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient,descriptorSha256:sha(json(x.descriptor)),backupManifestSha256:x.descriptor.binding.backupManifestSha256,plaintextSha256:x.descriptor.plaintextSha256},service=await new BackupReceipts({root:join(f.root,'server'),signerPublicKey:signPublic,signerSpkiSha256:signer,recipientSpkiSha256:recipient},async key=>key===x.itemId?target:undefined).init(),app=Fastify();
    await registerBackupReceiptRoutes(app,service,{hosts:new Set(['localhost:80']),origins:new Set(['http://localhost']),authorize(req,scope){if(scope==='backup:confirm'&&!req.headers.cookie&&!req.headers.origin&&!req.headers['sec-fetch-site'])return service.authorizeSignedConfirm(req);if(req.headers.cookie==='owner')return {userId:'owner',csrf:'csrf'};throw Object.assign(Error('session'),{statusCode:401});}});
    try{const url='/api/backups/'+x.itemId+'/confirm';expect(await service.signedActor(x.itemId,receipt)).toBe('owner');expect((await app.inject({method:'POST',url,payload:{...receipt,signature:'A'.repeat(86)+'=='}})).statusCode).toBe(400);expect((await app.inject({method:'POST',url,headers:{cookie:'owner'},payload:receipt})).statusCode).toBe(403);expect((await app.inject({method:'POST',url,headers:{origin:'http://localhost'},payload:receipt})).statusCode).toBe(401);expect((await app.inject({method:'POST',url,payload:receipt})).json()).toMatchObject({itemId:x.itemId,reused:false});expect((await app.inject({url:'/api/backups/confirmations'})).statusCode).toBe(401);await expect(service.authorizeSignedConfirm({method:'POST',headers:{cookie:'owner'},params:{itemId:x.itemId},body:receipt} as any)).rejects.toMatchObject({statusCode:403});for(const header of ['cookie','origin','sec-fetch-site'])await expect(service.authorizeSignedConfirm({method:'POST',headers:{[header]:''},params:{itemId:x.itemId},body:receipt} as any)).rejects.toMatchObject({statusCode:403});}finally{await app.close();}
  },20000);
  it('sends a receipt over real synthetic TLS without cookies, verifies the response, persists a separate ack and never follows redirects',async()=>{
    const f=await fixture(),x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId}),keys=join(f.root,'keys'),keyPath=join(keys,'tls.pem'),certPath=join(keys,'tls.crt'),configPath=join(keys,'tls.cnf');await fs.writeFile(configPath,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n',{mode:0o600});const made=spawnSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',configPath,'-keyout',keyPath,'-out',certPath]);expect(made.status).toBe(0);await fs.chmod(keyPath,0o600);await fs.chmod(certPath,0o600);const key=await fs.readFile(keyPath),cert=await fs.readFile(certPath),target={ownerId:'owner',jobId:x.descriptor.binding.jobId,itemId:x.itemId,cipherSha256:x.descriptor.envelopeSha256,recipientSpkiSha256:recipient,descriptorSha256:sha(json(x.descriptor)),backupManifestSha256:x.descriptor.binding.backupManifestSha256,plaintextSha256:x.descriptor.plaintextSha256},service=await new BackupReceipts({root:join(f.root,'server'),signerPublicKey:signPublic,signerSpkiSha256:signer,recipientSpkiSha256:recipient},async()=>target).init(),app=Fastify({https:{key,cert}});let requests=0,redirect=false;const headers:any[]=[],hosts=new Set<string>();
    app.addHook('onRequest',async(req,reply)=>{requests++;headers.push(req.headers);if(redirect)return reply.code(302).header('location','https://127.0.0.1/redirect-target').send();});await registerBackupReceiptRoutes(app,service,{hosts,origins:new Set(),authorize(req,scope){if(scope!=='backup:confirm')throw Object.assign(Error('read requires login'),{statusCode:401});return service.authorizeSignedConfirm(req);}});
    await app.listen({host:'127.0.0.1',port:0});const address=app.server.address() as any,baseUrl='https://127.0.0.1:'+address.port,acksRoot=join(f.root,'acks');await fs.mkdir(acksRoot,{mode:0o700});hosts.add('127.0.0.1:'+address.port);const sender={format:'tongzhou-backup-signed-confirmation-https-v1',baseUrl,acksRoot,signerPublicKey:signPublic,signerSpkiSha256:signer,timeoutMs:5000};
    try{await expect(confirmation.sendBackupReceipt(sender,{receipt})).rejects.toBeTruthy();expect(requests).toBe(0);const ack=await confirmation.sendBackupReceipt({...sender,caFile:certPath,caSha256:sha(cert)},{receipt});expect(ack).toMatchObject({localReceiptId:receipt.receiptId,remoteAcknowledged:true,reused:false});expect(requests).toBe(1);expect(headers[0].cookie).toBeUndefined();expect(headers[0].origin).toBeUndefined();expect(headers[0]['sec-fetch-site']).toBeUndefined();expect((await confirmation.sendBackupReceipt({...sender,caFile:certPath,caSha256:sha(cert)},{receipt})).reused).toBe(true);expect(requests).toBe(1);redirect=true;const redirectAcks=join(f.root,'redirect-acks');await fs.mkdir(redirectAcks,{mode:0o700});await expect(confirmation.sendBackupReceipt({...sender,acksRoot:redirectAcks,caFile:certPath,caSha256:sha(cert)},{receipt})).rejects.toMatchObject({code:'E_CONFIRM_HTTPS_STATUS'});expect(requests).toBe(2);expect(await fs.readdir(redirectAcks)).toEqual([]);expect(JSON.parse(await fs.readFile(join(x.path,'receipt.pending.json'),'utf8'))).toMatchObject({gcmAuthenticated:false,remoteAcknowledged:false});await expect(confirmation.sendBackupReceipt({...sender,baseUrl:'http://127.0.0.1'},{receipt})).rejects.toMatchObject({code:'E_CONFIRM_HTTPS_URL'});
    }finally{await app.close();}
  },30000);
  it.each([21,22,23] as const)('runs one explicit schema%s candidate cycle through real receive/crypto/restore/TLS and removes only its proven verification workspace',async schemaVersion=>{
    const f=await cycleFixture({schemaVersion});try{
      const source=join(f.root,'source/data/workbench.sqlite'),sourceBytes=await fs.readFile(source);
      await fs.mkdir(join(f.root,'work','old-unrelated'),{mode:0o700});await fs.writeFile(join(f.root,'work','old-unrelated','keep.txt'),'保留的旧验证资料',{mode:0o600});
      const result=await cycle.runCandidateBackupCycle(f.profile);expect(result).toMatchObject({status:'passed',itemId:f.x.itemId,received:true,gcmAuthenticated:true,restored:true,localConfirmed:true,remoteAcknowledged:true,rotation:{deleted:[]},cleanup:{format:'tongzhou-backup-workspace-cleaned-v1',reused:false},scheduled:false});
      expect(f.requests()).toBe(1);expect(sshMocks.connect).toHaveBeenCalledTimes(1);expect(f.session.close).toHaveBeenCalledTimes(1);
      const target=join(f.retention.copyRoot,'item-'+f.x.itemId);expect(await fs.readFile(join(target,'backup.tzenc'))).toEqual(f.bytes);expect(JSON.parse(await fs.readFile(join(target,'receipt.pending.json'),'utf8'))).toMatchObject({gcmAuthenticated:false,remoteAcknowledged:false});
      expect(await fs.readdir(join(f.root,'work'))).toEqual(['old-unrelated']);expect(await fs.readFile(join(f.root,'work','old-unrelated','keep.txt'),'utf8')).toContain('保留');
      expect(await cycle.runCandidateBackupCycle(f.profile,{resumeAttemptId:result.attemptId})).toMatchObject({status:'passed',reused:true});expect(f.requests()).toBe(1);expect(sshMocks.connect).toHaveBeenCalledTimes(1);
      const metadata=await policy.listRegisteredBackupMetadata(f.retention);expect(metadata[0].receipt.payload).toMatchObject({restored:true,gcmAuthenticated:true});
      const receipt=metadata[0].receipt;expect(await confirmation.cleanupVerifiedBackupWorkspace({...f.configuration,signerPublicKey:signPublic},{receipt})).toMatchObject({reused:true});
      expect(await fs.readFile(source)).toEqual(sourceBytes);
      const original=new DatabaseSync(source,{readOnly:true});try{expect(original.prepare('PRAGMA user_version').get()?.user_version).toBe(schemaVersion);}finally{original.close();}
    }finally{await f.close();}
  },30000);
  it('rejects an explicitly wrong schema before confirmation and never guesses or changes the saved cycle configuration on resume',async()=>{
    const f=await cycleFixture({schemaVersion:21});try{
      f.profile.verification.expectedDatabaseSchemaVersion=22;
      const result=await cycle.runCandidateBackupCycle(f.profile);
      expect(result).toMatchObject({status:'failed',phase:'received',code:'E_CONFIRM_DATABASE_SCHEMA',unknown:false});
      expect(f.requests()).toBe(0);expect(sshMocks.connect).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(join(f.retention.copyRoot,'item-'+f.x.itemId,'backup.tzenc'))).toEqual(f.bytes);
      const originalState=await fs.readFile(join(f.profile.stateRoot,'status.json'));
      f.profile.verification.expectedDatabaseSchemaVersion=21;
      await expect(cycle.runCandidateBackupCycle(f.profile,{resumeAttemptId:result.attemptId})).rejects.toMatchObject({code:'E_CYCLE_STATE_CHANGED'});
      expect(await fs.readFile(join(f.profile.stateRoot,'status.json'))).toEqual(originalState);expect(sshMocks.connect).toHaveBeenCalledTimes(1);expect(f.requests()).toBe(0);
    }finally{await f.close();}
  },30000);
  it('a lost confirmation response requires explicit resume of the same receipt without another receive or restore',async()=>{
    const f=await cycleFixture({loseFirstAck:true});try{
      const result=await cycle.runCandidateBackupCycle(f.profile);expect(result).toMatchObject({status:'failed',phase:'local-confirmed',unknown:false,resumeRequired:true,lockRetained:false});expect(f.requests()).toBe(1);
      expect((await f.service.list('owner'))).toHaveLength(1);expect((await fs.readdir(join(f.root,'work'))).filter(n=>n.startsWith('verify-'))).toHaveLength(1);
      await expect(cycle.runCandidateBackupCycle(f.profile)).rejects.toMatchObject({code:'E_CYCLE_PENDING_ATTEMPT'});await expect(cycle.runCandidateBackupCycle(f.profile,{resumeAttemptId:randomUUID()})).rejects.toMatchObject({code:'E_CYCLE_RESUME_TARGET'});
      const resumed=await cycle.runCandidateBackupCycle(f.profile,{resumeAttemptId:result.attemptId});expect(resumed).toMatchObject({status:'passed',remoteAcknowledged:true});expect(f.requests()).toBe(2);expect(sshMocks.connect).toHaveBeenCalledTimes(1);expect(await fs.readdir(join(f.root,'work'))).toEqual([]);
      const receipts=(await fs.readdir(f.configuration.receiptsRoot)).filter(n=>n.startsWith('receipt-'));expect(receipts).toHaveLength(1);
    }finally{await f.close();}
  },30000);
  it('the real CLI resumes a lost signed TLS confirmation in a fresh process, without receiving or restoring twice, then rotates eight to seven',async()=>{
    const f=await cycleFixture({loseFirstAck:true});try{
      const old=[];
      for(let i=0;i<7;i++){
        const item=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:item.itemId});
        await policy.registerBackupCopy(f.retention,{itemId:item.itemId,receipt});old.push(item);
      }
      f.profile.rotateConfirmedCopies=true;f.profile.pull.candidatePolicy.deletionEnabled=true;
      const previousWork=await fs.readdir(f.configuration.workRoot),cli=await realCycleCli(f),check=await cli.run('check');
      expect(check).toMatchObject({code:0,signal:null,result:{ready:true,scheduled:false,modelCalled:false,policy:{confirmed:7,reservedSlots:8}}});
      const first=await cli.run('run');
      expect(first,first.stderr).toMatchObject({code:1,signal:null,result:{status:'failed',phase:'local-confirmed',unknown:false,resumeRequired:true,lockRetained:false}});
      expect(first.stderr).toBe('');expect(f.requests()).toBe(1);expect(sshMocks.connect).not.toHaveBeenCalled();
      const statePath=join(f.profile.stateRoot,'status.json'),firstStateBytes=await fs.readFile(statePath),firstState=JSON.parse(firstStateBytes.toString()),
        receiptPath=join(f.configuration.receiptsRoot,'receipt-'+firstState.receiptId+'.json'),receiptBytes=await fs.readFile(receiptPath),
        receipt=confirmation.verifyBackupReceipt(JSON.parse(receiptBytes.toString()),signPublic,signer);
      expect(firstState).toMatchObject({attemptId:first.result.attemptId,phase:'local-confirmed',pendingStage:null,itemId:f.x.itemId});
      expect(receipt.payload).toMatchObject({itemId:f.x.itemId,restoreExitCode:0,gcmAuthenticated:true,restored:true});
      expect(await f.service.list('owner')).toHaveLength(1);expect(await fs.readdir(f.configuration.workRoot)).toHaveLength(previousWork.length+1);
      expect(await policy.listRegisteredBackupMetadata(f.profile.pull.candidatePolicy)).toHaveLength(8);
      for(const item of old)expect((await fs.stat(join(item.path,'backup.tzenc'))).isFile()).toBe(true);
      const firstEvents=await cli.observations();
      expect(firstEvents.filter(event=>event.kind==='transport-connect')).toHaveLength(1);
      expect(firstEvents.filter(event=>event.kind==='transport-close')).toHaveLength(1);
      expect(firstEvents.filter(event=>event.kind==='verification-child').map(event=>event.executable)).toEqual([binaries.python.path,process.execPath]);
      expect(firstEvents.filter(event=>event.kind==='verification-child').every(event=>event.pid===first.pid)).toBe(true);
      expect((await fs.readdir(f.configuration.receiptsRoot)).filter(name=>name.startsWith('receipt-'))).toHaveLength(8);

      // A new CLI process must refuse an edited configuration before any new
      // receive, restore, acknowledgement or state write, even for the same ID.
      await fs.writeFile(cli.path,json({...f.profile,confirmation:{...f.profile.confirmation,timeoutMs:6000}}),{mode:0o600});
      const changed=await cli.run('resume',first.result.attemptId);
      expect(changed).toMatchObject({code:1,signal:null,result:{status:'failed',code:'E_CYCLE_STATE_CHANGED'}});
      expect(await fs.readFile(statePath)).toEqual(firstStateBytes);expect(await fs.readFile(receiptPath)).toEqual(receiptBytes);expect(f.requests()).toBe(1);
      expect((await cli.observations()).filter(event=>['transport-connect','verification-child'].includes(event.kind))).toEqual(firstEvents.filter(event=>['transport-connect','verification-child'].includes(event.kind)));
      await fs.writeFile(cli.path,json(f.profile),{mode:0o600});

      // The persisted receipt already exists. A full new-start check must
      // reject unavailable selected keys, while confirmation-only resume must
      // not require old SSH/decryption/signing capabilities it will not use.
      for(const path of [f.profile.pull.ssh.privateIdentityPath,f.profile.pull.ssh.knownHostsPath,
        f.configuration.decryptionKeyFile,f.configuration.signingKeyFile])await fs.unlink(path);
      expect(await cli.run('check')).toMatchObject({code:1,result:{status:'failed',code:'E_SSH_SETUP'}});
      const resumed=await cli.run('resume',first.result.attemptId);
      expect(resumed,resumed.stderr).toMatchObject({code:0,signal:null,result:{status:'passed',attemptId:first.result.attemptId,itemId:f.x.itemId,
        received:true,gcmAuthenticated:true,restored:true,remoteAcknowledged:true,rotation:{deleted:[old[0].itemId],retainedRecoverable:7,pendingRetained:0},cleanup:{reused:false}}});
      expect(new Set([check.pid,first.pid,changed.pid,resumed.pid]).size).toBe(4);expect(resumed.stderr).toBe('');expect(f.requests()).toBe(2);
      const finalStateBytes=await fs.readFile(statePath),finalState=JSON.parse(finalStateBytes.toString());
      expect(finalState).toMatchObject({attemptId:firstState.attemptId,receiptId:firstState.receiptId,itemId:f.x.itemId,phase:'complete',pendingStage:null});
      expect(await fs.readFile(receiptPath)).toEqual(receiptBytes);
      expect((await fs.readdir(f.configuration.receiptsRoot)).filter(name=>name.startsWith('receipt-'))).toHaveLength(8);
      expect((await fs.readdir(f.configuration.workRoot)).sort()).toEqual(previousWork.sort());
      expect((await policy.listRegisteredBackupMetadata(f.profile.pull.candidatePolicy))).toHaveLength(7);
      await expect(fs.stat(old[0].path)).rejects.toMatchObject({code:'ENOENT'});
      for(const item of [...old.slice(1),f.x])expect((await fs.stat(join(f.retention.copyRoot,'item-'+item.itemId,'backup.tzenc'))).isFile()).toBe(true);
      const acks=await fs.readdir(f.profile.confirmation.acksRoot);expect(acks).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(join(f.profile.confirmation.acksRoot,acks[0]),'utf8'))).toMatchObject({localReceiptId:firstState.receiptId,remoteAcknowledged:true});
      const after=await cli.observations();
      expect(after.filter(event=>['transport-connect','verification-child'].includes(event.kind))).toEqual(firstEvents.filter(event=>['transport-connect','verification-child'].includes(event.kind)));
      // Complete-state reuse cannot declare success while an unexplained lock
      // remains. Preserve both files, even though no operation would be replayed.
      const lockPath=join(f.profile.stateRoot,'.cycle.lock'),unknownLock=Buffer.from('synthetic lock left after completion\n');
      await fs.writeFile(lockPath,unknownLock,{mode:0o600});
      expect(await cli.run('resume',first.result.attemptId)).toMatchObject({code:1,signal:null,result:{status:'failed',code:'E_CYCLE_BUSY'}});
      expect(await fs.readFile(lockPath)).toEqual(unknownLock);expect(await fs.readFile(statePath)).toEqual(finalStateBytes);
      await fs.unlink(lockPath);
      const reused=await cli.run('resume',first.result.attemptId);
      expect(reused).toMatchObject({code:0,signal:null,result:{status:'passed',attemptId:first.result.attemptId,reused:true}});
      expect(reused.pid).not.toBe(resumed.pid);expect(f.requests()).toBe(2);expect(await fs.readFile(statePath)).toEqual(finalStateBytes);
      expect((await cli.observations()).filter(event=>['transport-connect','verification-child'].includes(event.kind))).toEqual(firstEvents.filter(event=>['transport-connect','verification-child'].includes(event.kind)));
    }finally{await f.close();}
  },60000);
  it('fresh real CLI processes preserve unfinished and unrecognized pending stages without retrying transport or restore',async()=>{
    const f=await cycleFixture();try{
      // Structurally enough for one 2MiB item plus its journal; insufficient
      // for the independently required seven copies and an eighth reserve.
      f.profile.pull.candidatePolicy.maxStoredBytes=3*1024**2;f.profile.pull.receiver.maxStoredBytes=3*1024**2;
      const cli=await realCycleCli(f),first=await cli.run('run');
      expect(first).toMatchObject({code:1,signal:null,result:{status:'failed',phase:'new',code:'E_POLICY_RETENTION_BUDGET',unknown:false}});
      const statePath=join(f.profile.stateRoot,'status.json'),state=JSON.parse(await fs.readFile(statePath,'utf8'));
      for(const [pendingStage,code] of [['verify','E_CYCLE_UNKNOWN_ATTEMPT'],['not-a-stage','E_CYCLE_STATE_CHANGED']]){
        const unknown=Buffer.from(json({...state,pendingStage}));await fs.writeFile(statePath,unknown,{mode:0o600});
        const blocked=await cli.run('resume',first.result.attemptId);
        expect(blocked).toMatchObject({code:1,signal:null,result:{status:'failed',code}});
        expect(blocked.pid).not.toBe(first.pid);expect(await fs.readFile(statePath)).toEqual(unknown);
      }
      expect((await cli.observations()).filter(event=>event.kind.startsWith('transport-')||event.kind==='verification-child')).toEqual([]);
      expect(await fs.readdir(f.configuration.receiptsRoot)).toEqual([]);expect(await fs.readdir(f.retention.copyRoot)).toEqual([]);
      expect(f.requests()).toBe(0);expect(sshMocks.connect).not.toHaveBeenCalled();
      await expect(fs.stat(join(f.profile.stateRoot,'.cycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
    }finally{await f.close();}
  },30000);
  it('a disconnected cycle resumes only its own recorded receiver cursor after an explicit same-attempt request',async()=>{
    const f=await cycleFixture({interruptReadOnce:true});try{
      const result=await cycle.runCandidateBackupCycle(f.profile);expect(result).toMatchObject({status:'failed',phase:'new',code:'E_TRANSPORT',unknown:false,resumeRequired:true});expect(f.requests()).toBe(0);
      const target=join(f.retention.copyRoot,'item-'+f.x.itemId);expect((await fs.stat(join(target,'backup.partial'))).size).toBe(262144);
      await expect(cycle.runCandidateBackupCycle(f.profile)).rejects.toMatchObject({code:'E_CYCLE_PENDING_ATTEMPT'});const count=f.session.request.mock.calls.length;
      const resumed=await cycle.runCandidateBackupCycle(f.profile,{resumeAttemptId:result.attemptId});expect(resumed).toMatchObject({status:'passed',itemId:f.x.itemId,remoteAcknowledged:true});expect(sshMocks.connect).toHaveBeenCalledTimes(2);
      const nextRead=f.session.request.mock.calls.slice(count).map(args=>args[0]).find(req=>req.op==='read');expect(nextRead.offset).toBe(262144);expect(await fs.readFile(join(target,'backup.tzenc'))).toEqual(f.bytes);
    }finally{await f.close();}
  },30000);
  it('cycle capacity refusal opens no SSH and unknown interrupted locks are never reclaimed',async()=>{
    const f=await cycleFixture();try{
      const invalidEndpoint=structuredClone(f.profile);invalidEndpoint.confirmation.baseUrl='http://127.0.0.1';await expect(cycle.runCandidateBackupCycle(invalidEndpoint)).rejects.toMatchObject({code:'E_CYCLE_CONFIRM_CONFIG'});expect(sshMocks.connect).not.toHaveBeenCalled();
      const constrained=structuredClone(f.profile);constrained.pull.candidatePolicy.maxStoredBytes=3*1024**2;constrained.pull.receiver.maxStoredBytes=3*1024**2;
      const result=await cycle.runCandidateBackupCycle(constrained);expect(result).toMatchObject({status:'failed',code:'E_POLICY_RETENTION_BUDGET',unknown:false});expect(sshMocks.connect).not.toHaveBeenCalled();expect(f.requests()).toBe(0);expect(await fs.readdir(f.retention.copyRoot)).toEqual([]);
      const lock=join(f.profile.stateRoot,'.cycle.lock');await fs.writeFile(lock,'unknown prior cycle',{mode:0o600});await expect(cycle.runCandidateBackupCycle(constrained,{resumeAttemptId:result.attemptId})).rejects.toMatchObject({code:'E_CYCLE_BUSY'});expect(await fs.readFile(lock,'utf8')).toBe('unknown prior cycle');
      await fs.unlink(lock);const statePath=join(f.profile.stateRoot,'status.json'),state=JSON.parse(await fs.readFile(statePath,'utf8'));state.pendingStage='verify';await fs.writeFile(statePath,json(state),{mode:0o600});
      await expect(cycle.runCandidateBackupCycle(constrained,{resumeAttemptId:result.attemptId})).rejects.toMatchObject({code:'E_CYCLE_UNKNOWN_ATTEMPT'});expect(sshMocks.connect).not.toHaveBeenCalled();
    }finally{await f.close();}
  },30000);
  it('cycle authenticates the actual GCM tag before any confirmation/rotation and preserves failed work',async()=>{
    const f=await cycleFixture();try{
      f.bytes[f.bytes.length-1]^=1;const d=f.x.descriptor;d.envelopeSha256=sha(f.bytes);
      // Keep structural publication hashes consistent so this fault reaches
      // the independent GCM check, rather than failing earlier publication checks.
      d.sourceReadySha256=sha(JSON.stringify({format:'tongzhou-encrypted-backup-outbox-ready-v1',status:'ready',itemId:d.itemId,binding:d.binding,recipientSpkiSha256:d.recipientSpkiSha256,plaintextBytes:d.plaintextBytes,plaintextSha256:d.plaintextSha256,envelopeBytes:d.envelopeBytes,envelopeSha256:d.envelopeSha256,archiveChildExits:[{exitCode:0,signal:null,spawnError:false},{exitCode:0,signal:null,spawnError:false}],delivery:'not-configured'},null,2)+'\n');
      await fs.writeFile(f.cipher,f.bytes,{mode:0o640});
      const result=await cycle.runCandidateBackupCycle(f.profile);expect(result,JSON.stringify(result)).toMatchObject({status:'failed',phase:'received',unknown:false,lockRetained:false});expect(f.requests()).toBe(0);
      expect((await fs.readdir(f.configuration.receiptsRoot)).some(n=>n.startsWith('failed-'))).toBe(true);expect((await fs.readdir(f.configuration.workRoot)).some(n=>n.startsWith('verify-'))).toBe(true);
      const metadata=await policy.listRegisteredBackupMetadata(f.retention);expect(metadata[0].receipt).toBeNull();expect(await fs.readFile(join(f.retention.copyRoot,'item-'+f.x.itemId,'backup.tzenc'))).toEqual(f.bytes);
    }finally{await f.close();}
  },30000);
  it('verified-work cleanup rejects extra files or changed contents and never touches the retained ciphertext',async()=>{
    const f=await fixture(),x=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:x.itemId,recordWorkspaceProof:true}),proof=JSON.parse(await fs.readFile(join(f.configuration.receiptsRoot,'workspace-'+receipt.receiptId+'.json'),'utf8')),work=join(f.configuration.workRoot,proof.workName),extra=join(work,'unexpected.txt');
    await fs.writeFile(extra,'不能擅自删除的额外资料',{mode:0o600});await expect(confirmation.cleanupVerifiedBackupWorkspace({...f.configuration,signerPublicKey:signPublic},{receipt})).rejects.toMatchObject({code:'E_CONFIRM_WORK_CHANGED'});expect(await fs.readFile(extra,'utf8')).toContain('额外资料');expect((await fs.stat(join(work,'archive.tar'))).isFile()).toBe(true);await fs.unlink(extra);
    const target=proof.files.find((file:any)=>file.path.startsWith('restored/artifacts/'));await fs.writeFile(join(work,target.path),'外部修改',{mode:0o600});await expect(confirmation.cleanupVerifiedBackupWorkspace({...f.configuration,signerPublicKey:signPublic},{receipt})).rejects.toMatchObject({code:'E_CONFIRM_WORK_CHANGED'});expect(await fs.readFile(join(work,target.path),'utf8')).toBe('外部修改');expect((await fs.stat(join(x.path,'backup.tzenc'))).isFile()).toBe(true);
  },30000);
  it('only after the eighth recoverable copy is independently confirmed does the cycle rotate the oldest, retaining seven ciphertexts and all signed receipts',async()=>{
    const f=await cycleFixture();try{
      const old=[];for(let i=0;i<7;i++){const item=await f.item(),receipt=await confirmation.authenticateAndRestoreBackup(f.configuration,{itemId:item.itemId});await policy.registerBackupCopy(f.retention,{itemId:item.itemId,receipt});old.push(item);}
      f.profile.rotateConfirmedCopies=true;f.profile.pull.candidatePolicy.deletionEnabled=true;
      const result=await cycle.runCandidateBackupCycle(f.profile);expect(result).toMatchObject({status:'passed',remoteAcknowledged:true,rotation:{deleted:[old[0].itemId],retainedRecoverable:7,pendingRetained:0}});
      expect((await policy.listRegisteredBackupMetadata(f.retention))).toHaveLength(7);expect((await fs.readdir(f.configuration.receiptsRoot)).filter(n=>n.startsWith('receipt-'))).toHaveLength(8);
      await expect(fs.stat(old[0].path)).rejects.toMatchObject({code:'ENOENT'});for(const item of [...old.slice(1),f.x])expect((await fs.stat(join(f.retention.copyRoot,'item-'+item.itemId,'backup.tzenc'))).isFile()).toBe(true);
    }finally{await f.close();}
  },60000);
});
