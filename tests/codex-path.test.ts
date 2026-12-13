import { expect, test } from "vitest";
import { codexPath,windowsCodexCandidates } from "../apps/worker/src/codex-path.js";

test("Codex updated app bundle and legacy installations resolve without task PATH", () => {
  expect(codexPath("", p => p.includes("CodexCLI.app"),'darwin')).toContain("CodexCLI.app/Contents/MacOS/codex");
  expect(codexPath("", p => p === "/Applications/ChatGPT.app/Contents/Resources/codex",'darwin')).toBe("/Applications/ChatGPT.app/Contents/Resources/codex");
  expect(codexPath("/explicit/missing", () => true,'darwin')).toBe("/explicit/missing");
  expect(codexPath("", () => false,'darwin')).toMatch(/^\/Applications\//);
});
test('Windows uses only official user-global npm native executables, not PATH or command wrappers',()=>{
 const home='C:\\Users\\测试 User',roaming='E:\\系统资料\\Roaming 中文',known=windowsCodexCandidates(home,'x64',roaming);
 expect(known.every(candidate=>candidate.binary.startsWith(roaming+'\\npm\\'))).toBe(true);
 expect(known[0].binary).toContain('codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe');
 expect(windowsCodexCandidates(home,'arm64',roaming)[0].binary).toContain('aarch64-pc-windows-msvc');
 expect(codexPath('',p=>p===known[3].binary,'win32',home,'x64',roaming)).toBe(known[3].binary);
 expect(codexPath(known[0].binary,p=>p===known[0].binary,'win32',home,'x64',roaming)).toBe(known[0].binary);
 for(const override of ['codex.exe','C:\\task\\codex.exe','C:\\Users\\测试 User\\AppData\\Roaming\\npm\\codex.cmd'])expect(()=>codexPath(override,()=>true,'win32',home,'x64',roaming)).toThrow('固定原生CLI');
 expect(()=>codexPath('',()=>false,'win32',home,'x64',roaming)).toThrow('不会自动安装');
 expect(()=>windowsCodexCandidates(home,'ia32',roaming)).toThrow();
});
