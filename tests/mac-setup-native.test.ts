import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { macBundleEntries } from '../scripts/distribution/build.js';
import { buildPlatformPackage, sourceDirectories } from '../scripts/distribution/package.js';
import { verifyPackage } from '../scripts/distribution/manifest.mjs';
import { ConnectControlError } from '../scripts/distribution/control.mjs';

const nativeSource = readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'), 'utf8');
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  // Foundation rewrites /private/var temporary aliases to /var; the native
  // installer deliberately refuses linked ancestors. Use an ordinary local
  // checkout fixture, as the real private installation directory does.
  const parent = resolve('.local'); mkdirSync(parent, { recursive: true, mode: 0o700 });
  const path = realpathSync.native(mkdtempSync(join(parent, 'tongzhou-native-setup-')));
  temporary.push(path); return path;
}
function run(executable: string, args: string[], env = process.env) {
  if (executable === '/usr/bin/swiftc') {
    const cache = resolve('.local/validation-c43-20261015/mac-read-scope/swift-cache');
    mkdirSync(cache, {recursive:true, mode:0o700}); args = ['-module-cache-path', cache, ...args];
  }
  const result = spawnSync(executable, args, { encoding: 'utf8', env, timeout: executable === '/usr/bin/swiftc' ? 60000 : 30000 });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout;
}
function declaration(token: string) {
  const start = nativeSource.indexOf(token); expect(start).toBeGreaterThanOrEqual(0);
  let at = nativeSource.indexOf('{', start), depth = 1;
  for (++at; at < nativeSource.length && depth; at++) {
    if (nativeSource[at] === '{') depth++;
    if (nativeSource[at] === '}') depth--;
  }
  return nativeSource.slice(start, at);
}

