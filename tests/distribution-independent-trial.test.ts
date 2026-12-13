import {afterEach,describe,expect,it} from 'vitest';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const mac=readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'),'utf8');
const windows=readFileSync(resolve('scripts/distribution/windows/Bootstrap.cs'),'utf8');
const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture(){const parent=resolve('.local');mkdirSync(parent,{recursive:true,mode:0o700});const root=realpathSync(mkdtempSync(join(parent,'independent-trial-test-')));roots.push(root);return root;}
function declaration(token:string){const start=mac.indexOf(token);expect(start).toBeGreaterThanOrEqual(0);let at=mac.indexOf('{',start),depth=1;for(++at;at<mac.length&&depth;at++){if(mac[at]==='{')depth++;if(mac[at]==='}')depth--;}return mac.slice(start,at);}

it('both native launchers expose separate trial mode and prevent daily migration or runtime state from following it',()=>{
  expect(mac).toContain('独立试用新版…');expect(windows).toContain('独立试用新版…');
  expect(mac).toContain('var servicePort: Int { trialRoot == nil ? 4317 : 4382 }');
  expect(windows).toContain('int ServicePort { get { return trialRoot == null ? 4317 : 4382; } }');
  expect(mac).toContain('if self.trialRoot == nil, let legacy = self.legacyData');
  expect(mac).toContain('guard !busy, supervisor == nil, trialRoot == nil else { return }');
  expect(windows).toContain('trialRoot == null && !String.IsNullOrEmpty(legacySelection)');
  expect(windows).toContain('legacySelection = trialRoot == null ? legacyPath.Text : null');
  expect(windows).toContain('runtime = null; browserUrl = null; legacySelection = null; legacyPath.Clear(); credential.Clear(); versions.Items.Clear(); pinnedCurrent = false');
  expect(windows).toContain('parsed.Port != ServicePort');expect(windows).toContain('args.Add("--port"); args.Add(ServicePort.ToString');
  for(const source of [mac,windows]){expect(source).toContain('independent-trial.json');expect(source).toContain('tongzhou-independent-trial');expect(source).toContain('日常');expect(source).not.toMatch(/DeleteDirectory\([^;]*dailyRoot|removeItem\(at:dailyRoot/);}
});

describe.runIf(process.platform==='darwin')('real Swift independent installation boundary (no GUI/download)',()=>{
  it('keeps a Chinese custom directory private, reopens it, and refuses overlapping, linked or non-trial folders',()=>{
    const root=fixture(),parent=join(root,"D盘 中文 空格 '"),daily=join(root,'日常安装'),bundle=join(root,'准备包');
    for(const path of [parent,daily,bundle]){mkdirSync(path,{mode:0o700});writeFileSync(join(path,'preserve.txt'),'PRESERVE', {mode:0o600});}
    const old=join(root,'旧的非试用'),oldChild=join(old,'同舟独立试用');mkdirSync(oldChild,{recursive:true,mode:0o700});writeFileSync(join(oldChild,'keep.txt'),'DO NOT DELETE',{mode:0o600});
    const linked=join(root,'链接');symlinkSync(parent,linked);
    const hostile=join(root,'可被别人修改');mkdirSync(hostile,{mode:0o700});chmodSync(hostile,0o777);
    const swift=join(root,'trial-check.swift'),binary=join(root,'trial-check');
    const helper=[declaration('enum SetupError:'),declaration('func fail('),declaration('func posixMetadata('),declaration('func safeDirectory('),declaration('func privateDirectory('),declaration('func independentInstallationRoot(')].join('\n');
    writeFileSync(swift,`import Foundation\nimport Darwin\nlet files=FileManager.default\n${helper}\nlet a=CommandLine.arguments\nlet daily=URL(fileURLWithPath:a[2]),bundle=URL(fileURLWithPath:a[3])\nlet accepted=try independentInstallationRoot(in:URL(fileURLWithPath:a[1]),daily:daily,package:bundle)\nlet marker=accepted.appendingPathComponent("independent-trial.json")\nlet original=try Data(contentsOf:marker)\ntry Data("SYNTHETIC TRIAL ACCOUNT ONLY".utf8).write(to:accepted.appendingPathComponent("preserve.txt"))\nlet reopened=try independentInstallationRoot(in:URL(fileURLWithPath:a[1]),daily:daily,package:bundle)\nguard reopened==accepted,try Data(contentsOf:marker)==original else {fatalError("reopen changed marker")}\nvar rejected=0\nfor path in [a[2],a[3],a[4],a[5],a[6]] {do {_ = try independentInstallationRoot(in:URL(fileURLWithPath:path),daily:daily,package:bundle)} catch {rejected += 1}}\ntry Data("{\\\"format\\\":\\\"wrong\\\",\\\"schemaVersion\\\":1,\\\"port\\\":4382}".utf8).write(to:marker)\ndo {_ = try independentInstallationRoot(in:URL(fileURLWithPath:a[1]),daily:daily,package:bundle)} catch {rejected += 1}\nguard rejected==6 else {fatalError("boundary checks")}\nprint("independent Swift trial checks passed")\n`);
    const compiled=spawnSync('/usr/bin/swiftc',['-swift-version','5','-o',binary,swift],{encoding:'utf8',timeout:60000});expect(compiled.status,compiled.stderr).toBe(0);
    const checked=spawnSync(binary,[parent,daily,bundle,old,linked,hostile],{encoding:'utf8',timeout:10000});expect(checked.status,checked.stderr).toBe(0);expect(checked.stdout).toContain('independent Swift trial checks passed');
    expect(readFileSync(join(daily,'preserve.txt'),'utf8')).toBe('PRESERVE');expect(readFileSync(join(bundle,'preserve.txt'),'utf8')).toBe('PRESERVE');expect(readFileSync(join(oldChild,'keep.txt'),'utf8')).toBe('DO NOT DELETE');
    expect(existsSync(join(daily,'同舟独立试用'))).toBe(false);expect(existsSync(join(bundle,'同舟独立试用'))).toBe(false);
  },70000);
});

describe.runIf(process.platform==='win32')('Windows native trial boundary (requires real NTFS/.NET, no network)',()=>{
  it('compiles the actual launcher and checks custom folders, repeated open and overlap without touching the installed daily root',()=>{
    const root=fixture(),compiler=join(process.env.SystemRoot??'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
    const harness=join(root,'trial-check.cs'),binary=join(root,'trial-check.exe');
    writeFileSync(harness,String.raw`using System;using System.IO;using System.Text;using TongzhouDistribution;
internal static class NativeTrialChecks {static int Main(string[] args){try {
string root=args[0],parent=Path.Combine(root,"D盘 中文 空格"),daily=Path.Combine(root,"daily"),package=Path.Combine(root,"package");
foreach(string path in new string[]{root,parent,daily,package})Bootstrap.EnsurePrivateDirectory(path);
File.WriteAllText(Path.Combine(daily,"preserve.txt"),"DAILY PRESERVED");
string trial=Bootstrap.IndependentInstallationRoot(parent,daily,package),marker=Path.Combine(trial,"independent-trial.json"),before=File.ReadAllText(marker);
File.WriteAllText(Path.Combine(trial,"synthetic-account.txt"),"TEST ONLY");
if(Bootstrap.IndependentInstallationRoot(parent,daily,package)!=trial||File.ReadAllText(marker)!=before)throw new Exception();
int rejected=0;foreach(string path in new string[]{daily,package}){try{Bootstrap.IndependentInstallationRoot(path,daily,package);}catch(SafeFailure){rejected++;}}
string legacy=Path.Combine(root,"legacy");Bootstrap.EnsurePrivateDirectory(legacy);string child=Path.Combine(legacy,"同舟独立试用");Bootstrap.EnsurePrivateDirectory(child);File.WriteAllText(Path.Combine(child,"keep.txt"),"KEEP");try{Bootstrap.IndependentInstallationRoot(legacy,daily,package);}catch(SafeFailure){rejected++;}
File.WriteAllText(marker,"{\"format\":\"wrong\",\"schemaVersion\":1,\"port\":4382}",new UTF8Encoding(false));try{Bootstrap.IndependentInstallationRoot(parent,daily,package);}catch(SafeFailure){rejected++;}
if(rejected!=4||File.ReadAllText(Path.Combine(daily,"preserve.txt"))!="DAILY PRESERVED"||Directory.Exists(Path.Combine(daily,"同舟独立试用"))||File.ReadAllText(Path.Combine(child,"keep.txt"))!="KEEP")throw new Exception();
Console.WriteLine("independent Windows trial checks passed");return 0;}catch{Console.Error.WriteLine("Windows trial checks failed");return 1;}}}`);
    const compiled=spawnSync(compiler,['/nologo','/target:exe','/platform:anycpu','/main:NativeTrialChecks','/out:'+binary,'/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll','/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll',resolve('scripts/distribution/windows/Bootstrap.cs'),harness],{encoding:'utf8',timeout:30000});
    expect(compiled.status,compiled.stdout+compiled.stderr).toBe(0);const checked=spawnSync(binary,[join(root,'私有测试根')],{encoding:'utf8',timeout:15000});expect(checked.status,checked.stdout+checked.stderr).toBe(0);expect(checked.stdout).toContain('independent Windows trial checks passed');
  });
});
