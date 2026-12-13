import {spawnSync} from 'node:child_process';
import {validateLocalDirectoryPath} from '../apps/worker/src/local-workspace-paths.js';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from '../apps/worker/src/windows-powershell.js';

export const macWorkspaceDialog='POSIX path of (choose folder with prompt "同舟：选择本机目录，仅存于这台电脑")';
export const windowsWorkspaceDialog=String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog=New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description='同舟：选择本机目录，仅存于这台电脑'
$dialog.ShowNewFolderButton=$false
try { if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){[Console]::Write($dialog.SelectedPath)}else{exit 2} } finally {$dialog.Dispose()}
`;
/** Only call after the person explicitly chooses the local `workspace choose` command. */
export function chooseLocalWorkspaceDirectory(){
 let result;
 if(process.platform==='darwin')result=spawnSync('/usr/bin/osascript',['-e',macWorkspaceDialog],{encoding:'utf8',timeout:120000,maxBuffer:4096});
 else if(process.platform==='win32'){const {binary,env}=windowsPowerShell51Context();result=spawnSync(binary,['-NoLogo','-NoProfile','-STA','-Command',windowsWorkspaceDialog],{env,encoding:'utf8',timeout:120000,maxBuffer:4096,windowsHide:true});}
 else throw Error('工作副本目录选择器尚未支持本系统；请使用 register 手动输入绝对目录');
 if(result.error||result.status!==0)throw Error('工作副本目录选择已取消或未完成');return validateLocalDirectoryPath(result.stdout.replace(/^\uFEFF/,'').trim().replace(/[\\/]$/,''));
}
