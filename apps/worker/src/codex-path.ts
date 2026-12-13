import { accessSync, constants } from "node:fs";
import {homedir} from 'node:os';
import {win32} from 'node:path';
import {windowsUserDataFolders,validateWindowsUserDataFolders} from './windows-powershell.js';

const candidates = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
];

/** Official user-global npm layouts only; never execute a .cmd or task PATH.
 * The historical home argument stays compatible but cannot choose a location. */
export function windowsCodexCandidates(_home=homedir(),arch:string=process.arch,roamingData?:string){
 if(!['x64','arm64'].includes(arch))throw Error('Windows Codex仅支持x64或arm64原生CLI');
 const returned=roamingData??windowsUserDataFolders().roaming;
 const roaming=validateWindowsUserDataFolders({local:returned,roaming:returned}).roaming;
 const triple=arch==='x64'?'x86_64-pc-windows-msvc':'aarch64-pc-windows-msvc';
 const main=win32.join(roaming,'npm','node_modules','@openai','codex');
 const platform=`codex-win32-${arch}`;
 const roots=[win32.join(main,'node_modules','@openai',platform),win32.join(roaming,'npm','node_modules','@openai',platform),main];
 return roots.flatMap(root=>['bin','codex'].map(folder=>({binary:win32.join(root,'vendor',triple,folder,'codex.exe'),packageRoot:root,mainPackageRoot:main,arch:arch as 'x64'|'arm64'})));
}

/** Only fixed application locations; never search a task-controlled PATH. */
export function codexPath(
  override = process.env.RELAY_CODEX_BIN,
  executable = (path: string) => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  },
  platform:NodeJS.Platform=process.platform,
  home=homedir(),
  arch:string=process.arch,
  roamingData?:string,
) {
  if(platform==='win32'){
    const known=windowsCodexCandidates(home,arch,roamingData);
    if(override){
      const chosen=known.find(c=>c.binary.toLowerCase()===win32.normalize(override).toLowerCase());
      if(!chosen||!executable(chosen.binary))throw Error('Windows Codex必须使用已安装官方npm包的固定原生CLI；不接受任意路径或.cmd');
      return chosen.binary;
    }
    const chosen=known.find(c=>executable(c.binary));
    if(!chosen)throw Error('Windows Codex未找到官方用户级npm原生CLI；已有桌面登录不代表CLI已安装，本平台不会自动安装');
    return chosen.binary;
  }
  // An explicit installation must fail visibly rather than silently switch.
  if (override) return override;
  return candidates.find(executable) ?? candidates[0];
}
