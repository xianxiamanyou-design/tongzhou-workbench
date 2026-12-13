import {afterEach,describe,expect,it} from 'vitest';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {runtimePins} from '../scripts/distribution/runtime-pins.mjs';

const native=readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'),'utf8');
const area=resolve('.local/validation-c43-20261015/mac-read-scope'),cache=join(area,'swift-cache'),temporary:string[]=[];
afterEach(()=>{for(const root of temporary.splice(0))rmSync(root,{recursive:true,force:true});});
function declaration(token:string){const start=native.indexOf(token);expect(start).toBeGreaterThanOrEqual(0);let at=native.indexOf('{',start),depth=1;for(++at;at<native.length&&depth;at++){if(native[at]==='{')depth++;if(native[at]==='}')depth--;}return native.slice(start,at);}
function fixture(){mkdirSync(area,{recursive:true,mode:0o700});mkdirSync(cache,{recursive:true,mode:0o700});const root=realpathSync(mkdtempSync(join(area,'helper-')));temporary.push(root);return root;}
function compile(root:string,body:string){const source=join(root,'check.swift'),binary=join(root,'check');writeFileSync(source,body);const result=spawnSync('/usr/bin/swiftc',['-swift-version','5','-module-cache-path',cache,'-o',binary,source],{encoding:'utf8',timeout:60000});expect(result.status,result.stderr).toBe(0);return binary;}
function run(binary:string,args:string[]=[]){const result=spawnSync(binary,args,{encoding:'utf8',timeout:10000});expect(result.status,result.stderr).toBe(0);return JSON.parse(result.stdout);}

it('the first package selection happens on the main thread, remains narrow and session-only, and every later action still validates package bytes',()=>{
  const choose=declaration('func choosePackageIfNeeded()');
  expect(choose).toContain('precondition(Thread.isMainThread)');expect(choose).toContain('packageAccess.contains(packageRoot)');expect(choose).toContain('panel.directoryURL = packageRoot');
  expect(choose).toContain('panel.canChooseDirectories = true; panel.canChooseFiles = false');expect(choose).toContain('panel.resolvesAliases = false');expect(choose).toContain('panel.runModal() == .OK');
  expect(choose).not.toContain('fileExists');expect(choose).not.toMatch(/homeDirectoryForCurrentUser|\.documentDirectory|UserDefaults|bookmarkData/);
  for(const token of ['@objc func prepareAndStart()', '@objc func workspaceChoose()', 'func connect(_ action:', '@objc func history()']){
    const body=declaration(token);expect(body).toContain('choosePackageIfNeeded()');expect(body).toContain('beginPackageRead(');expect(body).toContain('self.readPackage(check)');
  }
  const read=declaration('func readPackage(');expect(read.indexOf('packageManifest(')).toBeLessThan(read.indexOf('claimPreparation('));expect(read).toContain('packageReads.needed(token)');
  const terminate=declaration('func applicationShouldTerminate(');
  expect(terminate.indexOf('pendingOperation?.isRunning')).toBeLessThan(terminate.indexOf('packageReads.cancel()'));
  expect(terminate.indexOf('packageReads.cancel()')).toBeLessThan(terminate.indexOf('if busy'));
  expect(terminate).toContain('stopOwnedService(); return .terminateLater');expect(terminate).toContain('return .terminateNow');
  expect(declaration('func applicationWillTerminate(')).toContain('packageAccess.reset()');
});

