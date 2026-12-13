/** Foundation-only helpers and actual bounded synthetic child processes.
 * Does not launch NSApp, a server, an Agent, or the user's installed app. */
import {beforeAll,describe,expect,it} from 'vitest';
import {spawn} from 'node:child_process';
import {chmod,lstat,mkdir,readFile,symlink,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';

describe.runIf(process.platform==='darwin')('classic Mac update helpers without GUI or daily mutations',()=>{
  const root=resolve('.local/validation-c47-20261015/classic-launcher-ui',`unit-${randomUUID()}`),binary=join(root,'ClassicLauncherHelpers');
  async function file(path:string,value:string,mode=0o600){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,value,{mode});await chmod(path,mode);}
  async function run(command:string,args:string[]){return new Promise<{code:number|null;out:string;error:string}>((accept,reject)=>{
    const child=spawn(command,args,{shell:false,cwd:root,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'C',CLANG_MODULE_CACHE_PATH:resolve('.local/tmp/launcher-swift-cache')}});let out='',error='';
    child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>error+=b);child.once('error',reject);child.once('close',code=>accept({code,out,error}));
  });}
  const candidate={format:'tongzhou-classic-upgrade-candidate',schemaVersion:1,sourceDirectory:'.local/stable-services/c47/source',sourceRef:'a'.repeat(40),sourceHash:'b'.repeat(64)};
  beforeAll(async()=>{
    await mkdir(root,{recursive:true,mode:0o700});
    const source=await readFile('scripts/launcher/Launcher.swift','utf8'),prefix=source.split('final class Launcher:')[0];
    const harness=join(root,'main.swift');
    await file(harness,prefix+String.raw`
func check(_ condition: @autoclosure () -> Bool, _ message: String) { if !condition() { fputs(message + "\n", stderr); exit(1) } }
func refuses(_ action: () throws -> Void) { do { try action(); fputs("Unexpected acceptance\n", stderr); exit(1) } catch {} }
let mode = CommandLine.arguments[1], location = URL(fileURLWithPath: CommandLine.arguments[2])
if mode == "selection" {
    var gate = ClassicProjectAccessSelection()
    check(!gate.approved, "access approved before selection")
    let cancelled = try gate.apply(nil, root: location)
    check(!cancelled && !gate.approved, "cancel granted access")
    let selected = try gate.apply(location, root: location)
    check(selected && gate.approved, "exact selection refused")
    let cancelledAgain = try gate.apply(nil, root: location)
    check(!cancelledAgain && !gate.approved, "cancel retained prior approval")
    refuses { _ = try gate.apply(location.deletingLastPathComponent(), root: location) }
    check(!gate.approved, "wrong folder granted access")
    refuses { _ = try gate.apply(URL(fileURLWithPath: CommandLine.arguments[3]), root: location) }
    check(!gate.approved, "symlink folder granted access")
    let reselected = try gate.apply(location, root: location)
    check(reselected && gate.approved, "explicit reselection unavailable")
    print("selection-cancel-retry-checked-without-opening-project-files")
} else if mode == "candidate" {
    let bytes = try classicPrivateBytes(location)
    let value = try ClassicCandidate.parse(bytes)
    check(value.sourceDirectory == ".local/stable-services/c47/source", "wrong candidate")
    let record = try classicObject(bytes)
    for patch: [String: Any] in [["schemaVersion": true], ["extra": "unexpected"], ["sourceDirectory": "../outside"], ["sourceRef": "bad"], ["sourceHash": "bad"]] {
        var bad = record; for (key, value) in patch { bad[key] = value }
        refuses { _ = try ClassicCandidate.parse(JSONSerialization.data(withJSONObject: bad)) }
    }
    print("candidate-checked")
} else if mode == "private-refuse" {
    refuses { _ = try classicPrivateBytes(location) }; print("private-file-refused")
} else if mode == "anchor" {
    let expected = CommandLine.arguments[3]
    let anchored = try classicProjectRoot(location)
    check(anchored.path == expected, "wrong anchored project")
    print("anchor-checked")
} else if mode == "anchor-refuse" {
    refuses { _ = try classicProjectRoot(location) }; print("invalid-anchor-refused")
} else if mode == "node" {
    _ = try classicMaintenanceNode(location); print("official-node-checked-without-executing")
} else if mode == "node-refuse" {
    refuses { _ = try classicMaintenanceNode(location) }; print("untrusted-node-refused-without-executing")
} else if mode == "contracts" {
    let candidate = try ClassicCandidate.parse(Data(CommandLine.arguments[3].utf8))
    let preview: [String: Any] = ["state":"preview", "command":"preview", "projectRoot":location.path, "launchAuthorized":false,
        "sourceDirectory":candidate.sourceDirectory,"sourceRef":candidate.sourceRef,"expectedSourceHash":candidate.sourceHash,"expectedSelectorHash":String(repeating:"c",count:64),
        "prior":["sourceDirectory":location.path+"/.local/stable-services/old/source","dataDirectory":location.path+"/.local/daily-data/old/data"]]
    let checked = try ClassicPreview.parse(JSONSerialization.data(withJSONObject: preview), root:location, candidate:candidate)
    check(checked.selectorHash == String(repeating:"c",count:64), "wrong selector")
    var bad = preview; bad["expectedSourceHash"] = String(repeating:"d",count:64)
    refuses { _ = try ClassicPreview.parse(JSONSerialization.data(withJSONObject:bad),root:location,candidate:candidate) }
    let args = classicArguments(location,"upgrade",fields:["--source",candidate.sourceDirectory,"--source-ref",candidate.sourceRef,"--expected-selector-hash",checked.selectorHash,"--expected-source-hash",candidate.sourceHash,"--confirm-upgrade"])
    check(args[0] == "--experimental-transform-types" && args[1] == "--import" && args[2] == location.appendingPathComponent("scripts/distribution/classic-typescript-runtime.mjs").path, "wrong fixed runtime")
    check(args[3] == location.appendingPathComponent("scripts/distribution/classic-upgrade-cli.ts").path && args[4] == "upgrade" && args[5] == "--root" && args[6] == location.path && args.last == "--confirm-upgrade", "wrong fixed arguments")
    let operation = "11111111-1111-4111-8111-111111111111"
    let frame: [String: Any] = ["command":"recover","state":"rescued","launchAuthorized":false,"operationId":operation,"journalPath":location.appendingPathComponent(".local/classic-upgrades/\(operation)/intent.json").path]
    let bytes = try JSONSerialization.data(withJSONObject:frame)
    let terminal = try ClassicTerminal.parse(ClassicMaintenanceResult(code:2,normalExit:true,body:bytes,complete:true),command:"recover",root:location)
    check(terminal.state == "rescued", "rescue is not upgrade success")
    refuses { _ = try ClassicTerminal.parse(ClassicMaintenanceResult(code:0,normalExit:true,body:bytes,complete:true),command:"recover",root:location) }
    refuses { _ = try ClassicTerminal.parse(ClassicMaintenanceResult(code:2,normalExit:true,body:bytes,complete:false),command:"recover",root:location) }
    var wrong = frame; wrong["journalPath"] = "/arbitrary/intent.json"
    refuses { _ = try ClassicTerminal.parse(ClassicMaintenanceResult(code:2,normalExit:true,body:JSONSerialization.data(withJSONObject:wrong),complete:true),command:"recover",root:location) }
    print("preview-arguments-and-terminal-checked")
} else if mode == "process" || mode == "overflow" {
    let child = Process(); child.executableURL = URL(fileURLWithPath:"/bin/sh"); child.currentDirectoryURL = location
    child.environment = ["PATH":"/usr/bin:/bin"]
    child.arguments = mode == "process" ? ["-c","printf '{\"state\":'; /bin/sleep 0.1; printf '\"rescued\"}'; printf 'not-public-stderr' >&2; exit 2"] : ["-c","/usr/bin/awk 'BEGIN {for(i=0;i<70000;i++)printf \"x\"}'; exit 0"]
    let observation = ClassicMaintenanceObservation(child), finished = DispatchSemaphore(value:0)
    let resultLock = NSLock(); var result: ClassicMaintenanceResult?
    try observation.start { value in resultLock.lock(); result = value; resultLock.unlock(); finished.signal() }
    check(finished.wait(timeout:.now()+5) == .success, "synthetic child completion missing")
    resultLock.lock(); let final = result!; resultLock.unlock()
    check(!child.isRunning && final.normalExit, "actual child exit missing")
    if mode == "process" { check(final.code == 2 && final.complete && String(decoding:final.body,as:UTF8.self) == "{\"state\":\"rescued\"}", "fragmented output or stderr mixed") }
    else { check(final.code == 0 && !final.complete && final.body.count == 65536, "overflow did not drain to actual exit") }
    print(mode == "process" ? "actual-fragmented-child-exit2-checked" : "actual-overflow-child-exit0-unknown")
}
`);
    const args=['-sdk','/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk','-target',`${process.arch==='arm64'?'arm64':'x86_64'}-apple-macosx13.5`,'-swift-version','5','-module-cache-path',resolve('.local/tmp/launcher-swift-cache'),'-framework','AppKit','-o',binary,harness];
    const built=await run('/usr/bin/swiftc',args);await file(join(root,'compile.log'),built.error);expect(built.code,built.error).toBe(0);
    const typed=await run('/usr/bin/swiftc',['-sdk','/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk','-target',`${process.arch==='arm64'?'arm64':'x86_64'}-apple-macosx13.5`,'-swift-version','5','-module-cache-path',resolve('.local/tmp/launcher-swift-cache'),'-D','CLASSIC_LAUNCHER_UI_TEST','-typecheck',resolve('scripts/launcher/Launcher.swift')]);await file(join(root,'typecheck.log'),typed.error);expect(typed.code,typed.error).toBe(0);
    await file(join(root,'intent.safe.json'),JSON.stringify({mode:'synthetic-foundation-only',appStarted:false,dailyMutations:0,modelCalls:0,downloads:0}));
  },120000);
  it('reads the exact private candidate contract and rejects booleans, extra fields and traversal',async()=>{
    const path=join(root,'candidate.json');await file(path,JSON.stringify(candidate));const result=await run(binary,['candidate',path]);expect(result.code,result.error).toBe(0);expect(result.out).toContain('candidate-checked');
  });
  it('rejects public or linked metadata rather than silently falling back',async()=>{
    const filePath=join(root,'public.json');await file(filePath,JSON.stringify(candidate),0o644);expect((await run(binary,['private-refuse',filePath])).code).toBe(0);
    const linked=join(root,'linked.json');await symlink(filePath,linked);expect((await run(binary,['private-refuse',linked])).code).toBe(0);
  });
  it('anchors an external app to its exact private project and rejects malformed existing anchors',async()=>{
    const project=join(root,'项目 中文 空格'),app=join(root,'Applications','同舟.app'),resource=join(app,'Contents/Resources/project-root.json');await mkdir(project,{mode:0o700});
    await file(resource,JSON.stringify({format:'tongzhou-classic-project-root',schemaVersion:1,projectRoot:project}));const okay=await run(binary,['anchor',app,project]);expect(okay.code,okay.error).toBe(0);
    await file(resource,JSON.stringify({format:'tongzhou-classic-project-root',schemaVersion:1,projectRoot:'relative'}));expect((await run(binary,['anchor-refuse',app])).code).toBe(0);
    const legacy=join(root,'legacy','旧同舟.app');await mkdir(join(legacy,'Contents'),{recursive:true,mode:0o700});
    const fallback=await run(binary,['anchor',legacy,dirname(legacy)]);expect(fallback.code,fallback.error).toBe(0);
    await symlink(join(root,'missing-resource-directory'),join(legacy,'Contents/Resources'));
    expect((await run(binary,['anchor-refuse',legacy])).code).toBe(0);
  });
  it('requires the exact selected project and leaves cancelled or wrong selections unapproved',async()=>{
    const project=join(root,'选择 项目 中文'),linked=join(root,'project-alias');await mkdir(project,{mode:0o700});await symlink(project,linked);
    const result=await run(binary,['selection',project,linked]);expect(result.code,result.error).toBe(0);expect(result.out).toContain('selection-cancel-retry-checked-without-opening-project-files');
  });
  it('checks the existing official Node bytes without executing Node or reading Agent credentials',async()=>{
    const result=await run(binary,['node',process.cwd()]);expect(result.code,result.error).toBe(0);expect(result.out).toContain('without-executing');
  });
  it('refuses a fake executable before it can create its marker',async()=>{
    const project=join(root,'bad-node'),node=join(project,'.local/fake/bin/node'),marker=join(root,'must-not-exist');
    await file(node,`#!/bin/sh\ntouch '${marker}'\n`,0o700);await file(join(project,'.local/launcher-runtime.json'),JSON.stringify({format:'tongzhou-project-node',schemaVersion:1,relativeExecutable:'.local/fake/bin/node',version:'24.16.0',sha256:process.arch==='arm64'?'1ee75375e33b94fc34b3b19aede049e11dae90efb63b374dc96d6bdace70c4b8':'47483a524a057d93e246bb0e63867e2b4d189810aef53a6978d9e708a3d0f453'}));
    expect((await run(binary,['node-refuse',project])).code).toBe(0);await expect(lstat(marker)).rejects.toMatchObject({code:'ENOENT'});
  });
  it('binds preview hashes, fixed absolute CLI arguments and rescue exit2 without granting launch authority',async()=>{
    const result=await run(binary,['contracts',join(root,'参数 中文 空格'),JSON.stringify(candidate)]);expect(result.code,result.error).toBe(0);expect(result.out).toContain('terminal-checked');
  });
  it.each(['process','overflow'])('observes actual synthetic %s completion without terminating or retrying',async mode=>{
    const result=await run(binary,[mode,root]);expect(result.code,result.error).toBe(0);expect(result.out).toContain('actual-');
  });
  it('rejects invalid or occupied explicit build outputs before compiling or overwriting an app',async()=>{
    const script=resolve('scripts/build-launcher.zsh'),occupied=join(root,'existing.app');await mkdir(occupied,{mode:0o700});
    for(const args of [['--output','relative.app'],['--unknown','bad'],['--output',occupied]]) {
      const rejected=await run('/bin/zsh',[script,...args]);expect(rejected.code).toBe(1);
    }
    await expect(lstat(join(occupied,'Contents'))).rejects.toMatchObject({code:'ENOENT'});
    expect((await run('/bin/zsh',['-n',script])).code).toBe(0);
  });
});
