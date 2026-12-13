/** Inert candidate configuration and launchd-file preparation. Never installs
 * a schedule, runs a backup, reads private keys, or changes the active receiver. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {userInfo} from 'node:os';
import {prepareBackupPullCandidate} from './cloud-backup-policy.mjs';
import {runtimeExecutableHashes,runtimePins} from './distribution/runtime-pins.mjs';

const plain=x=>x&&Object.getPrototypeOf(x)===Object.prototype;
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const need=(value,code)=>{if(!value)throw Object.assign(Error(code),{code});};
const shape=(x,required,optional=[],code='E_CYCLE_SETUP_CONFIG')=>need(plain(x)&&required.every(key=>Object.hasOwn(x,key))&&Object.keys(x).every(key=>required.includes(key)||optional.includes(key)),code);
const absolute=p=>{need(typeof p==='string'&&p.startsWith('/')&&resolve(p)===p&&p.length<=4096&&!/[\\\p{Cc}\p{Cf}]/u.test(p),'E_CYCLE_SETUP_PATH');return p;};
const overlap=(a,b)=>a===b||a.startsWith(b+sep)||b.startsWith(a+sep);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const encode=x=>Buffer.from(JSON.stringify(x,null,2)+'\n');
const sameFile=(a,b)=>['dev','ino','uid','gid','mode','nlink','size','mtimeNs','ctimeNs'].every(key=>a[key]===b[key]);
const sameDirectory=(a,b)=>['dev','ino','uid','gid','mode'].every(key=>a[key]===b[key]);
const cyclePath=fileURLToPath(new URL('./cloud-backup-cycle.mjs',import.meta.url));
async function canonical(raw){const {validateBackupCycleConfiguration}=await import('./cloud-backup-cycle-configuration.mjs');return validateBackupCycleConfiguration(raw);}
function scheduleOutputPath(path){
  absolute(path);
  // Query the OS account database, not HOME: changing the launch environment
  // cannot authorize writing directly into the actual user's login-job folder.
  const account=userInfo();need(account.uid===process.getuid(),'E_CYCLE_SCHEDULE_USER');
  const home=absolute(account.homedir),fold=value=>value.normalize('NFC').toLowerCase(),
    automaticRoots=[...['/Library','/System/Library','/Network/Library',join(home,'Library')]
      .flatMap(root=>['LaunchAgents','LaunchDaemons'].map(name=>join(root,name)))],selected=fold(path);
  need(automaticRoots.every(root=>!overlap(selected,fold(root))),'E_CYCLE_SCHEDULE_AUTOSTART');
  return path;
}

export async function prepareCandidateBackupCycle(input){
  shape(input,['format','stateRoot','pull','policy','verification','confirmation','rotateConfirmedCopies','cleanupVerifiedWorkspace']);
  need(input.format==='tongzhou-backup-cycle-setup-v1','E_CYCLE_SETUP_CONFIG');
  shape(input.pull,['stateDir','ssh','receiver'],['format','maxItems','maxRunMs']);
  need(input.pull.format===undefined||['tongzhou-encrypted-backup-pull-v1','tongzhou-encrypted-backup-pull-v2'].includes(input.pull.format),'E_CYCLE_SETUP_PULL');
  if(input.pull.maxItems!==undefined)need(Number.isSafeInteger(input.pull.maxItems)&&input.pull.maxItems>=1&&input.pull.maxItems<=50,'E_CYCLE_SETUP_PULL');
  if(input.pull.maxRunMs!==undefined)need(Number.isSafeInteger(input.pull.maxRunMs)&&input.pull.maxRunMs>=60000&&input.pull.maxRunMs<=3600000,'E_CYCLE_SETUP_PULL');
  need(plain(input.pull.ssh)&&plain(input.pull.receiver),'E_CYCLE_SETUP_PULL');
  for(const [raw,prefix] of [[input.pull.ssh,'tongzhou-backup-ssh-transport'],[input.pull.receiver,'tongzhou-encrypted-backup-receiver']]){
    need(raw.format===undefined||raw.format===prefix+'-v1'||raw.format===prefix+'-v2','E_CYCLE_SETUP_PULL');
  }
  // This normalizes only the explicit v2/hour/single-item candidate settings.
  // The shared cycle validator rejects unknown nested keys and mismatched scopes.
  const pull=prepareBackupPullCandidate(input.pull,input.policy);
  return canonical({format:'tongzhou-backup-candidate-cycle-v1',stateRoot:input.stateRoot,pull,
    verification:structuredClone(input.verification),confirmation:structuredClone(input.confirmation),
    rotateConfirmedCopies:input.rotateConfirmedCopies,cleanupVerifiedWorkspace:input.cleanupVerifiedWorkspace});
}

async function anchors(path,{privateLeaf=false}={}){
  absolute(path);const result=[],uid=BigInt(process.getuid());
  for(let at=path;;at=dirname(at)){
    const before=await fs.lstat(at,{bigint:true});
    need(before.isDirectory()&&!before.isSymbolicLink()&&(before.uid===uid||before.uid===0n)&&!(before.mode&0o022n),'E_CYCLE_SCHEDULE_DIRECTORY');
    if(at===path&&privateLeaf)need(before.uid===uid&&(before.mode&0o7777n)===0o700n,'E_CYCLE_SCHEDULE_PRIVATE_DIRECTORY');
    result.push({path:at,before});if(dirname(at)===at)break;
  }
  need(await fs.realpath(path)===path,'E_CYCLE_SCHEDULE_DIRECTORY');return result;
}
async function recheckAnchors(entries){for(const x of entries)need(sameDirectory(x.before,await fs.lstat(x.path,{bigint:true})),'E_CYCLE_SCHEDULE_CHANGED');}
async function pinnedFile(pin,{privateFile=false,limit=1024*1024,collect=false,allowEmpty=false}={}){
  shape(pin,['path','sha256'],[],'E_CYCLE_SCHEDULE_PIN');absolute(pin.path);need(hash(pin.sha256),'E_CYCLE_SCHEDULE_PIN');
  const parents=await anchors(dirname(pin.path),{privateLeaf:privateFile}),before=await fs.lstat(pin.path,{bigint:true}),uid=BigInt(process.getuid());
  need(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1n&&before.uid===uid&&!(before.mode&0o022n)&&(allowEmpty||before.size>0n)&&before.size<=BigInt(limit)&&(!privateFile||(before.mode&0o7777n)===0o600n),'E_CYCLE_SCHEDULE_FILE');
  const handle=await fs.open(pin.path,constants.O_RDONLY|constants.O_NOFOLLOW),sum=createHash('sha256'),parts=[];
  try{
    need(sameFile(before,await handle.stat({bigint:true})),'E_CYCLE_SCHEDULE_CHANGED');
    for await(const bytes of handle.createReadStream({autoClose:false})){sum.update(bytes);if(collect)parts.push(bytes);}
    need(sameFile(before,await handle.stat({bigint:true}))&&sameFile(before,await fs.lstat(pin.path,{bigint:true}))&&sum.digest('hex')===pin.sha256,'E_CYCLE_SCHEDULE_PIN');
    await recheckAnchors(parents);return {path:pin.path,sha256:pin.sha256,before,parents,...(collect?{bytes:Buffer.concat(parts)}:{})};
  }finally{await handle.close();}
}
const xml=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
function plist({label,args,out,err}){
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${xml(label)}</string>\n<key>ProgramArguments</key><array>${args.map(arg=>'<string>'+xml(arg)+'</string>').join('')}</array>\n<key>StartInterval</key><integer>3600</integer>\n<key>RunAtLoad</key><false/>\n<key>KeepAlive</key><false/>\n<key>Umask</key><integer>63</integer>\n<key>WorkingDirectory</key><string>${xml(dirname(cyclePath))}</string>\n<key>StandardOutPath</key><string>${xml(out)}</string>\n<key>StandardErrorPath</key><string>${xml(err)}</string>\n</dict></plist>\n`);
}
function instructions({label,pins,notify}){
  return Buffer.from(`# 同舟候选备份日程：尚未安装\n\n这里只生成了新日程文件，没有执行备份，也没有修改原来的小时收件任务。\n\n1. 先核对正式服务器的空间、远端签名确认服务和完整候选配置；保留旧日程文件。\n2. 在同一次切换前，再核对 Node、备份程序及配置的路径和 SHA-256 与 schedule-binding.json 完全一致。这里只核对生成当时的字节，launchd 不会自动验证这些摘要；文件变化时应重新准备，不沿用此日程。\n3. 手动完成一次非空候选收件、独立恢复、远端确认及轮换验收，再由本人明确停用旧收件任务、安装新日程。两套日程不要同时启用。\n4. 此日程每小时尝试一次，安装时不会立即运行；失败或状态不明时不会自动接续旧作业或重启同一备份。请先核实并明确执行原作业的 resume。\n5. Mac 关机、休眠或离线时不保证按时收取。通知${notify?'已明确选择开启；系统接受请求不证明本人已看到':'保持关闭'}。\n6. 如需回退，先停用新日程，保留新资料和未核实状态，核对旧配置后再恢复旧日程。此目录可以保留以便检查；不要删除唯一备份。\n\n日程标签：${label}\n\n固定文件（这里只记录路径和摘要，不包含配置正文或私钥）：\n${Object.entries(pins).map(([name,pin])=>`- ${name}: ${pin.path}\n  SHA-256: ${pin.sha256}`).join('\n')}\n`);
}
async function writeOwned(path,bytes,files){
  const handle=await fs.open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);let entry;
  try{entry={path,before:await handle.stat({bigint:true}),sha256:digest(Buffer.alloc(0))};files.push(entry);await handle.writeFile(bytes);await handle.sync();entry.sha256=digest(bytes);}
  finally{try{if(entry)entry.before=await handle.stat({bigint:true});}finally{await handle.close();}}
}
async function rollback(files,directories){
  let complete=true;
  for(const x of [...files].reverse())try{
    const current=await fs.lstat(x.path,{bigint:true});
    if(!sameFile(current,x.before)||!current.isFile()||current.isSymbolicLink()||digest(await fs.readFile(x.path))!==x.sha256){complete=false;continue;}
    await fs.unlink(x.path);
  }catch(error){if(error.code!=='ENOENT')complete=false;}
  for(const x of [...directories].reverse())try{if(sameDirectory(await fs.lstat(x.path,{bigint:true}),x.before))await fs.rmdir(x.path);else complete=false;}catch(error){if(error.code!=='ENOENT')complete=false;}
  return complete;
}

export async function prepareMacBackupCycleSchedule(input,{outputDirectory}={}){
  need(process.platform==='darwin'&&typeof process.getuid==='function','E_CYCLE_SCHEDULE_MAC');
  shape(input,['format','node','cycle','configuration','notify'],[],'E_CYCLE_SCHEDULE_CONFIG');
  need(input.format==='tongzhou-backup-cycle-schedule-v1'&&typeof input.notify==='boolean','E_CYCLE_SCHEDULE_CONFIG');
  scheduleOutputPath(outputDirectory);shape(input.cycle,['path','sha256'],[],'E_CYCLE_SCHEDULE_PIN');
  need(input.cycle.path===cyclePath,'E_CYCLE_SCHEDULE_PROGRAM');
  const target=`darwin-${process.arch}`;
  need(runtimePins[target]?.version==='24.16.0'&&input.node?.sha256===runtimeExecutableHashes[target],'E_CYCLE_SCHEDULE_NODE');
  const node=await pinnedFile(input.node,{limit:256*1024*1024});
  need(Boolean(node.before.mode&0o111n),'E_CYCLE_SCHEDULE_NODE');
  const cycle=await pinnedFile(input.cycle),configuration=await pinnedFile(input.configuration,{privateFile:true,limit:65536,collect:true});
  let parsed;try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(configuration.bytes));}catch{need(false,'E_CYCLE_SCHEDULE_CONFIG');}
  const c=await canonical(parsed);
  need(c.verification.node.path===node.path&&c.verification.node.sha256===node.sha256,'E_CYCLE_SCHEDULE_NODE');
  const protectedRoots=[c.stateRoot,c.pull.stateDir,c.pull.candidatePolicy.copyRoot,c.pull.candidatePolicy.registryRoot,c.verification.workRoot,c.verification.receiptsRoot,c.confirmation.acksRoot,
    ...Object.values(c.pull.candidatePolicy.capacityRoots),dirname(c.verification.decryptionKeyFile),dirname(c.verification.signingKeyFile),dirname(c.pull.ssh.privateIdentityPath),dirname(c.pull.ssh.knownHostsPath)];
  need(protectedRoots.every(root=>!overlap(outputDirectory,root)),'E_CYCLE_SCHEDULE_OVERLAP');
  const parents=await anchors(dirname(outputDirectory)),files=[],directories=[],label='local.tongzhou.backup-cycle-candidate-'+configuration.sha256.slice(0,12),
    pins={node:{path:node.path,sha256:node.sha256},cycle:{path:cycle.path,sha256:cycle.sha256},configuration:{path:configuration.path,sha256:configuration.sha256}},
    args=[node.path,cycle.path,'run','--config',configuration.path,...(input.notify?['--notify-macos']:[])],
    logRoot=join(outputDirectory,'logs'),plistName=label+'.plist';
  try{
    await fs.mkdir(outputDirectory,{mode:0o700});directories.push({path:outputDirectory,before:await fs.lstat(outputDirectory,{bigint:true})});
    await recheckAnchors(parents);await fs.mkdir(logRoot,{mode:0o700});directories.push({path:logRoot,before:await fs.lstat(logRoot,{bigint:true})});
    const documents=[{name:plistName,bytes:plist({label,args,out:join(logRoot,'stdout.log'),err:join(logRoot,'stderr.log')})},
      {name:'切换前请核对.md',bytes:instructions({label,pins,notify:input.notify})},
      {name:'schedule-binding.json',bytes:encode({format:'tongzhou-backup-cycle-schedule-binding-v1',label,pins,notify:input.notify,
        startInterval:3600,runAtLoad:false,keepAlive:false,installed:false,activeConfigurationChanged:false})},
      {name:'logs/stdout.log',bytes:Buffer.alloc(0)},{name:'logs/stderr.log',bytes:Buffer.alloc(0)}];
    for(const document of documents){
      await recheckAnchors(parents);
      for(const x of directories)need(sameDirectory(x.before,await fs.lstat(x.path,{bigint:true})),'E_CYCLE_SCHEDULE_CHANGED');
      await writeOwned(join(outputDirectory,document.name),document.bytes,files);
    }
    for(const x of [node,cycle,configuration]){need(sameFile(x.before,await fs.lstat(x.path,{bigint:true})),'E_CYCLE_SCHEDULE_CHANGED');await recheckAnchors(x.parents);}
    await recheckAnchors(parents);for(const x of directories)need(sameDirectory(x.before,await fs.lstat(x.path,{bigint:true})),'E_CYCLE_SCHEDULE_CHANGED');
    for(const x of files){const verified=await pinnedFile({path:x.path,sha256:x.sha256},{privateFile:true,allowEmpty:true});need(sameFile(verified.before,x.before),'E_CYCLE_SCHEDULE_CHANGED');}
    need(JSON.stringify((await fs.readdir(outputDirectory)).sort())===JSON.stringify([plistName,'切换前请核对.md','schedule-binding.json','logs'].sort())&&
      JSON.stringify((await fs.readdir(logRoot)).sort())===JSON.stringify(['stderr.log','stdout.log']),'E_CYCLE_SCHEDULE_CHANGED');
    const directory=await fs.open(outputDirectory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await directory.sync();}finally{await directory.close();}
    return {format:'tongzhou-backup-cycle-schedule-prepared-v1',status:'prepared',directory:outputDirectory,label,plistPath:join(outputDirectory,plistName),
      files:documents.map(x=>({path:x.name,size:x.bytes.length,sha256:digest(x.bytes),mode:0o600})),
      installed:false,scheduled:false,backupExecuted:false,activeConfigurationChanged:false,credentialsRead:false};
  }catch(error){const rollbackComplete=await rollback(files,directories);if(!error.code)error.code='E_CYCLE_SCHEDULE_IO';error.rollbackComplete=rollbackComplete;throw error;}
}