describe('Mac setup source contract (static evidence)', () => {
  it('separates selected old-workbench handoff from portable restore and keeps an interrupted job inspectable',()=>{
    const prepare=declaration('@objc func prepareAndStart()');
    expect(prepare).toContain('"adoption-plan"');expect(prepare).toContain('stableServiceAdoptionArguments(plan,project:project,targetRoot:self.root)');
    expect(prepare).toContain('adoptionExtra == nil && self.legacyData == nil && (same || self.preferCurrent)');
    expect(prepare).toContain('if self.legacyData != nil && current != nil');
    expect(prepare).toContain('plan["executionReady"] as? Bool != true');expect(prepare).toContain('接续暂未开放');
    expect(prepare).toContain('备份并接续');expect(prepare).toContain('if let adoption = adoptionExtra');
    expect(declaration('@objc func selectLegacy()')).toContain('仅恢复旧数据');
    expect(declaration('@objc func history()')).toContain('"adoption-status"');
    expect(declaration('@objc func history()')).toContain('!["none","complete"].contains(phase)');
    const recovery=declaration('func presentAdoptionRecovery(');
    expect(recovery).toContain('"--expected-intent",hash');expect(recovery).toContain('"--decision",decision');
    expect(recovery).not.toContain('"prepare"');expect(recovery).not.toContain('beginStart');
  });
  it('uses background history checks and explicit ticket/status/finish actions without claiming confirmation', () => {
    for (const name of ['选择接入票并登记', '查看接入状态', '网页确认后完成登记', 'connect-join', 'connect-status', 'connect-finish', 'confirmed']) expect(nativeSource).toContain(name);
    expect(nativeSource).toContain('stage == "awaiting_confirmation"');
    expect(nativeSource).toContain('code.range(of:"^[A-F0-9]{8}$"');
    expect(declaration('@objc func history()')).toContain('DispatchQueue.global');
    expect(declaration('func connect(_ action:')).toContain('DispatchQueue.global');
    expect(nativeSource).toContain('process.environment = cleanProcessEnvironment()');
    expect(nativeSource).toContain('pendingOperation = process');
    expect(nativeSource).toContain('timeout:TimeInterval = 900');
    expect(nativeSource).toContain('persistent:false,timeout:60');
    expect(nativeSource).toContain('self?.shortObservation === observed');
    expect(nativeSource).toContain('self.timeoutTimer?.cancel()');
    expect(declaration('@objc func prepareAndStart()')).toContain('if result.succeeded { self.legacyProjectRoot = nil; self.legacyData = nil; do { try self.beginStart(node)');
    expect(nativeSource).toContain('pipe.fileHandleForWriting.close()');
    expect(nativeSource).not.toMatch(/\.terminate\(\)|SIGKILL|\.kill\(/);
    expect(nativeSource).toContain('完整执行依赖已变化；未启动或切换，请保留现场并准备新版本');
    expect(nativeSource).toContain('self.preferCurrent = false');
    const connect = declaration('func connect(_ action:');
    expect(connect).toContain('self.finishConnect(result)');
    const completed = declaration('private func finishConnect(');
    expect(completed).toContain('if result.lateExitCode != nil { return }');
    expect(completed).toContain('if !validConnectFrame');
    expect(completed).toContain('if let notice = connectErrorNotice');
    expect(completed).not.toContain('if !success && !validConnectFrame');
  });
  it('keeps downloaded tickets ordinary, owner-bound and bounded before private staging', () => {
    expect(nativeSource).toContain('O_RDONLY | O_NOFOLLOW');
    expect(nativeSource).toContain('before.st_nlink == 1');
    expect(nativeSource).toContain('before.st_uid == getuid()');
    expect(nativeSource).toContain('before.st_mode & 0o022 == 0');
    expect(nativeSource).toContain('before.st_size <= 16*1024');
    expect(nativeSource).toContain('connect-tickets');
    expect(nativeSource).toContain('posixPermissions:0o600');
  });
});

describe.runIf(process.platform === 'darwin')('Mac native setup guardrails (temporary fixtures, no network)', () => {
  it('binds the real Swift old-workbench preview to both paths and an explicit empty or exact target activation',()=>{
    const root=fixture(),source=join(root,'adoption-preview.swift'),binary=join(root,'adoption-preview');
    const helper=[declaration('enum SetupError:'),declaration('func fail('),declaration('func stableServiceAdoptionArguments(')].join('\n');
    writeFileSync(source,`import Foundation\n${helper}\nlet project=URL(fileURLWithPath:"/本机 工作台"),target=URL(fileURLWithPath:"/安装 目录")
let id="01234567-89ab-cdef-0123-456789abcdef",hash=String(repeating:"a",count:64)
var preview:[String:Any] = ["state":"preview","projectRoot":project.path,"targetRoot":target.path,"dataDirectory":"/本机 工作台/.local/data","expectedSelectorHash":hash,"expectedTargetActivationId":NSNull()]
var result:[String:Bool]=[:]
result["explicitEmptyTarget"] = try stableServiceAdoptionArguments(preview,project:project,targetRoot:target).last == "none"
preview["expectedTargetActivationId"]=id
result["existingTargetPreserved"] = try stableServiceAdoptionArguments(preview,project:project,targetRoot:target) == ["--legacy-project",project.path,"--expected-legacy-selector",hash,"--expected-current",id]
func rejects(_ change:(inout [String:Any])->Void)->Bool {var value=preview;change(&value);do {_ = try stableServiceAdoptionArguments(value,project:project,targetRoot:target);return false}catch{return true}}
result["missingTargetIsNotEmpty"] = rejects {$0.removeValue(forKey:"expectedTargetActivationId")}
result["otherSourceRejected"] = rejects {$0["projectRoot"]="/另一个工作台"}
result["otherTargetRejected"] = rejects {$0["targetRoot"]="/另一安装"}
result["invalidSelectorRejected"] = rejects {$0["expectedSelectorHash"]="invalid"}
result["invalidTargetRejected"] = rejects {$0["expectedTargetActivationId"]="unknown"}
print(String(data:try JSONSerialization.data(withJSONObject:result),encoding:.utf8)!)`);
    run('/usr/bin/swiftc',['-swift-version','5','-o',binary,source]);
    expect(JSON.parse(run(binary,[]))).toEqual({explicitEmptyTarget:true,existingTargetPreserved:true,missingTargetIsNotEmpty:true,otherSourceRejected:true,otherTargetRejected:true,invalidSelectorRejected:true,invalidTargetRejected:true});
  },60000);
  it('records a Node runtime above 100 MiB while retaining exact file size and link guardrails in real Swift', () => {
    const root = fixture(), source = join(root, 'runtime-files.swift'), binary = join(root, 'runtime-files-check');
    const makeRuntime = (name: string) => {
      const runtime = join(root, name); mkdirSync(join(runtime, 'bin'), { recursive: true }); return runtime;
    };
    const sparseFile = (path: string, size: number) => { writeFileSync(path, ''); truncateSync(path, size); };
    const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const largerThanOrdinaryLimit = 100 * 1024 * 1024 + 1;
    const accepted = makeRuntime('accepted'), node = join(accepted, 'bin/node'), readme = join(accepted, 'README.md');
    const npm = join(accepted, 'lib/node_modules/npm/bin/npm-cli.js');
    sparseFile(node, largerThanOrdinaryLimit);
    writeFileSync(readme, 'SYNTHETIC_SMALL_RUNTIME_FILE\n');
    mkdirSync(join(accepted, 'lib/node_modules/npm/bin'), { recursive: true });
    writeFileSync(npm, 'SYNTHETIC_NPM_CLI_FIXTURE\n');
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(accepted, 'bin/npm'));
    const small = makeRuntime('small-runtime'), smallNode = join(small, 'bin/node'), smallNpm = join(small, 'lib/node_modules/npm/bin/npm-cli.js');
    writeFileSync(smallNode, 'SYNTHETIC_SMALL_NODE_FILE\n');
    mkdirSync(join(small, 'lib/node_modules/npm/bin'), { recursive: true });
    writeFileSync(smallNpm, 'SYNTHETIC_NPM_CLI_FIXTURE\n');
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(small, 'bin/npm'));
    const ordinary = makeRuntime('oversized-ordinary'); sparseFile(join(ordinary, 'README.md'), largerThanOrdinaryLimit);
    const ordinaryBoundary = makeRuntime('ordinary-limit'); sparseFile(join(ordinaryBoundary, 'README.md'), 100 * 1024 * 1024);
    const nested = makeRuntime('oversized-nested-node'); mkdirSync(join(nested, 'lib/bin'), { recursive: true });
    sparseFile(join(nested, 'lib/bin/node'), largerThanOrdinaryLimit);
    const boundary = makeRuntime('node-limit'); sparseFile(join(boundary, 'bin/node'), 256 * 1024 * 1024);
    const hardLinked = makeRuntime('hard-linked-node'); sparseFile(join(hardLinked, 'bin/node'), largerThanOrdinaryLimit);
    linkSync(join(hardLinked, 'bin/node'), join(root, 'outside-hard-link'));
    const escaped = makeRuntime('escaped-link'), outside = join(root, 'outside-runtime-file');
    writeFileSync(outside, 'SYNTHETIC_OUTSIDE_RUNTIME_FILE\n'); symlinkSync(outside, join(escaped, 'bin/node'));
    const helper = [declaration('enum SetupError:'), declaration('func fail('), declaration('func digest('), declaration('func posixMetadata('), declaration('func runtimeFiles(')].join('\n');
    writeFileSync(source, `import Foundation
import CryptoKit
import Darwin
let files = FileManager.default
${helper}
let root = URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
var result: [String:Any] = [:]
for name in ["accepted", "small-runtime", "oversized-ordinary", "ordinary-limit", "oversized-nested-node", "node-limit", "hard-linked-node", "escaped-link"] {
  do { result[name] = ["accepted":true,"entries":try runtimeFiles(root.appendingPathComponent(name,isDirectory:true))] }
  catch SetupError.message(let notice) { result[name] = ["accepted":false,"error":notice] }
  catch { result[name] = ["accepted":false,"error":"UNEXPECTED_NATIVE_RUNTIME_ERROR"] }
}
print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
`);
    run('/usr/bin/swiftc', ['-swift-version', '5', '-o', binary, source]);
    const result = JSON.parse(run(binary, [root]));
    expect(result).toEqual({
      accepted: { accepted: true, entries: [
        { path: 'README.md', sha256: sha256(readme) },
        { path: 'bin/node', sha256: sha256(node) },
        { path: 'bin/npm', link: '../lib/node_modules/npm/bin/npm-cli.js' },
        { path: 'lib/node_modules/npm/bin/npm-cli.js', sha256: sha256(npm) },
      ] },
      'small-runtime': { accepted: true, entries: [
        { path: 'bin/node', sha256: sha256(smallNode) },
        { path: 'bin/npm', link: '../lib/node_modules/npm/bin/npm-cli.js' },
        { path: 'lib/node_modules/npm/bin/npm-cli.js', sha256: sha256(smallNpm) },
      ] },
      'oversized-ordinary': { accepted: false, error: '运行环境文件类型无效' },
      'ordinary-limit': { accepted: false, error: '运行环境文件类型无效' },
      'oversized-nested-node': { accepted: false, error: '运行环境文件类型无效' },
      'node-limit': { accepted: false, error: '运行环境文件类型无效' },
      'hard-linked-node': { accepted: false, error: '运行环境文件类型无效' },
      'escaped-link': { accepted: false, error: '运行环境存在越界链接' },
    });
  }, 60000);

  it('preserves exact supervisor error receipts through real Swift frame and completion consumers without treating them as registration', () => {
    const root = fixture(), source = join(root, 'connect-error.swift'), binary = join(root, 'connect-error-check');
    const commands = ['connect-join', 'connect-status', 'connect-finish'] as const;
    const accepted = commands.flatMap(command => [
      ...(['arguments', 'local', 'busy', 'context'] as const).map(reason => ({command, frame: new ConnectControlError(command, false, reason).frame})),
      ...(['local', 'context'] as const).map(reason => ({command, frame: new ConnectControlError(command, true, reason).frame})),
    ]);
    const base = new ConnectControlError('connect-join', false, 'local').frame;
    const invalid = [
      ...['token', 'path', 'url', 'bootstrapToken', 'current', 'confirmationCode'].map(key => ({...base, [key]: 'SYNTHETIC_PRIVATE_CANARY'})),
      {...base, childStarted: 0}, {...base, childStarted: 1}, {...base, childStarted: 'false'},
      {...base, exitCode: true}, {...base, exitCode: '1'}, {...base, exitCode: 0}, {...base, exitCode: 2}, {...base, exitCode: 1.5},
      {...base, stage: 'unverified'}, {...base, stage: 'registered'}, {...base, diagnosticCode: 'TZ_CONNECT_STATUS'},
      {...base, diagnosticCode: 'TZ_CONNECT_UNKNOWN'}, {...base, message: '系统错误 SYNTHETIC_PRIVATE_CANARY'},
      {...base, message: base.message + '\nSYNTHETIC_PRIVATE_CANARY'},
      {...new ConnectControlError('connect-status', true).frame},
      {...base, state: 'connect'},
    ];
    const helper = [declaration('enum SetupError:'), declaration('func fail('), declaration('func formatConnectNotice('),
      declaration('func formatConnectControlError('), declaration('func workbenchAddress('), declaration('private struct LaunchCompletion')].join('\n');
    writeFileSync(source, `import Foundation
import CoreFoundation
import Darwin
${helper}
final class FixtureText { var stringValue = "" }
final class FixtureButton { var isEnabled = false }
private final class Fixture {
  let servicePort = 4317
  let message = FixtureText(), connectionNotice = FixtureText(), token = FixtureText()
  let openButton = FixtureButton(), stopButton = FixtureButton()
  var webURL: URL?, validConnectFrame = false, connectErrorNotice: String?, busy = true, browserOpens = 0
  init() { token.stringValue = "EXISTING_CREDENTIAL_FIXED_MARKER" }
  func state(_ notice: String, _ busy: Bool) { message.stringValue = notice; self.busy = busy }
  func openWeb() { browserOpens += 1 }
  func errorText(_ error: Error) -> String { if case SetupError.message(let notice) = error { return notice }; return "未知错误，结果待核实。" }
  ${declaration('func frame(')}
  ${declaration('private func finishConnect(')}
  func completed(_ code: Int32? = nil) { finishConnect(LaunchCompletion(succeeded:false,lateExitCode:code)) }
}
do {
  let accepted = try JSONSerialization.jsonObject(with:Data(CommandLine.arguments[1].utf8)) as! [[String:Any]]
  let invalid = try JSONSerialization.jsonObject(with:Data(CommandLine.arguments[2].utf8)) as! [[String:Any]]
  var acceptedCount = 0, errorsPreserved = true, unverifiedNeverSucceeded = true, noPrivilegeOrStart = true
  for item in accepted {
    let command = item["command"] as! String, data = item["frame"] as! [String:Any], fixture = Fixture()
    let notice = try formatConnectControlError(data,command:command)
    fixture.frame(data,command:command); fixture.completed()
    acceptedCount += 1
    errorsPreserved = errorsPreserved && fixture.connectionNotice.stringValue == notice && fixture.message.stringValue == notice && !fixture.busy
    unverifiedNeverSucceeded = unverifiedNeverSucceeded && !fixture.validConnectFrame && fixture.connectErrorNotice == notice
    noPrivilegeOrStart = noPrivilegeOrStart && fixture.webURL == nil && fixture.browserOpens == 0 && !fixture.openButton.isEnabled && !fixture.stopButton.isEnabled && fixture.token.stringValue == "EXISTING_CREDENTIAL_FIXED_MARKER"
  }
  var rejectedCount = 0, rejectedFramesNeverLeak = true
  for data in invalid {
    var rejected = false; do { _ = try formatConnectControlError(data,command:"connect-join") } catch { rejected = true }
    guard rejected else { exit(2) }; rejectedCount += 1
    if data["state"] as? String == "error" {
      let fixture = Fixture(); fixture.frame(data,command:"connect-join"); fixture.completed()
      rejectedFramesNeverLeak = rejectedFramesNeverLeak && !fixture.connectionNotice.stringValue.contains("SYNTHETIC_PRIVATE_CANARY") && !fixture.message.stringValue.contains("SYNTHETIC_PRIVATE_CANARY") && !fixture.validConnectFrame && fixture.browserOpens == 0 && fixture.webURL == nil && fixture.token.stringValue == "EXISTING_CREDENTIAL_FIXED_MARKER"
    }
  }
  let normal = Fixture(); normal.frame(["state":"connect","stage":"confirmed","message":"本人已确认身份，仍未登记","exitCode":0],command:"connect-status"); normal.completed()
  let oldConnectFrameStillCompatible = normal.validConnectFrame && normal.connectionNotice.stringValue.contains("仍未登记") && normal.connectErrorNotice == nil && normal.browserOpens == 0
  let late = Fixture(); late.connectionNotice.stringValue = "LATE_EXIT_FIXED_NOTICE"; late.connectErrorNotice = "EARLIER_ERROR_FIXED_NOTICE"; late.completed(1)
  let lateExitNoticeNotOverwritten = late.connectionNotice.stringValue == "LATE_EXIT_FIXED_NOTICE"
  print(String(data:try JSONSerialization.data(withJSONObject:["acceptedCount":acceptedCount,"rejectedCount":rejectedCount,"errorsPreserved":errorsPreserved,"unverifiedNeverSucceeded":unverifiedNeverSucceeded,"noPrivilegeOrStart":noPrivilegeOrStart,"rejectedFramesNeverLeak":rejectedFramesNeverLeak,"oldConnectFrameStillCompatible":oldConnectFrameStillCompatible,"lateExitNoticeNotOverwritten":lateExitNoticeNotOverwritten],options:[.sortedKeys]),encoding:.utf8)!)
} catch { FileHandle.standardError.write(Data("Swift connect-error fixture failed.\\n".utf8)); exit(1) }
`);
    run('/usr/bin/swiftc', ['-swift-version', '5', '-o', binary, source]);
    const result = JSON.parse(run(binary, [JSON.stringify(accepted), JSON.stringify(invalid)]));
    expect(result).toEqual({acceptedCount: 18, rejectedCount: 22, errorsPreserved: true, unverifiedNeverSucceeded: true,
      noPrivilegeOrStart: true, rejectedFramesNeverLeak: true, oldConnectFrameStillCompatible: true, lateExitNoticeNotOverwritten: true});
    const completed = declaration('private func finishConnect('), consumed = declaration('func frame(');
    expect(completed + consumed).not.toMatch(/\bconnect\(|\bbeginStart\(|\blaunch\(|\.run\(|\bregister\(/);
  }, 60000);

  it('delivers a short progress frame from real Swift before the live preparation child is released', () => {
    const root = fixture(), source = join(root, 'short-progress.swift'), binary = join(root, 'short-progress-check');
    const helper = [declaration('func cleanProcessEnvironment('), declaration('private struct LaunchCompletion'), declaration('private final class ShortOperationObservation')].join('\n');
    writeFileSync(source, `import Foundation
import Darwin
${helper}
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--progress-child" {
  // A bounded child-owned fallback prevents a failed assertion leaving a child.
  DispatchQueue.global().asyncAfter(deadline:.now()+3) { exit(3) }
  FileHandle.standardOutput.write(Data("{\\"state\\":\\"progress\\",\\"message\\":\\"SYNTHETIC_SHORT_PROGRESS\\"}\\n".utf8))
  guard readLine() == "continue" else { exit(3) }; exit(0)
}
enum FixtureError: Error { case failed }
do {
  let child = Process(), input = Pipe(), output = Pipe()
  child.executableURL = URL(fileURLWithPath:CommandLine.arguments[0]); child.arguments = ["--progress-child"]
  child.environment = cleanProcessEnvironment(); child.standardInput = input; child.standardOutput = output; child.standardError = FileHandle.nullDevice
  try child.run(); try output.fileHandleForWriting.close()
  let observer = ShortOperationObservation(child,timeout:2)
  var frames = 0, liveProgress = false, mainThreadProgress = false, timedOut = false, completion: LaunchCompletion?
  observer.observe(output,isCurrent:{ $0 === observer },onTimeout:{ timedOut = true },onFrame:{ frame in
    frames += 1
    liveProgress = child.isRunning && frame["state"] as? String == "progress" && frame["message"] as? String == "SYNTHETIC_SHORT_PROGRESS"
    mainThreadProgress = Thread.isMainThread
    try? input.fileHandleForWriting.write(contentsOf:Data("continue\\n".utf8)); try? input.fileHandleForWriting.close()
  },onExit:{ completion = $0 })
  let until = Date().addingTimeInterval(4)
  while completion == nil && Date() < until { _ = RunLoop.current.run(mode:.default,before:Date().addingTimeInterval(0.01)) }
  guard completion != nil, !child.isRunning else { throw FixtureError.failed }
  print(String(data:try JSONSerialization.data(withJSONObject:["oneShortFrame":frames == 1,"progressBeforeExit":liveProgress,"onMainThread":mainThreadProgress,"noTimeout":!timedOut,"successAfterExplicitRelease":completion?.succeeded == true && completion?.lateExitCode == nil],options:[.sortedKeys]),encoding:.utf8)!)
} catch { FileHandle.standardError.write(Data("Swift progress fixture failed.\\n".utf8)); exit(1) }
`);
    run('/usr/bin/swiftc', ['-swift-version', '5', '-o', binary, source]);
    expect(JSON.parse(run(binary, []))).toEqual({oneShortFrame: true, progressBeforeExit: true, onMainThread: true, noTimeout: true, successAfterExplicitRelease: true});
  }, 60000);

  it('observes real Swift child deadlines without using late success, frames or a superseded operation', () => {
    const root = fixture(), source = join(root, 'short-operation.swift'), binary = join(root, 'short-operation-check');
    const helper = [declaration('func cleanProcessEnvironment('), declaration('private struct LaunchCompletion'), declaration('private final class ShortOperationObservation')].join('\n');
    writeFileSync(source, `import Foundation
import Darwin
${helper}
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--fixture-child" {
  guard let code = Int32(CommandLine.arguments[2]), code == 0 || code == 7 else { exit(2) }
  // The child is released explicitly, rather than relying on machine speed.
  DispatchQueue.global().asyncAfter(deadline:.now()+5) { exit(3) }
  guard readLine() == "go" else { exit(3) }
  let frame: [String:Any] = ["state":"ready", "message":"SYNTHETIC_LATE_FRAME_CANARY", "bootstrapToken":"SYNTHETIC_LATE_FRAME_CANARY", "confirmationCode":"A1B2C3D4"]
  FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:frame)+Data([10])); exit(code)
}
enum FixtureError: Error { case failed }
private final class Fixture {
  var current: Process?, observation: ShortOperationObservation?
  var timeouts = 0, exits = 0, frames = 0, starts = 0, children = 0, busy = false
  var result: LaunchCompletion?, notice = "", displayedCode = "", displayedCredential = ""
  func start(_ code: Int32, timeout: TimeInterval) throws -> (Process, Pipe) {
    let child = Process(), input = Pipe(), output = Pipe()
    child.executableURL = URL(fileURLWithPath:CommandLine.arguments[0]); child.arguments = ["--fixture-child", String(code)]
    child.environment = cleanProcessEnvironment(); child.standardInput = input; child.standardOutput = output; child.standardError = FileHandle.nullDevice
    try child.run(); try output.fileHandleForWriting.close(); children += 1; busy = true
    let owned = ShortOperationObservation(child,timeout:timeout); current = child; observation = owned; result = nil
    owned.observe(output,isCurrent:{ [weak self] observed in self?.current === child && self?.observation === observed },onTimeout:{
      self.timeouts += 1; self.notice = "WAITING_UNVERIFIED"
    },onFrame:{ frame in
      self.frames += 1; self.displayedCode = frame["confirmationCode"] as? String ?? ""; self.displayedCredential = frame["bootstrapToken"] as? String ?? ""
    },onExit:{ completed in
      self.exits += 1; self.result = completed; self.busy = false; self.current = nil; self.observation = nil
      self.notice = completed.lateExitNotice ?? "ON_TIME"
      if completed.succeeded { self.starts += 1 }
    })
    return (child,input)
  }
}
func wait(_ predicate: ()->Bool) throws {
  let until = Date().addingTimeInterval(4)
  while !predicate() && Date() < until { _ = RunLoop.current.run(mode:.default,before:Date().addingTimeInterval(0.01)) }
  guard predicate() else { throw FixtureError.failed }
}
func release(_ input: Pipe) throws { try input.fileHandleForWriting.write(contentsOf:Data("go\\n".utf8)); try input.fileHandleForWriting.close() }
do {
  let fixture = Fixture(); var result: [String:Any] = [:]
  let (zero,zeroInput) = try fixture.start(0,timeout:0.03)
  try wait { fixture.timeouts == 1 }
  result["deadlineKeepsLiveChild"] = zero.isRunning && fixture.busy && fixture.current === zero && fixture.result == nil
  try release(zeroInput); try wait { fixture.exits == 1 }
  result["lateZeroIsUnverified"] = fixture.result?.succeeded == false && fixture.result?.lateExitCode == 0 && fixture.notice.contains("退出码 0") && fixture.notice.contains("结果仍待核实") && !fixture.busy && fixture.current == nil
  let (error,errorInput) = try fixture.start(7,timeout:0.03)
  try wait { fixture.timeouts == 2 }; result["lateErrorWasRetained"] = error.isRunning
  try release(errorInput); try wait { fixture.exits == 2 }
  result["lateErrorIsUnverified"] = fixture.result?.succeeded == false && fixture.result?.lateExitCode == 7 && fixture.notice.contains("退出码 7") && fixture.notice.contains("没有自动重试或启动") && !fixture.busy
  result["lateFramesAndCredentialsDiscarded"] = fixture.frames == 0 && fixture.displayedCode == "" && fixture.displayedCredential == ""
  result["lateExitDoesNotStartOrRetry"] = fixture.starts == 0 && fixture.children == 2
  let (_,normalInput) = try fixture.start(0,timeout:2)
  try release(normalInput); try wait { fixture.exits == 3 }
  result["onTimeSuccessStillStarts"] = fixture.result?.succeeded == true && fixture.result?.lateExitCode == nil && fixture.frames == 1 && fixture.starts == 1 && fixture.timeouts == 2
  let (old,oldInput) = try fixture.start(0,timeout:0.03)
  let (replacement,replacementInput) = try fixture.start(0,timeout:2)
  fixture.notice = "NEW_OPERATION_FIXED_MARKER"; fixture.displayedCode = "NEW_CODE_FIXED_MARKER"; fixture.displayedCredential = "NEW_CREDENTIAL_FIXED_MARKER"
  try release(oldInput); try wait { !old.isRunning }
  let drain = Date().addingTimeInterval(0.12)
  while Date() < drain { _ = RunLoop.current.run(mode:.default,before:Date().addingTimeInterval(0.01)) }
  result["supersededCallbacksIgnored"] = fixture.current === replacement && replacement.isRunning && fixture.busy && fixture.exits == 3 && fixture.timeouts == 2 && fixture.frames == 1 && fixture.notice == "NEW_OPERATION_FIXED_MARKER" && fixture.displayedCode == "NEW_CODE_FIXED_MARKER" && fixture.displayedCredential == "NEW_CREDENTIAL_FIXED_MARKER"
  try release(replacementInput); try wait { fixture.exits == 4 }
  result["replacementCompletesNormally"] = fixture.result?.succeeded == true && fixture.frames == 2 && fixture.starts == 2 && fixture.children == 5 && !fixture.busy
  print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
} catch { FileHandle.standardError.write(Data("Swift short-operation fixture failed.\\n".utf8)); exit(1) }
`);
    run('/usr/bin/swiftc', ['-swift-version', '5', '-o', binary, source]);
    const result = JSON.parse(run(binary, []));
    expect(result).toEqual({ deadlineKeepsLiveChild: true, lateZeroIsUnverified: true, lateErrorWasRetained: true,
      lateErrorIsUnverified: true, lateFramesAndCredentialsDiscarded: true, lateExitDoesNotStartOrRetry: true,
      onTimeSuccessStillStarts: true, supersededCallbacksIgnored: true, replacementCompletesNormally: true });
  }, 60000);

  it('delivers a short ready frame through real Swift persistent launch while its child is alive and closes owned stdin for normal stop', () => {
    const root = fixture(), source = join(root, 'persistent-frame.swift'), binary = join(root, 'persistent-frame-check');
    const helper = [declaration('enum SetupError:'), declaration('func fail('), declaration('func cleanProcessEnvironment('),
      declaration('func formatConnectNotice('), declaration('func formatConnectControlError('), declaration('func workbenchAddress('), declaration('private struct LaunchCompletion'),
      declaration('private final class ShortOperationObservation'), declaration('final class PackageReadGate')].join('\n');
    writeFileSync(source, `import AppKit
import CoreFoundation
import Darwin
${helper}
if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "--fixture-child" {
  let mode = CommandLine.arguments[2], receipt = URL(fileURLWithPath:CommandLine.arguments[3])
  guard mode == "ready" || mode == "direct-stop" || mode == "oversized" else { exit(2) }
  let receiptLock = NSLock(); var receivedStop = false
  // The child owns this bounded fallback; the test never signals or kills it.
  DispatchQueue.global().asyncAfter(deadline:.now()+2) {
    receiptLock.lock(); let stopped = receivedStop; receiptLock.unlock()
    try? Data((stopped ? "SELF_EXIT_WITHOUT_EOF_AFTER_STOP" : "SELF_EXIT_WITHOUT_STOP").utf8).write(to:receipt); exit(0)
  }
  let ready: [String:Any] = ["state":"ready","url":"http://127.0.0.1:4317/","bootstrapToken":"SYNTHETIC_READY_CREDENTIAL"]
  let line = try JSONSerialization.data(withJSONObject:ready)+Data([10])
  if mode == "oversized" {
    var oversized = ready; oversized["padding"] = String(repeating:"x",count:65536)
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:oversized)+Data([10])+line)
  } else {
    // Invalid JSON and non-object JSON must not interfere with the next short frame.
    FileHandle.standardOutput.write(Data("SYNTHETIC_INVALID_JSON\\n[]\\n".utf8)+line)
  }
  guard readLine() == "stop" else { exit(3) }
  receiptLock.lock(); receivedStop = true; receiptLock.unlock()
  // Match the control process: stop completes only once its owned stdin ends.
  guard readLine() == nil else { exit(3) }
  try Data("STOP_AND_EOF_RECEIVED".utf8).write(to:receipt); exit(0)
}
final class FixtureText { var stringValue = "" }
final class FixtureButton { var isEnabled = false }
private final class Fixture: NSObject {
  let servicePort = 4317
  let packageRoot: URL
  let message = FixtureText(), connectionNotice = FixtureText(), token = FixtureText()
  let openButton = FixtureButton(), stopButton = FixtureButton()
  let packageReads = PackageReadGate()
  var supervisor: Process?, supervisorInput: Pipe?, pendingOperation: Process?, shortObservation: ShortOperationObservation?
  var webURL: URL?, validConnectFrame = false, connectErrorNotice: String?, quitting = false, busy = true
  var completion: LaunchCompletion?, browserOpens = 0, readyWhileChildRunning = false, readyOnMainThread = false
  var readyEnablesButtons = false, readyClearsBusy = false, readyCredentialShown = false, stopRequestedWhileRunning = false
  init(_ root: URL) { packageRoot = root; super.init() }
  func state(_ notice: String, _ busy: Bool) { message.stringValue = notice; self.busy = busy }
  func errorText(_ error: Error) -> String { if case SetupError.message(let notice) = error { return notice }; return "未知错误，结果待核实。" }
  func openWeb() {
    browserOpens += 1; readyWhileChildRunning = supervisor?.isRunning == true; readyOnMainThread = Thread.isMainThread
    readyEnablesButtons = openButton.isEnabled && stopButton.isEnabled; readyClearsBusy = !busy
    readyCredentialShown = token.stringValue.contains("SYNTHETIC_READY_CREDENTIAL")
    if readyWhileChildRunning { stopRequestedWhileRunning = true; stop() }
  }
  ${declaration('func frame(')}
  ${declaration('private func launch(')}
  ${declaration('@objc func stop()')}
  ${declaration('func stopOwnedService()')}
  func start(_ mode: String, receipt: URL) throws {
    try launch(URL(fileURLWithPath:CommandLine.arguments[0]),["--fixture-child",mode,receipt.path],persistent:true) { self.completion = $0 }
  }
}
enum FixtureError: Error { case incomplete }
func wait(_ predicate: ()->Bool) throws {
  let until = Date().addingTimeInterval(5)
  while !predicate() && Date() < until { _ = RunLoop.current.run(mode:.default,before:Date().addingTimeInterval(0.01)) }
  guard predicate() else { throw FixtureError.incomplete }
}
do {
  let root = URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true), fixture = Fixture(root), receipt = root.appendingPathComponent("ready-stop.txt")
  try fixture.start("ready",receipt:receipt)
  guard let child = fixture.supervisor else { throw FixtureError.incomplete }
  try wait { fixture.completion != nil }
  let readyReceiptText = try String(contentsOf:receipt,encoding:.utf8)
  var result: [String:Any] = ["shortReadyDeliveredWhileAlive":fixture.readyWhileChildRunning,"readyOnMainThread":fixture.readyOnMainThread,
    "readyEnablesButtons":fixture.readyEnablesButtons,"readyClearsBusy":fixture.readyClearsBusy,"readyCredentialShown":fixture.readyCredentialShown,
    "onlyValidReadyOpens":fixture.browserOpens == 1,"stopRequestedWhileRunning":fixture.stopRequestedWhileRunning,
    "shortReadyChildReceipt":readyReceiptText,"stoppedThroughOriginalInput":readyReceiptText == "STOP_AND_EOF_RECEIVED",
    "normalExitAndCompletion":!child.isRunning && child.terminationStatus == 0 && fixture.completion?.succeeded == true && fixture.completion?.lateExitCode == nil,
    "completionReleasesControls":fixture.supervisor == nil && fixture.supervisorInput == nil && !fixture.stopButton.isEnabled && !fixture.openButton.isEnabled && fixture.token.stringValue.isEmpty]
  let direct = Fixture(root), directReceipt = root.appendingPathComponent("direct-stop.txt")
  try direct.start("direct-stop",receipt:directReceipt)
  guard let directChild = direct.supervisor else { throw FixtureError.incomplete }
  result["directStopRequestedWhileAlive"] = directChild.isRunning && direct.supervisorInput != nil
  direct.stop(); try wait { direct.completion != nil }
  let directReceiptText = try String(contentsOf:directReceipt,encoding:.utf8)
  result["directStopChildReceipt"] = directReceiptText
  result["directStopClosesOwnedStdin"] = directReceiptText == "STOP_AND_EOF_RECEIVED"
  result["directStopExitsNormally"] = !directChild.isRunning && directChild.terminationStatus == 0 && direct.completion?.succeeded == true
  let oversized = Fixture(root), oversizedReceipt = root.appendingPathComponent("oversized-stop.txt")
  try oversized.start("oversized",receipt:oversizedReceipt)
  guard let oversizedChild = oversized.supervisor else { throw FixtureError.incomplete }
  try wait { oversized.completion != nil }
  let oversizedReceiptText = try String(contentsOf:oversizedReceipt,encoding:.utf8)
  result["oversizedFrameRejected"] = oversized.browserOpens == 0 && oversized.webURL == nil && !oversized.stopRequestedWhileRunning && oversized.completion?.succeeded == false
  result["oversizedChildExitsItself"] = !oversizedChild.isRunning && oversizedChild.terminationStatus == 0 && oversizedReceiptText == "SELF_EXIT_WITHOUT_STOP"
  print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
} catch { FileHandle.standardError.write(Data("Swift persistent-frame fixture failed.\\n".utf8)); exit(1) }
`);
    run('/usr/bin/swiftc', ['-swift-version', '5', '-o', binary, source]);
    const result = JSON.parse(run(binary, [root]));
    expect(result).toEqual({ shortReadyDeliveredWhileAlive: true, readyOnMainThread: true, readyEnablesButtons: true,
      readyClearsBusy: true, readyCredentialShown: true, onlyValidReadyOpens: true, stopRequestedWhileRunning: true,
      shortReadyChildReceipt: 'STOP_AND_EOF_RECEIVED', stoppedThroughOriginalInput: true, normalExitAndCompletion: true, completionReleasesControls: true,
      directStopRequestedWhileAlive: true, directStopChildReceipt: 'STOP_AND_EOF_RECEIVED', directStopClosesOwnedStdin: true, directStopExitsNormally: true,
      oversizedFrameRejected: true, oversizedChildExitsItself: true });
  }, 60000);

  it('rejects a bare signed executable bundle and keeps the complete envelope valid after standard ZIP extraction', async () => {
    const root = fixture(), binaries = join(root, 'binaries'), architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const target = process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
    const app = join(binaries, `TongzhouSetup-${architecture}.app`), binary = join(app, 'Contents/MacOS/TongzhouSetup');
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
    const swift = join(root, 'fixture.swift'); writeFileSync(swift, 'print("SYNTHETIC_NATIVE_BUNDLE_FIXTURE")\n');
    run('/usr/bin/swiftc', ['-o', binary, swift]); chmodSync(binary, 0o755);
    run('/usr/bin/codesign', ['--force', '--sign', '-', binary]);
    writeFileSync(join(app, 'Contents/Info.plist'), readFileSync(resolve('scripts/distribution/mac/Info.plist')));
    await expect(macBundleEntries(binaries, target)).rejects.toThrow();
    run('/usr/bin/codesign', ['--force', '--sign', '-', app]);
    const entries = await macBundleEntries(binaries, target);
    expect(entries.map(entry => entry.path)).toContain('同舟准备与启动.app/Contents/_CodeSignature/CodeResources');
    const source = join(root, 'source');
    for (const directory of sourceDirectories) mkdirSync(join(source, directory), { recursive: true });
    for (const path of ['package.json', 'package-lock.json', 'tsconfig.json', 'apps/web/index.html', 'apps/web/vite.config.ts']) writeFileSync(join(source, path), '{}\n');
    const bundle = await buildPlatformPackage(source, join(root, 'output'), { target, version:'0.3.0-preview.44', entrypoint: '同舟准备与启动.app/Contents/MacOS/TongzhouSetup', entryFiles: entries });
    const extracted = join(root, '中文 空格标准解压'); mkdirSync(extracted);
    run('/usr/bin/ditto', ['-x', '-k', bundle.zipPath, extracted]);
    const copied = join(extracted, `Tongzhou-${bundle.manifest.releaseId}`);
    await verifyPackage(copied);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(copied, '同舟准备与启动.app')]);
    writeFileSync(join(copied, '同舟准备与启动.app/Contents/Info.plist'), '<plist>changed</plist>');
    expect(spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(copied, '同舟准备与启动.app')]).status).not.toBe(0);
    await expect(verifyPackage(copied)).rejects.toThrow();
  }, 60000);

  it('launches a real Node child through the Swift helper without inherited preload, preserving proxy/system preferences', () => {
    const root = fixture(), marker = join(root, 'unexpected-preload.txt'), preload = join(root, 'untrusted.cjs');
    writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'UNTRUSTED_PRELOAD_RAN');`);
    const source = join(root, 'environment.swift'), binary = join(root, 'environment-check');
    const helper = [declaration('enum SetupError:'), declaration('func fail('), declaration('func cleanProcessEnvironment('), declaration('func protectedUpgradeReason('), declaration('func formatConnectNotice('),
      declaration('private final class CommandCapture'), declaration('private final class PendingCommands'), declaration('func command('), declaration('func posixMetadata('), declaration('func safeDirectory('), declaration('func privateDirectory(')].join('\n');
    const probe = `console.log(JSON.stringify({blocked:Object.keys(process.env).filter(k=>/^(NODE_|LD_|DYLD_|SSL_CERT_|NPM_CONFIG_|RELAY_|TZ_)/i.test(k)),proxy:process.env.HTTPS_PROXY,home:!!process.env.HOME,path:!!process.env.PATH}))`;
    writeFileSync(source, `import Foundation
import Darwin
let files = FileManager.default
${helper}
final class TicketFixture {
  let root: URL
  init(_ root: URL) { self.root = root }
  ${declaration('func stageTicket(')}
}
let output = try command(CommandLine.arguments[1], ["-e", CommandLine.arguments[2]])
var result = try JSONSerialization.jsonObject(with:Data(output.utf8)) as! [String:Any]
result["fixedUpgradeReasonsAccepted"] = ["旧准备回执缺少完整执行保护；请保留旧版本并准备新版安装包", "旧启用记录缺少完整执行保护；请保留旧版本并准备新版安装包", "完整执行依赖已变化；未启动或切换，请保留现场并准备新版本"].allSatisfy(protectedUpgradeReason)
result["otherUpgradeReasonsRejected"] = !protectedUpgradeReason("目录所有者或权限不安全") && !protectedUpgradeReason("完整执行依赖已变化") && !protectedUpgradeReason("未知系统")
var frame: [String:Any] = ["state":"connect", "stage":"confirmed", "message":"CONFIRMED", "exitCode":0]
result["confirmedFrameAccepted"] = try formatConnectNotice(frame,command:"connect-status").contains("CONFIRMED")
frame["stage"] = "awaiting_confirmation"; frame["message"] = "AWAITING"
result["statusWithoutCodeAccepted"] = try formatConnectNotice(frame,command:"connect-status").contains("AWAITING")
var rejected = false
 do { _ = try formatConnectNotice(frame,command:"connect-join") } catch { rejected = true }
result["joinWithoutCodeRejected"] = rejected
frame["confirmationCode"] = "A1B2C3D4"
result["joinCodeShown"] = try formatConnectNotice(frame,command:"connect-join").contains("A1B2C3D4")
let root = URL(fileURLWithPath:CommandLine.arguments[3],isDirectory:true)
try privateDirectory(root)
let fixture = TicketFixture(root), selected = root.appendingPathComponent("download-ticket.json")
try Data("SYNTHETIC_TICKET_FIXTURE".utf8).write(to:selected)
try files.setAttributes([.posixPermissions:0o644],ofItemAtPath:selected.path)
let staged = try fixture.stageTicket(selected)
result["readOnlyTicketAccepted"] = try Data(contentsOf:staged) == Data(contentsOf:selected)
let mode = try files.attributesOfItem(atPath:staged.path)[.posixPermissions] as! NSNumber
result["stagedTicketPrivate"] = mode.intValue & 0o077 == 0
try files.setAttributes([.posixPermissions:0o666],ofItemAtPath:selected.path)
rejected = false; do { _ = try fixture.stageTicket(selected) } catch { rejected = true }; result["writableTicketRejected"] = rejected
try files.setAttributes([.posixPermissions:0o644],ofItemAtPath:selected.path)
let link = root.appendingPathComponent("linked-ticket.json")
try files.createSymbolicLink(at:link,withDestinationURL:selected)
rejected = false; do { _ = try fixture.stageTicket(link) } catch { rejected = true }; result["linkedTicketRejected"] = rejected
let hard = root.appendingPathComponent("hard-ticket.json")
try files.linkItem(at:selected,to:hard)
rejected = false; do { _ = try fixture.stageTicket(hard) } catch { rejected = true }; result["hardTicketRejected"] = rejected
print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
`);
    run('/usr/bin/swiftc', ['-swift-version', '5', '-o', binary, source]);
    const env = { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, NODE_PATH: root, NODE_V8_COVERAGE: join(root, 'unwanted-coverage'), NODE_USE_ENV_PROXY: '1',
      npm_config_node_options: '--require untrusted.cjs', RELAY_TEST_MODE: '1', TZ_UNTRUSTED: '1', SSL_CERT_FILE: join(root, 'untrusted.pem'), OPENSSL_CONF: join(root, 'untrusted.cnf'), HTTPS_PROXY: 'https://proxy.example.invalid:9443' };
    const result = JSON.parse(run(binary, [process.execPath, probe, join(root, 'ticket-fixtures')], env));
    expect(result).toMatchObject({ blocked: [], proxy: 'https://proxy.example.invalid:9443', home: true, path: true, fixedUpgradeReasonsAccepted: true, otherUpgradeReasonsRejected: true, confirmedFrameAccepted: true, statusWithoutCodeAccepted: true, joinWithoutCodeRejected: true, joinCodeShown: true, readOnlyTicketAccepted: true, stagedTicketPrivate: true, writableTicketRejected: true, linkedTicketRejected: true, hardTicketRejected: true });
    expect(existsSync(marker)).toBe(false); expect(existsSync(join(root, 'unwanted-coverage'))).toBe(false);
    expect(env.NODE_OPTIONS).toContain(preload);
  }, 60000);
});
