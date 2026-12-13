import {afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {homedir,userInfo} from 'node:os';
import {spawnSync} from 'node:child_process';
import childProcess from 'node:child_process';
import {prepareCandidateBackupCycle,prepareMacBackupCycleSchedule,type BackupCycleSetupInput} from '../scripts/cloud-backup-cycle-setup.mjs';
import {runtimeExecutableHashes} from '../scripts/distribution/runtime-pins.mjs';

const roots:string[]=[],sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex'),json=(x:unknown)=>JSON.stringify(x)+'\n';
let signerPublicKey:string,signerSpkiSha256:string;
beforeAll(()=>{const pair=generateKeyPairSync('ed25519');signerPublicKey=String(pair.publicKey.export({format:'pem',type:'spki'}));signerSpkiSha256=sha(pair.publicKey.export({format:'der',type:'spki'}));});
afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});});

async function fixture(){
  const base=resolve('.local/test-backup-cycle-setup');await fs.mkdir(base,{recursive:true,mode:0o700});
  const root=await fs.mkdtemp(join(base,'synthetic-'));roots.push(root);
  const node={path:process.execPath,sha256:runtimeExecutableHashes[`${process.platform}-${process.arch}` as keyof typeof runtimeExecutableHashes]},pin=(path:string)=>({path,sha256:'9'.repeat(64)});
  const input:BackupCycleSetupInput={format:'tongzhou-backup-cycle-setup-v1',stateRoot:join(root,'作业状态 中文 空格'),
    pull:{format:'tongzhou-encrypted-backup-pull-v1',stateDir:join(root,'收件状态'),maxItems:50,maxRunMs:900000,
      ssh:{format:'tongzhou-backup-ssh-transport-v1',host:'127.0.0.1',port:22,user:'tongzhou-backup-pull',hostKeyAlias:'tongzhou-backup-cloud',privateIdentityPath:'/private/tmp/synthetic-backup-cycle-keys/id',knownHostsPath:'/private/tmp/synthetic-backup-cycle-keys/hosts',expectedKnownHostsSha256:'8'.repeat(64),requestTimeoutMs:15000},
      receiver:{format:'tongzhou-encrypted-backup-receiver-v1',destRoot:join(root,'收到的密文'),expectedDeliveryConfigurationSha256:'1'.repeat(64),expectedOutboxConfigSha256:'2'.repeat(64),expectedOperationsConfigSha256:'3'.repeat(64),expectedSourceIdentity:'4'.repeat(64),expectedServiceConfigurationIdentity:'5'.repeat(64),recipientSpkiSha256:'6'.repeat(64),minFreeBytes:1024**2}},
    policy:{format:'tongzhou-backup-candidate-policy-v1',role:'mac',copyRoot:join(root,'收到的密文'),registryRoot:join(root,'索引'),
      capacityRoots:{original:join(root,'原资料'),'working-backup':join(root,'恢复工作'),recovery:join(root,'恢复容量'),outbox:join(root,'发件空间'),delivery:join(root,'收到的密文')},
      maxSourceBytes:1024**2,maxCipherBytes:2*1024**2,maxStoredBytes:32*1024**2,minimumFreeBytes:1024**2,recipientSpkiSha256:'6'.repeat(64),signerPublicKey,signerSpkiSha256,deletionEnabled:false},
    verification:{format:'tongzhou-backup-local-verification-v1',expectedDatabaseSchemaVersion:22,receivedRoot:join(root,'收到的密文'),workRoot:join(root,'恢复工作'),receiptsRoot:join(root,'签名回执'),decryptionKeyFile:join(root,'本人密钥','decrypt.pem'),signingKeyFile:join(root,'本人密钥','receipt.pem'),recipientSpkiSha256:'6'.repeat(64),signerSpkiSha256,maxBytes:2*1024**2,minimumFreeBytes:1024**2,
      python:pin('/usr/bin/python3'),extractor:pin(resolve('scripts/cloud-backup-restore-archive.py')),node,restore:pin(resolve('scripts/backup.ts')),loader:pin(resolve('node_modules/tsx/dist/loader.mjs'))},
    confirmation:{format:'tongzhou-backup-signed-confirmation-https-v1',baseUrl:'https://127.0.0.1:2443',acksRoot:join(root,'远端确认'),signerPublicKey,signerSpkiSha256,timeoutMs:5000},rotateConfirmedCopies:false,cleanupVerifiedWorkspace:true};
  return {root,input,node,configPath:join(root,'候选配置 中文 & <test>.json'),outputDirectory:join(root,'新日程 中文 空格 & <test>')};
}
async function scheduleFixture(){
  const f=await fixture(),configuration=await prepareCandidateBackupCycle(f.input),bytes=Buffer.from(json(configuration));
  await fs.writeFile(f.configPath,bytes,{mode:0o600});
  return {...f,configuration,schedule:{format:'tongzhou-backup-cycle-schedule-v1' as const,node:f.node,
    cycle:{path:resolve('scripts/cloud-backup-cycle.mjs'),sha256:sha(await fs.readFile(resolve('scripts/cloud-backup-cycle.mjs')))},
    configuration:{path:f.configPath,sha256:sha(bytes)},notify:false}};
}
describe.skipIf(process.platform!=='darwin')('inert candidate cycle configuration and Mac schedule preparation',()=>{
  it.each([21,22,23] as const)('prepares an explicit schema%s v2/hour/single-item configuration without filesystem access, keys or changing its input',async schemaVersion=>{
    const f=await fixture();f.input.verification.expectedDatabaseSchemaVersion=schemaVersion;
    const before=structuredClone(f.input),open=vi.spyOn(fs,'open'),read=vi.spyOn(fs,'readFile'),write=vi.spyOn(fs,'writeFile'),spawn=vi.spyOn(childProcess,'spawn');
    const c=await prepareCandidateBackupCycle(f.input);
    expect(c).toMatchObject({format:'tongzhou-backup-candidate-cycle-v1',stateRoot:f.input.stateRoot,pull:{format:'tongzhou-encrypted-backup-pull-v2',maxItems:1,maxRunMs:3600000,ssh:{format:'tongzhou-backup-ssh-transport-v2'},receiver:{format:'tongzhou-encrypted-backup-receiver-v2',chunkBytes:262144,maxItemBytes:2*1024**2,maxStoredBytes:32*1024**2}},verification:{expectedDatabaseSchemaVersion:schemaVersion}});
    expect(f.input).toEqual(before);expect(open).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();expect(spawn).not.toHaveBeenCalled();
  });
  it.each(['unknown','candidatePolicy','bad-format','bad-budget'])('refuses ambiguous raw setup fields: %s',async which=>{
    const f=await fixture(),input:any=structuredClone(f.input);
    if(which==='unknown')input.extra=true;if(which==='candidatePolicy')input.pull.candidatePolicy=input.policy;if(which==='bad-format')input.pull.ssh.format='arbitrary-transport';if(which==='bad-budget')input.pull.maxRunMs=-1;
    await expect(prepareCandidateBackupCycle(input)).rejects.toMatchObject({code:expect.stringMatching(/^E_/)});expect(await fs.readdir(f.root)).toEqual([]);
  });
  it.each(['schema','missing-schema','schema-type','recipient','signer','overlap','key-overlap','unknown-pin','unknown-receiver'])('uses shared strict identity and scope validation: %s',async which=>{
    const f=await fixture(),input:any=structuredClone(f.input);
    if(which==='schema')input.verification.expectedDatabaseSchemaVersion=24;if(which==='missing-schema')delete input.verification.expectedDatabaseSchemaVersion;if(which==='schema-type')input.verification.expectedDatabaseSchemaVersion='21';if(which==='recipient')input.verification.recipientSpkiSha256='a'.repeat(64);if(which==='signer')input.confirmation.signerSpkiSha256='a'.repeat(64);
    if(which==='overlap')input.verification.workRoot=input.pull.stateDir;if(which==='key-overlap')input.verification.signingKeyFile=join(input.policy.copyRoot,'signing.pem');
    if(which==='unknown-pin')input.verification.node.command='sh';if(which==='unknown-receiver')input.pull.receiver.command='sh';
    await expect(prepareCandidateBackupCycle(input)).rejects.toMatchObject({code:expect.stringMatching(/^E_/)});
  });
  it.each([false,true])('writes only a new private schedule with fixed argv, no shell/environment and explicit notification=%s',async notify=>{
    const f=await scheduleFixture();f.schedule.notify=notify;const configBytes=await fs.readFile(f.configPath),spawn=vi.spyOn(childProcess,'spawn');
    const result=await prepareMacBackupCycleSchedule(f.schedule,{outputDirectory:f.outputDirectory});
    expect(result).toMatchObject({status:'prepared',installed:false,scheduled:false,backupExecuted:false,activeConfigurationChanged:false,credentialsRead:false});
    expect(spawn).not.toHaveBeenCalled();expect(await fs.readFile(f.configPath)).toEqual(configBytes);
    expect((await fs.stat(f.outputDirectory)).mode&0o777).toBe(0o700);expect((await fs.stat(join(f.outputDirectory,'logs'))).mode&0o777).toBe(0o700);
    for(const file of result.files){const path=join(f.outputDirectory,file.path),bytes=await fs.readFile(path);expect(bytes.length).toBe(file.size);expect(sha(bytes)).toBe(file.sha256);expect((await fs.stat(path)).mode&0o777).toBe(0o600);}
    // Standard-library parser validates real XML, including escaped Chinese,
    // spaces and reserved XML characters in the chosen configuration/log paths.
    const parsed=spawnSync('/usr/bin/python3',['-c','import json,plistlib,sys;print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))',result.plistPath],{encoding:'utf8'});
    expect(parsed.status,parsed.stderr).toBe(0);const plist=JSON.parse(parsed.stdout);
    expect(plist.ProgramArguments).toEqual([process.execPath,resolve('scripts/cloud-backup-cycle.mjs'),'run','--config',f.configPath,...(notify?['--notify-macos']:[])]);
    expect(plist).toMatchObject({StartInterval:3600,RunAtLoad:false,KeepAlive:false,Umask:63,StandardOutPath:join(f.outputDirectory,'logs/stdout.log'),StandardErrorPath:join(f.outputDirectory,'logs/stderr.log')});
    expect(Object.keys(plist).sort()).toEqual(['Label','ProgramArguments','StartInterval','RunAtLoad','KeepAlive','Umask','WorkingDirectory','StandardOutPath','StandardErrorPath'].sort());
    expect(await fs.readFile(join(f.outputDirectory,'切换前请核对.md'),'utf8')).toContain('launchd 不会自动验证这些摘要');
    expect(JSON.stringify(result)).not.toContain('BEGIN PUBLIC KEY');expect(JSON.stringify(result)).not.toContain('decryptionKeyFile');
  });
  it('never overwrites an existing schedule target or modifies the original configuration',async()=>{
    const f=await scheduleFixture();await fs.mkdir(f.outputDirectory,{mode:0o700});await fs.writeFile(join(f.outputDirectory,'keep'),'原有资料',{mode:0o600});
    const original=await fs.readFile(f.configPath);
    await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory:f.outputDirectory})).rejects.toMatchObject({code:'EEXIST'});
    expect(await fs.readFile(join(f.outputDirectory,'keep'),'utf8')).toBe('原有资料');expect(await fs.readFile(f.configPath)).toEqual(original);
  });
  it.each([...['/Library','/System/Library','/Network/Library',join(userInfo().homedir,'Library')]
    .flatMap(root=>['LaunchAgents','LaunchDaemons'].map(name=>join(root,name)))])('rejects automatic job directory and descendants before any filesystem access: %s',async automatic=>{
    const f=await scheduleFixture(),original=await fs.readFile(f.configPath),open=vi.spyOn(fs,'open'),read=vi.spyOn(fs,'readFile'),
      mkdir=vi.spyOn(fs,'mkdir'),lstat=vi.spyOn(fs,'lstat'),write=vi.spyOn(fs,'writeFile');
    for(const outputDirectory of [automatic,join(automatic,'合成候选 中文 空格')]){
      await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory})).rejects.toMatchObject({code:'E_CYCLE_SCHEDULE_AUTOSTART'});
    }
    expect(open).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();expect(mkdir).not.toHaveBeenCalled();expect(lstat).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();
    vi.restoreAllMocks();expect(await fs.readFile(f.configPath)).toEqual(original);expect((await fs.readdir(f.root)).sort()).toEqual([f.configPath.slice(f.root.length+1)]);
  });
  it('keeps the actual account home protected when HOME is overridden, including case aliases',async()=>{
    const f=await scheduleFixture(),actualHome=userInfo().homedir,original=await fs.readFile(f.configPath);
    vi.stubEnv('HOME',join(f.root,'synthetic-environment-home'));expect(homedir()).not.toBe(actualHome);expect(userInfo().homedir).toBe(actualHome);
    const open=vi.spyOn(fs,'open'),mkdir=vi.spyOn(fs,'mkdir'),lstat=vi.spyOn(fs,'lstat');
    await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory:join(actualHome,'library','launchagents','new-candidate')})).rejects.toMatchObject({code:'E_CYCLE_SCHEDULE_AUTOSTART'});
    expect(open).not.toHaveBeenCalled();expect(mkdir).not.toHaveBeenCalled();expect(lstat).not.toHaveBeenCalled();
    vi.restoreAllMocks();expect(await fs.readFile(f.configPath)).toEqual(original);
  });
  it.each(['node-hash','cycle-hash','other-program','config-tamper','config-link','config-hardlink','config-mode','unsafe-parent','overlap','extra-field'])('rejects unsafe or changed fixed inputs before creating a schedule: %s',async which=>{
    const f=await scheduleFixture();let outputDirectory=f.outputDirectory;
    if(which==='node-hash')f.schedule.node.sha256='0'.repeat(64);if(which==='cycle-hash')f.schedule.cycle.sha256='0'.repeat(64);if(which==='other-program')f.schedule.cycle.path='/bin/sh';
    if(which==='config-tamper')await fs.appendFile(f.configPath,' ');
    if(which==='config-link'){const link=join(f.root,'config-link');await fs.symlink(f.configPath,link);f.schedule.configuration.path=link;}
    if(which==='config-hardlink')await fs.link(f.configPath,join(f.root,'config-hardlink'));
    if(which==='config-mode')await fs.chmod(f.configPath,0o644);if(which==='unsafe-parent')await fs.chmod(f.root,0o777);
    if(which==='overlap')outputDirectory=join(f.configuration.verification.workRoot,'scheduled');if(which==='extra-field')(f.schedule as any).command='sh';
    await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory})).rejects.toMatchObject({code:expect.stringMatching(/^E_/)});
    await expect(fs.lstat(outputDirectory)).rejects.toMatchObject({code:'ENOENT'});
  });
  it.each([false,true])('rolls back only its own new files, preserving unrelated files created during a failure=%s',async unrelated=>{
    const f=await scheduleFixture(),actual=fs.open.bind(fs);let injected=false;
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
      if(args[0]===join(f.outputDirectory,'切换前请核对.md')&&!injected){injected=true;if(unrelated)await fs.writeFile(join(f.outputDirectory,'本人新增.md'),'不能删除',{mode:0o600});throw Object.assign(Error('synthetic write failure'),{code:'E_SYNTHETIC'});}
      return actual(...args);
    });
    await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory:f.outputDirectory})).rejects.toMatchObject({code:'E_SYNTHETIC',rollbackComplete:!unrelated});
    if(unrelated){expect(await fs.readdir(f.outputDirectory)).toEqual(['本人新增.md']);expect(await fs.readFile(join(f.outputDirectory,'本人新增.md'),'utf8')).toBe('不能删除');}
    else await expect(fs.stat(f.outputDirectory)).rejects.toMatchObject({code:'ENOENT'});
    expect(sha(await fs.readFile(f.configPath))).toBe(f.schedule.configuration.sha256);
  });
  it('preserves an externally changed generated file when a later write fails',async()=>{
    const f=await scheduleFixture(),actual=fs.open.bind(fs);let changedPath='';
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
      if(args[0]===join(f.outputDirectory,'切换前请核对.md')){
        const name=(await fs.readdir(f.outputDirectory)).find(name=>name.endsWith('.plist'))!;changedPath=join(f.outputDirectory,name);
        await fs.appendFile(changedPath,'外部新增内容');throw Object.assign(Error('synthetic later failure'),{code:'E_SYNTHETIC'});
      }
      return actual(...args);
    });
    await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory:f.outputDirectory})).rejects.toMatchObject({code:'E_SYNTHETIC',rollbackComplete:false});
    expect(await fs.readFile(changedPath,'utf8')).toContain('外部新增内容');expect(await fs.readdir(f.outputDirectory)).toHaveLength(1);
  });
  it('rejects configuration changes during preparation, removes only its new schedule, and preserves the changed configuration',async()=>{
    const f=await scheduleFixture(),actual=fs.open.bind(fs);let changed=false;
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
      if(typeof args[0]==='string'&&args[0].endsWith('.plist')&&!changed){changed=true;await fs.appendFile(f.configPath,' ');}
      return actual(...args);
    });
    await expect(prepareMacBackupCycleSchedule(f.schedule,{outputDirectory:f.outputDirectory})).rejects.toMatchObject({code:'E_CYCLE_SCHEDULE_CHANGED',rollbackComplete:true});
    await expect(fs.stat(f.outputDirectory)).rejects.toMatchObject({code:'ENOENT'});expect(sha(await fs.readFile(f.configPath))).not.toBe(f.schedule.configuration.sha256);
  });
  it.each([21,22,23] as const)('real CLI schema%s prepare and schedule commands generate only new files while backup/SSH/notification child execution is forbidden',async schemaVersion=>{
    const f=await fixture(),setupPath=join(f.root,'setup.json'),guard=join(f.root,'forbid-children.mjs');
    f.input.verification.expectedDatabaseSchemaVersion=schemaVersion;
    await fs.writeFile(setupPath,json(f.input),{mode:0o600});
    await fs.writeFile(guard,"import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';for(const n of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])cp[n]=()=>{throw Error('synthetic guard: no backup/SSH/notification child permitted');};syncBuiltinESMExports();",{mode:0o600});
    const run=(args:string[])=>spawnSync(process.execPath,['--import',guard,resolve('scripts/cloud-backup-cycle.mjs'),...args],{cwd:f.root,encoding:'utf8',timeout:30000,env:{PATH:'/usr/bin:/bin',NODE_OPTIONS:'',NODE_NO_WARNINGS:'1'}});
    const prepared=run(['prepare','--config',setupPath,'--output',f.configPath]);expect(prepared.status,prepared.stdout+' '+prepared.stderr).toBe(0);
    expect(JSON.parse(prepared.stdout)).toMatchObject({status:'prepared',schemaVersion,activeConfigurationChanged:false,scheduled:false,modelCalled:false});
    expect(prepared.stdout).not.toContain('BEGIN PUBLIC KEY');expect(prepared.stdout).not.toContain('decryptionKeyFile');
    expect(JSON.parse(await fs.readFile(f.configPath,'utf8'))).toEqual(await prepareCandidateBackupCycle(f.input));
    const schedulePath=join(f.root,'schedule-input.json'),input={format:'tongzhou-backup-cycle-schedule-v1',node:f.node,
      cycle:{path:resolve('scripts/cloud-backup-cycle.mjs'),sha256:sha(await fs.readFile(resolve('scripts/cloud-backup-cycle.mjs')))},
      configuration:{path:f.configPath,sha256:sha(await fs.readFile(f.configPath))},notify:false};
    await fs.writeFile(schedulePath,json(input),{mode:0o600});const scheduled=run(['schedule','--config',schedulePath,'--output',f.outputDirectory]);
    expect(scheduled.status,scheduled.stdout+' '+scheduled.stderr).toBe(0);expect(JSON.parse(scheduled.stdout)).toMatchObject({status:'prepared',installed:false,scheduled:false});
    expect(await fs.readdir(f.outputDirectory)).toContain('schedule-binding.json');
    await expect(fs.stat(f.input.stateRoot)).rejects.toMatchObject({code:'ENOENT'});
    const original=await fs.readFile(f.configPath),repeat=run(['prepare','--config',setupPath,'--output',f.configPath]);expect(repeat.status).toBe(1);expect(await fs.readFile(f.configPath)).toEqual(original);
  },60000);
});
