import {it,expect} from 'vitest';
import {readFileSync,mkdtempSync,writeFileSync,rmSync,chmodSync,existsSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {chooseWorkspace} from '../scripts/distribution/control.mjs';

it('the prepared workspace dispatcher refuses a non-TTY before examining a directory or starting any child',async()=>{
 expect(process.stdin.isTTY&&process.stdout.isTTY).toBeFalsy();await expect(chooseWorkspace('/synthetic-unread-original','/synthetic-unexecuted-node')).rejects.toThrow('本人在交互终端');
 const control=readFileSync(resolve('scripts/distribution/control.mjs'),'utf8'),block=control.slice(control.indexOf('async function chooseWorkspace'),control.indexOf('return {activeTuple,status,prepare,start,connect,chooseWorkspace}'));
 expect(block).toContain('await checkRuntime(runtime)');expect(block).toContain('await lock(root)');expect(block).toContain('await activeTuple(root,runtime)');expect(block).toContain("entry,'workspace','choose'");expect(block).toContain("RELAY_DEVICE_DATA_DIR:join(root,'executor')");expect(block).toContain("stdio:'inherit'");expect(block).toContain('shell:false');expect(block).not.toContain("'execute'");
});
it('native workspace dispatchers and packaged device scripts retain fixed command boundaries (static evidence)',()=>{
 const mac=readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'),'utf8'),windows=readFileSync(resolve('scripts/distribution/windows/Bootstrap.cs'),'utf8'),cmd=readFileSync(resolve('设备端-Windows.cmd'),'utf8');
 // Button construction is presentation code: extracting a shared button helper
 // must not fail this command-boundary check. Native window acceptance covers
 // the visible menu; the executable Swift case below checks its terminal arguments.
 expect(mac).toContain('workspaceTerminalShellCommand(node,self.control,self.root)');
 const start=windows.indexOf('void WorkspaceChoose()'),end=windows.indexOf('void RefreshConnectButtons()',start),block=windows.slice(start,end);expect(block).toContain('new ProcessStartInfo(Path.Combine(runtime, "node.exe"))');expect(block).toContain('info.UseShellExecute = false; info.CreateNoWindow = false');expect(block).toContain('"workspace-choose", "--root", installRoot');expect(block).toContain('Bootstrap.QuoteArgument(argument)');expect(block).toContain('Bootstrap.CleanProcessEnvironment(info)');expect(block).not.toContain('RedirectStandardInput = true');expect(cmd).toContain('call npm.cmd run device -- workspace choose');expect(cmd).toContain('if errorlevel 12 goto workspace_choose');
 for(const file of ['scripts/distribution/package.ts','scripts/pilot-bundle.ts']){const source=readFileSync(resolve(file),'utf8');for(const path of ['scripts/local-workspace.ts','scripts/local-workspace-dialog.ts'])expect(source).toContain(`'${path}'`);}
});
it.runIf(process.platform==='darwin')('the actual Swift terminal argument generator preserves Unicode/quotes/shell characters and drops Node preloads without opening Terminal',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'tongzhou-terminal-中文 空格-')));try{
  const source=readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'),'utf8'),helper=source.slice(source.indexOf('func workspaceShellQuote'),source.indexOf('func protectedUpgradeReason'));
  const swift=join(root,'terminal-generator.swift'),binary=join(root,'terminal-generator'),node=join(root,"固定 Node ' $(touch HACKED)"),control=join(root,"入口 ' $(touch HACKED).mjs"),selected=join(root,"目录 空格 ' $(touch HACKED)");
  writeFileSync(swift,`import Foundation\n${helper}\nlet a=CommandLine.arguments\nlet value=workspaceTerminalShellCommand(URL(fileURLWithPath:a[1]),URL(fileURLWithPath:a[2]),URL(fileURLWithPath:a[3]),["HOME":a[4],"NODE_OPTIONS":"--require unexpected.cjs","DYLD_INSERT_LIBRARIES":"unexpected.dylib"])\nprint(String(data:try JSONSerialization.data(withJSONObject:["command":value,"appleScript":workspaceAppleScriptQuote(value)]),encoding:.utf8)!)\n`);
  const compiled=spawnSync('/usr/bin/swiftc',['-swift-version','5','-o',binary,swift],{encoding:'utf8',timeout:60000});expect(compiled.status,compiled.stderr).toBe(0);
  writeFileSync(node,'#!/bin/sh\n/usr/bin/printf \'%s\\n\' "$@"\n/usr/bin/printf \'NODE_OPTIONS=%s\\n\' "${NODE_OPTIONS-unset}"\n');chmodSync(node,0o700);
  const generated=spawnSync(binary,[node,control,selected,root],{encoding:'utf8',timeout:10000});expect(generated.status,generated.stderr).toBe(0);const values=JSON.parse(generated.stdout);expect(values.command).not.toContain('--require unexpected');expect(values.appleScript).toContain('\\"');
  const result=spawnSync('/bin/sh',['-c',values.command],{cwd:root,encoding:'utf8',timeout:10000,env:{...process.env,NODE_OPTIONS:'--require unexpected.cjs'}});expect(result.status,result.stderr).toBe(0);expect(result.stdout.trim().split('\n')).toEqual([control,'workspace-choose','--root',selected,'--runtime',node,'NODE_OPTIONS=unset']);expect(existsSync(join(root,'HACKED'))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},70000);
