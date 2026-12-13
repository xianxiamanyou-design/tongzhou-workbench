/** Real lease/resolver and native PTY, with an explicitly synthetic device
 * program. No server, installed identity, Agent, model or workspace binding. */
import {afterEach,beforeAll,describe,expect,it} from 'vitest';
import {spawn} from 'node:child_process';
import {chmod,copyFile,lstat,mkdir,readFile,symlink,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createStableService,resolveLeasedStableService} from '../scripts/resolve-stable-service.mjs';
import {acquireStableServiceLease,type StableServiceLease} from '../scripts/stable-service-lease.mjs';
import {inspectClassicWorkspaceEntry,runClassicWorkspaceCli} from '../scripts/distribution/classic-workspace-cli.js';

describe.runIf(process.platform==='darwin')('classic workspace entry, synthetic installation only',()=>{
  const area=resolve('.local/validation-c53-20261016/classic-workspace-entry',`unit-${randomUUID()}`),binary=join(area,'WorkspaceHelpers');
  const leases:StableServiceLease[]=[];
  async function file(path:string,bytes:string|Buffer,mode=0o600){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode});await chmod(path,mode);}
  async function run(command:string,args:string[],timeout=30000){return new Promise<{code:number|null;signal:NodeJS.Signals|null;out:string;error:string}>((accept,reject)=>{
    const child=spawn(command,args,{shell:false,cwd:resolve('.'),stdio:['ignore','pipe','pipe'],env:{HOME:process.env.HOME,USER:process.env.USER,LOGNAME:process.env.LOGNAME,PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',NODE_NO_WARNINGS:'1',CLANG_MODULE_CACHE_PATH:resolve('.local/tmp/launcher-swift-cache')}});
    let out='',error='';const timer=setTimeout(()=>child.kill('SIGTERM'),timeout);child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>error+=b);
    child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('close',(code,signal)=>{clearTimeout(timer);accept({code,signal,out,error});});
  });}
  async function fixture(identity=true,revisionSupport=false){
    const root=join(area,`installation-${randomUUID()}`),source=join(root,'.local/stable-services/synthetic/source');
    await mkdir(root,{recursive:true,mode:0o700});
    const program=`import {createInterface} from 'node:readline/promises';import {writeFile} from 'node:fs/promises';import {join} from 'node:path';
const action=process.argv[3];if(process.argv[2]!=='workspace'||!['register','receive','writeback'].includes(action)||process.argv.length!==4)throw Error('wrong command');
if(action!=='register'&&!${JSON.stringify(revisionSupport)}){console.log('old usage exit0 must never count as new action success');process.exit(0);}
if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('not a PTY');
const rl=createInterface({input:process.stdin,output:process.stdout});
try{const original=await rl.question('原目录绝对路径：');const copy=await rl.question('工作副本根绝对路径（已存在、与原目录分开）：');
const manual=await rl.question('SYNTHETIC 本人确认文字：');
await writeFile(join(process.env.RELAY_DEVICE_DATA_DIR,'synthetic-observation.json'),JSON.stringify({synthetic:true,argv:process.argv.slice(2),cwd:process.cwd(),parent:process.env.RELAY_DEVICE_DATA_DIR,original,copy,manual,tty:true,unexpectedEnv:process.env.RELAY_DATA_DIR??null}),{mode:0o600,flag:'wx'});console.log('synthetic-finished-no-registration');}finally{rl.close();}`;
    for(const [path,bytes]of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}','apps/server/src/main.ts':'// Synthetic only, never started.','apps/web/dist/index.html':'Synthetic only','node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'// Synthetic unused dependency','scripts/device.ts':program}))await file(join(source,path),bytes);
    if(revisionSupport)await file(join(source,'scripts/local-workspace.ts'),'export const localWorkspaceRevisionProtocol=1;\n');
    for(const name of ['classic-typescript-runtime.mjs','manifest.mjs','runtime-pins.mjs']){
      const target=join(source,'scripts/distribution',name);await mkdir(dirname(target),{recursive:true,mode:0o700});await copyFile(resolve('scripts/distribution',name),target);await chmod(target,0o600);
    }
    await createStableService(root,'.local/stable-services/synthetic/source','1'.repeat(40));
    const lease=await acquireStableServiceLease(root,{purpose:'launch'});leases.push(lease);
    const selection=await resolveLeasedStableService(root,lease);await lease.registerChild(process.pid,selection);await lease.running();
    await file(join(root,'.local/server.lock'),JSON.stringify({pid:process.pid}));
    const identityPath=join(root,'.local/executor-device/device-identity.json');
    if(identity)await file(identityPath,JSON.stringify({synthetic:true,token:'synthetic-secret-must-not-appear'}));
    return {root,source,lease,identityPath};
  }
  afterEach(async()=>{for(const lease of leases.splice(0)){await lease.childExited();await lease.release();}});
  beforeAll(async()=>{
    await mkdir(area,{recursive:true,mode:0o700});
    const prefix=(await readFile('scripts/launcher/Launcher.swift','utf8')).split('final class Launcher:')[0],harness=join(area,'main.swift');
    await file(harness,prefix+String.raw`
func check(_ value: @autoclosure () -> Bool, _ message:String){if !value(){fputs(message+"\n",stderr);exit(1)}}
func refuses(_ action:() throws -> Void){do{try action();fputs("unexpected acceptance\n",stderr);exit(1)}catch{}}
let mode=CommandLine.arguments[1],root=URL(fileURLWithPath:CommandLine.arguments[2])
if mode == "directories" {
 var paths=ClassicWorkspaceDirectories();let firstCancel=try paths.selectOriginal(nil);check(!firstCancel,"cancel original");check(paths.original==nil,"cancel kept original")
 _ = try paths.selectOriginal(root);let secondCancel=try paths.selectCopy(nil);check(!secondCancel,"cancel copy");check(paths.original==nil && paths.copyRoot==nil,"cancel retained paths")
 _ = try paths.selectOriginal(root);refuses{_ = try paths.selectCopy(root)}
 _ = try paths.selectOriginal(root);_ = try paths.selectCopy(URL(fileURLWithPath:CommandLine.arguments[3]));check(paths.original!.path==root.path,"literal original changed")
 refuses{_ = try paths.selectOriginal(URL(fileURLWithPath:CommandLine.arguments[4]))}
 print("native-directory-cancel-reopen-disjoint-literal-ok")
} else if mode == "relay" {
 var relay=ClassicWorkspacePromptRelay(original:"/中文 空格/$literal",copyRoot:"/副本 'quote'")
 check(relay.answer("请选择白名单/确认上传") == nil,"approval autoanswered")
 check(relay.answer("原目录绝对路径：") == "/中文 空格/$literal\n","literal original changed")
 check(relay.answer("原目录绝对路径：") == nil,"original repeated")
 check(relay.answer("工作副本根绝对路径（已存在、与原目录分开）：") == "/副本 'quote'\n","literal copy changed")
 check(relay.answer("请选择白名单/确认上传 原目录绝对路径：") == nil && relay.answers == 2,"extra autoanswer")
 let args=classicWorkspaceArguments(root,bindingHash:String(repeating:"a",count:64))
 check(args.count==9 && args[3]==root.appendingPathComponent("scripts/distribution/classic-workspace-cli.ts").path && args[4]=="--run" && args[7]=="--expected-binding-hash","fixed arguments changed")
 for action:ClassicWorkspaceAction in [.receive,.writeback] {let fixed=classicWorkspaceArguments(root,bindingHash:String(repeating:"a",count:64),action:action);check(fixed.count==11 && Array(fixed.suffix(2))==["--action",action.rawValue],"fixed action changed")}
 print("only-two-directory-answers-fixed-cli-ok")
} else if mode == "pty" || mode == "manual" || mode == "unsupported" {
 let node=URL(fileURLWithPath:CommandLine.arguments[3]),original=URL(fileURLWithPath:CommandLine.arguments[5]),copy=URL(fileURLWithPath:CommandLine.arguments[6])
 let p=Process();p.executableURL=node;p.currentDirectoryURL=root
 p.arguments=["--experimental-transform-types","--import",CommandLine.arguments[7],CommandLine.arguments[8],"--run","--root",root.path,"--expected-binding-hash",CommandLine.arguments[4]]
 if mode != "pty" {p.arguments! += ["--action",CommandLine.arguments[9]]}
 p.environment=["HOME":NSHomeDirectory(),"USER":NSUserName(),"LOGNAME":NSUserName(),"PATH":node.deletingLastPathComponent().path+":/usr/bin:/bin","NODE_NO_WARNINGS":"1","LANG":"zh_CN.UTF-8","TERM":"dumb","RELAY_DATA_DIR":"must-be-removed"]
 let session = mode == "pty" ? ClassicWorkspaceSession(process:p,original:original,copyRoot:copy) : ClassicWorkspaceSession(process:p)
 var done=false,sent=false,first=false,second=false,code:Int32 = -1,complete=false,output=""
 try session.start(output:{text in
   output=text
   if mode == "manual" && text.contains("原目录绝对路径：") && !first {first=true;DispatchQueue.main.asyncAfter(deadline:.now()+0.1){check(!output.contains("工作副本根绝对路径"),"manual action autoanswered original prompt");try! session.submit("MANUAL-FIRST")}}
   if mode == "manual" && text.contains("工作副本根绝对路径（已存在、与原目录分开）：") && !second {second=true;DispatchQueue.main.asyncAfter(deadline:.now()+0.1){check(!output.contains("SYNTHETIC 本人确认文字"),"manual action autoanswered copy prompt");try! session.submit("MANUAL-SECOND")}}
   if text.contains("SYNTHETIC 本人确认文字：") && !sent {sent=true;do{try session.submit("MANUAL-SYNTHETIC-ONLY")}catch{fputs("manual input failed\n",stderr)}}
 },completion:{c,ok in code=c;complete=ok;done=true})
 let deadline=Date().addingTimeInterval(18)
 while !done && Date()<deadline {RunLoop.current.run(until:Date().addingTimeInterval(0.01))}
 if !done {session.cancel();let closeDeadline=Date().addingTimeInterval(5);while !done && Date()<closeDeadline{RunLoop.current.run(until:Date().addingTimeInterval(0.01))}}
 check(done && !p.isRunning,"owned PTY child has no actual close")
 if mode == "unsupported" {check(complete && code==1 && output.contains("当前日常版本尚不支持") && !output.contains("old usage exit0"),"unsupported old action dispatched: "+output);print("unsupported-old-action-refused-close1");}
 else {check(complete && code==0,"PTY failed: "+output);check(sent && output.contains("synthetic-finished-no-registration"),"explicit third answer missing");print(mode == "pty" ? "actual-pty-child-close0-explicit-third-answer-ok" : "actual-manual-action-no-autoanswer-close0")}
}
`);
    const built=await run('/usr/bin/swiftc',['-sdk','/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk','-target',`${process.arch==='arm64'?'arm64':'x86_64'}-apple-macosx13.5`,'-swift-version','5','-module-cache-path',resolve('.local/tmp/launcher-swift-cache'),'-framework','AppKit','-o',binary,harness],120000);
    await file(join(area,'compile.log'),built.error);expect(built.code,built.error).toBe(0);
  },120000);
  it('binds current source/data/real running lease to the historic identity location without exposing its body',async()=>{
    const f=await fixture(),view=await inspectClassicWorkspaceEntry(f.root);
    expect(view).toMatchObject({state:'ready',sourceDirectory:f.source,dataDirectory:join(f.root,'.local'),executorParent:join(f.root,'.local'),launchAuthorized:false});
    expect(JSON.stringify(view)).not.toContain('synthetic-secret');expect(await readFile(f.identityPath,'utf8')).toContain('synthetic-secret');
  });
  it('reports missing identity without creating or borrowing another installation identity',async()=>{
    const f=await fixture(false),view=await inspectClassicWorkspaceEntry(f.root);expect(view.state).toBe('needs-device');
    await expect(lstat(dirname(f.identityPath))).rejects.toMatchObject({code:'ENOENT'});
  });
  it('refuses public or linked identity and detects an exact binding change',async()=>{
    const f=await fixture(),before=await inspectClassicWorkspaceEntry(f.root);await chmod(f.identityPath,0o644);
    await expect(inspectClassicWorkspaceEntry(f.root)).rejects.toThrow();await chmod(f.identityPath,0o600);
    await file(f.identityPath,'{"synthetic":"changed identity metadata"}');expect((await inspectClassicWorkspaceEntry(f.root)).bindingHash).not.toBe(before.bindingHash);
    const linked=join(f.root,'.local/linked-identity');await symlink(f.identityPath,linked);
    // The canonical executor itself cannot be redirected to another identity.
    const second=await fixture(false);await symlink(dirname(f.identityPath),dirname(second.identityPath));await expect(inspectClassicWorkspaceEntry(second.root)).rejects.toThrow();
  });
  it('rejects wrong server PID and changed selected source instead of dispatching',async()=>{
    const f=await fixture();await file(join(f.root,'.local/server.lock'),JSON.stringify({pid:2147483647}));await expect(inspectClassicWorkspaceEntry(f.root)).rejects.toThrow();
    await file(join(f.root,'.local/server.lock'),JSON.stringify({pid:process.pid}));await file(join(f.source,'scripts/device.ts'),'throw Error("changed source")');await expect(inspectClassicWorkspaceEntry(f.root)).rejects.toThrow();
  });
  it('does not accept arbitrary command options or noninteractive execution',async()=>{
    await expect(runClassicWorkspaceCli(['--run','--root',area,'--command','whoami'])).rejects.toThrow();
    await expect(runClassicWorkspaceCli(['--run','--root',area,'--expected-binding-hash','a'.repeat(64)])).rejects.toThrow('交互窗');
    await expect(runClassicWorkspaceCli(['--run','--root',area,'--expected-binding-hash','a'.repeat(64),'--action','delete'])).rejects.toThrow('参数无效');
  });
  it('keeps native cancel/reopen and Chinese/space directory choices literal',async()=>{
    const original=join(area,'原目录 中文 $literal'),copy=join(area,"副本 'quoted'"),ambiguous=join(area,'目录末尾空格 ');await mkdir(original,{mode:0o700});await mkdir(copy,{mode:0o700});await mkdir(ambiguous,{mode:0o700});
    const result=await run(binary,['directories',original,copy,ambiguous]);expect(result.code,result.error).toBe(0);expect(result.out).toContain('cancel-reopen');
    const relay=await run(binary,['relay',area]);expect(relay.code,relay.error).toBe(0);expect(relay.out).toContain('only-two-directory');
  });
  it('uses an actual native PTY with the fixed selected synthetic program and explicit final input',async()=>{
    const f=await fixture(),view=await inspectClassicWorkspaceEntry(f.root),original=join(area,'PTY 原目录'),copy=join(area,'PTY 副本根');await mkdir(original,{mode:0o700});await mkdir(copy,{mode:0o700});
    const result=await run(binary,['pty',f.root,process.execPath,view.bindingHash,original,copy,resolve('scripts/distribution/classic-typescript-runtime.mjs'),resolve('scripts/distribution/classic-workspace-cli.ts')]);
    expect(result.code,result.error).toBe(0);expect(result.out).toContain('actual-pty-child-close0');
    expect(JSON.parse(await readFile(join(f.root,'.local/synthetic-observation.json'),'utf8'))).toEqual({synthetic:true,argv:['workspace','register'],cwd:f.source,parent:join(f.root,'.local'),original,copy,manual:'MANUAL-SYNTHETIC-ONLY',tty:true,unexpectedEnv:null});
  },30000);
  it('advertises new actions only for the selected immutable source protocol declaration',async()=>{
    const old=await fixture(),modern=await fixture(true,true);
    expect((await inspectClassicWorkspaceEntry(old.root)).availableActions).toEqual(['register']);
    const current=await inspectClassicWorkspaceEntry(modern.root);expect(current.availableActions).toEqual(['register','receive','writeback']);
    expect(()=>{(current.availableActions as string[]).push('execute');}).toThrow();
  });
  it.each(['receive','writeback'])('runs fixed %s in an actual PTY with no automatic directory or confirmation answers',async action=>{
    const f=await fixture(true,true),view=await inspectClassicWorkspaceEntry(f.root);
    const result=await run(binary,['manual',f.root,process.execPath,view.bindingHash,'/unused-original','/unused-copy',resolve('scripts/distribution/classic-typescript-runtime.mjs'),resolve('scripts/distribution/classic-workspace-cli.ts'),action]);
    expect(result.code,result.error).toBe(0);expect(result.out).toContain('actual-manual-action-no-autoanswer-close0');
    expect(JSON.parse(await readFile(join(f.root,'.local/synthetic-observation.json'),'utf8'))).toMatchObject({synthetic:true,argv:['workspace',action],cwd:f.source,parent:join(f.root,'.local'),original:'MANUAL-FIRST',copy:'MANUAL-SECOND',manual:'MANUAL-SYNTHETIC-ONLY',tty:true});
  },30000);
  it.each(['receive','writeback'])('rejects %s before an unsupported old CLI can print usage and exit0',async action=>{
    const f=await fixture(),view=await inspectClassicWorkspaceEntry(f.root);
    const result=await run(binary,['unsupported',f.root,process.execPath,view.bindingHash,'/unused-original','/unused-copy',resolve('scripts/distribution/classic-typescript-runtime.mjs'),resolve('scripts/distribution/classic-workspace-cli.ts'),action]);
    expect(result.code,result.error).toBe(0);expect(result.out).toContain('unsupported-old-action-refused-close1');
    await expect(lstat(join(f.root,'.local/synthetic-observation.json'))).rejects.toMatchObject({code:'ENOENT'});
  },30000);
});