describe.runIf(process.platform==='darwin')('real Swift package-access and cancellation helpers (no system panels or downloads)',()=>{
  it('uses the actual selection method for cancellation, relocated bundles and repeated actions; balances only acquired resource scopes',()=>{
    const root=fixture(),first=join(root,'原始包 中文 空格'),relocated=join(root,'重新解压的包'),linked=join(root,'链接');
    mkdirSync(first,{mode:0o700});mkdirSync(relocated,{mode:0o700});symlinkSync(first,linked);
    const helper=[declaration('enum SetupError:'),declaration('func fail('),declaration('func posixMetadata('),declaration('func safeDirectory('),declaration('final class PackageAccessSession')].join('\n');
    const binary=compile(root,`import Foundation\nimport Darwin\n${helper}
enum Response {case OK,cancel}
final class NSOpenPanel {
  static var choices:[(Response,URL?)]=[];static var calls=0
  var canChooseDirectories=false,canChooseFiles=true,allowsMultipleSelection=true,canCreateDirectories=true,resolvesAliases=true
  var directoryURL:URL?,url:URL?;var prompt="",message=""
  func runModal()->Response {Self.calls += 1;let choice=Self.choices.removeFirst();url=choice.1;return choice.0}
}
final class Fixture {
  var packageRoot:URL;let packageAccess=PackageAccessSession();var alerts=0
  init(_ root:URL){packageRoot=root}
  func alert(_ text:String){alerts += 1};func errorText(_ error:Error)->String{"固定错误"}
  ${declaration('func choosePackageIfNeeded()')}
}
let a=CommandLine.arguments,first=URL(fileURLWithPath:a[1]),moved=URL(fileURLWithPath:a[2]),linked=URL(fileURLWithPath:a[3])
let fixture=Fixture(first);NSOpenPanel.choices=[(.cancel,nil),(.OK,linked),(.OK,first),(.OK,moved)]
let cancelled = !fixture.choosePackageIfNeeded() && fixture.packageRoot==first && !fixture.packageAccess.contains(first)
let rejectedLink = !fixture.choosePackageIfNeeded() && fixture.alerts==1 && fixture.packageRoot==first
let selected = fixture.choosePackageIfNeeded() && fixture.packageAccess.contains(first)
let reused = fixture.choosePackageIfNeeded() && NSOpenPanel.calls==3
fixture.packageRoot=moved
let relocated = fixture.choosePackageIfNeeded() && fixture.packageAccess.contains(moved) && NSOpenPanel.calls==4
var starts=0,stops=0
let scope=PackageAccessSession(start:{_ in starts += 1;return true},stop:{_ in stops += 1})
try scope.accept(first);try scope.accept(first)
let repeated = starts==1 && stops==0
do {try scope.accept(linked)}catch{}
let failedSelectionPreservesOld = scope.contains(first) && starts==2 && stops==1
try scope.accept(moved);scope.reset();scope.reset()
let balanced = starts==3 && stops==3 && !scope.contains(moved)
let implicit=PackageAccessSession(start:{_ in false},stop:{_ in fatalError("unowned scope stopped")});try implicit.accept(first);let implicitAllowed=implicit.contains(first);implicit.reset()
print(String(data:try JSONSerialization.data(withJSONObject:["cancelled":cancelled,"rejectedLink":rejectedLink,"selected":selected,"reused":reused,"relocated":relocated,"repeatedScope":repeated,"failedSelectionPreservesOld":failedSelectionPreservesOld,"balanced":balanced,"implicitAllowed":implicitAllowed]),encoding:.utf8)!)
`);
    expect(run(binary,[first,relocated,linked])).toEqual({cancelled:true,rejectedLink:true,selected:true,reused:true,relocated:true,repeatedScope:true,failedSelectionPreservesOld:true,balanced:true,implicitAllowed:true});
  },70000);

  it('cancels actual manifest validation before preparation, rejects an invalid package and keeps a late blocked read from starting work',()=>{
    const root=fixture(),bundle=join(root,'完整包 中文 空格');mkdirSync(bundle,{mode:0o700});
    const target=process.arch==='arm64'?'darwin-arm64':'darwin-x64',pin=runtimePins[target];
    const files=[{path:'source/package.json',content:'{"name":"synthetic-package"}'},{path:'source/scripts/distribution/control.mjs',content:'// SYNTHETIC ONLY\n'}];
    for(const file of files){const path=join(bundle,file.path);mkdirSync(resolve(path,'..'),{recursive:true,mode:0o700});writeFileSync(path,file.content,{mode:0o644});}
    writeFileSync(join(bundle,'release-manifest.json'),JSON.stringify({format:'tongzhou-platform-release',schemaVersion:1,target,releaseId:'synthetic',version:'0.3.0-preview.44',sourceHash:'a'.repeat(64),node:pin,files:files.map(file=>({path:file.path,size:Buffer.byteLength(file.content),sha256:createHash('sha256').update(file.content).digest('hex'),mode:0o644})),entrypoint:files[1]!.path}),{mode:0o644});
    const helper=[declaration('enum SetupError:'),declaration('func fail('),declaration('func digest('),declaration('func posixMetadata('),declaration('func safeDirectory('),declaration('final class PackageAccessSession'),declaration('final class PackageReadGate'),declaration('func ordinaryBytes(')].join('\n');
    const manifest=native.slice(native.indexOf('func packageManifest('),native.indexOf('\nfinal class Download'));
    const binary=compile(root,`import Foundation\nimport CryptoKit\nimport Darwin\nlet files=FileManager.default\nlet target="${target}",nodeVersion="${pin.version}",archiveName="${pin.archive}",archiveHash="${pin.sha256}"\n${helper}\n${manifest}
final class FixtureButton {var title="";var isEnabled=false}
final class ReadFixture {
  var packageRoot:URL;let packageAccess=PackageAccessSession(),packageReads=PackageReadGate();let stopButton=FixtureButton();var supervisor:Process?
  init(_ root:URL){packageRoot=root}
  ${declaration('func readPackage(')}
}
let root=URL(fileURLWithPath:CommandLine.arguments[1]);let gate=PackageReadGate();var result:[String:Bool]=[:]
let first=try gate.begin();result["cancellableBeforeRead"]=gate.canCancel;_ = gate.cancel()
do {_ = try packageManifest(root.appendingPathComponent("DOES-NOT-EXIST"),needed:{gate.needed(first)});result["cancelBeforeAnyRead"]=false}catch {result["cancelBeforeAnyRead"]=true}
result["noLatePreparation"] = !gate.claimPreparation(first)
do {_ = try gate.begin();result["cannotRestartUnknownRead"]=false}catch {result["cannotRestartUnknownRead"]=true}
gate.finish(first)
let next=try gate.begin();var checks=0
do {_ = try packageManifest(root,needed:{checks += 1;return checks<2});result["cancelDuringManifest"]=false}catch {result["cancelDuringManifest"]=true}
let valid=try packageManifest(root,needed:{gate.needed(next)})
result["validPackageAfterExplicitRetry"] = valid["releaseId"] as? String == "synthetic" && gate.claimPreparation(next)
result["cannotCancelPreparation"] = !gate.cancel()
let old=try gate.begin();_ = gate.cancel();gate.finish(old);let fresh=try gate.begin();gate.finish(old)
result["oldCompletionCannotClearNewRead"] = gate.needed(fresh) && !gate.claimPreparation(old);gate.finish(fresh)
let validManifest=try Data(contentsOf:root.appendingPathComponent("release-manifest.json"))
try Data("{}".utf8).write(to:root.appendingPathComponent("release-manifest.json"))
do {_ = try packageManifest(root);result["invalidPackageRejected"]=false}catch {result["invalidPackageRejected"]=true}
let reader=ReadFixture(root);try reader.packageAccess.accept(root);let invalid=try reader.packageReads.begin()
do {_ = try reader.readPackage(invalid)}catch{}
let deadline=Date().addingTimeInterval(2)
while reader.packageAccess.contains(root) && Date()<deadline {_ = RunLoop.current.run(mode:.default,before:Date().addingTimeInterval(0.01))}
result["invalidPackageRequiresNewSelection"] = !reader.packageAccess.contains(root)
try validManifest.write(to:root.appendingPathComponent("release-manifest.json"));try reader.packageAccess.accept(root)
let cancelRead=try reader.packageReads.begin();_ = reader.packageReads.cancel()
do {_ = try reader.readPackage(cancelRead)}catch{}
result["cancelKeepsNarrowSessionSelection"] = reader.packageAccess.contains(root) && !reader.packageReads.canCancel
let paused=try gate.begin(),go=DispatchSemaphore(value:0),done=DispatchSemaphore(value:0);let lock=NSLock();var started=false
DispatchQueue.global().async {go.wait();let mayStart=gate.claimPreparation(paused);lock.lock();started=mayStart;lock.unlock();done.signal()}
_ = gate.cancel();go.signal();guard done.wait(timeout:.now()+2) == .success else {fatalError("read fixture timeout")};lock.lock();result["unblockedCancelledReadCannotStart"] = !started;lock.unlock();gate.finish(paused)
print(String(data:try JSONSerialization.data(withJSONObject:result),encoding:.utf8)!)
`);
    expect(run(binary,[bundle])).toEqual({cancellableBeforeRead:true,cancelBeforeAnyRead:true,noLatePreparation:true,cannotRestartUnknownRead:true,cancelDuringManifest:true,validPackageAfterExplicitRetry:true,cannotCancelPreparation:true,oldCompletionCannotClearNewRead:true,invalidPackageRejected:true,invalidPackageRequiresNewSelection:true,cancelKeepsNarrowSessionSelection:true,unblockedCancelledReadCannotStart:true});
  },70000);
});
