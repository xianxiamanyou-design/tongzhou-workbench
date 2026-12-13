import { expect, it } from 'vitest';
import { assertCurrentConnectTicket, connectionAgentPrompt, connectionSkillMarkdown, deviceConnectTicketSchema, nativeDeviceConnectFrameSchema } from '../packages/contracts/src/connection-onboarding.js';
import {runtimePins} from '../scripts/distribution/runtime-pins.mjs';
const time = Date.parse('2026-09-30T10:00:00Z');
const ticket = {version:1,agent:'codex',name:'我的 Windows Codex',serviceOrigin:'http://127.0.0.1:4317',pairingId:'00000000-0000-4000-8000-000000000000',pairingToken:'a'.repeat(64),expiresAt:new Date(time+300000).toISOString()};
it('accepts a current bounded ticket and rejects expired or extended lifetimes',()=>{
  expect(assertCurrentConnectTicket(ticket,()=>time)).toEqual(ticket);
  expect(()=>assertCurrentConnectTicket(ticket,()=>time+300000)).toThrow('过期');
  expect(()=>assertCurrentConnectTicket({...ticket,expiresAt:new Date(time+360001).toISOString()},()=>time)).toThrow('有效期');
});
it('rejects executable destinations, non-origin addresses, LAN HTTP and extra authority',()=>{
  for(const serviceOrigin of ['https://user:password@example.com','http://192.168.1.3:4317','https://example.com/path','https://example.com/?token=x','https://example.com/#run','javascript:alert(1)'])
    expect(()=>deviceConnectTicketSchema.parse({...ticket,serviceOrigin})).toThrow();
  expect(()=>deviceConnectTicketSchema.parse({...ticket,authorize:true})).toThrow();
  expect(()=>deviceConnectTicketSchema.parse({...ticket,name:'hello\nexecute'})).toThrow();
});
it('prompt validates its destination and never embeds the one-time credential',()=>{
  const prompt=connectionAgentPrompt({platform:'win32',agent:'codex',serviceOrigin:ticket.serviceOrigin});
  expect(prompt).not.toContain(ticket.pairingToken);
  expect(()=>connectionAgentPrompt({platform:'win32',agent:'codex',serviceOrigin:'https://x.invalid/;execute'})).toThrow();
});
it('prepared-window prompt and Skill preserve the fixed entry and manual fallback without npm commands or asking for source paths',()=>{
  const context={platform:'win32' as const,agent:'codex' as const,serviceOrigin:ticket.serviceOrigin,preparedDeviceConnectAvailable:true};
  for(const value of [connectionAgentPrompt(context),connectionSkillMarkdown(context)]){
    expect(value).toContain('选择接入票并登记');expect(value).toContain('网页确认后完成登记');expect(value).toContain('查看接入状态');
    expect(value).toContain('8位');expect(value).not.toMatch(/npm(?:\.cmd)?(?:\s+--silent)?\s+run/);expect(value).not.toContain('我会提供同舟源码目录');
    expect(value).not.toContain(ticket.pairingToken);expect(value).toContain('不调用模型');
  }
});
it('Agent instructions locate the current prepared installation before requesting a short-lived ticket and never assume a C drive',()=>{
  const windows=connectionAgentPrompt({platform:'win32',agent:'codex',serviceOrigin:'https://workbench.example.com'});
  expect(windows).toContain('GetFolderPath("LocalApplicationData")');
  expect(windows).toContain('current.json');expect(windows).toContain('release-manifest.json');expect(windows).toContain('prepared.json');
  expect(windows).toContain(`node-v${runtimePins['win32-x64'].version}-win-x64/node.exe`);expect(windows).not.toContain('C:\\Users');
  expect(windows).toContain(`https://nodejs.org/dist/v${runtimePins['win32-x64'].version}/`);
  expect(windows).toContain('先做安装定位与状态检查，最后才让我生成5分钟票');
  expect(windows).toContain('只执行一次');expect(windows).toContain('not_joined、exitCode=0');
  expect(windows).toContain('清单自报哈希不等于发行者身份');
  expect(windows).toContain('不递归搜索磁盘');expect(windows).toContain('不要直接执行 device-connect-native.ts');
  const mac=connectionAgentPrompt({platform:'darwin',agent:'zcode',serviceOrigin:'https://workbench.example.com',preparedDeviceConnectAvailable:true});
  expect(mac).toContain('~/Library/Application Support/Tongzhou/workbench');
  for(const target of ['darwin-arm64','darwin-x64'] as const) expect(mac).toContain(`node-v${runtimePins[target].version}-${target}/bin/node`);
  expect(mac).not.toContain('GetFolderPath');
});
it('contextual Skill preserves the selected device and server origin while keeping confirmation and diagnostics bounded',()=>{
  const context={platform:'darwin' as const,agent:'qoder-cn' as const,serviceOrigin:'https://shared.example.com',preparedDeviceConnectAvailable:true};
  const skill=connectionSkillMarkdown(context);
  expect(skill).toContain('qoder-cn 登记到同舟平台 https://shared.example.com');
  expect(skill).toContain('不要替换成浏览器当前 origin');expect(skill).toContain('不跳过 TLS 校验');
  expect(skill).toContain('confirmed 只证明网页已确认身份，不证明连接已登记');
  expect(skill).toContain('失败先运行同一入口 connect-status 一次只读核对，不重复 join');
  expect(skill).toContain('TZ_CONNECT_LEGACY_IDENTITY');expect(skill).toContain('TZ_CONNECT_STORAGE');
  expect(skill).toContain('进程退出码');expect(skill).toContain('网页已确认配对');
  expect(skill).toContain('canAutoFinish=true');expect(skill).toContain('--expected-context');
  expect(skill).toContain('无需我回来说');expect(skill).toContain('每5秒');expect(skill).toContain('最多5分钟');
  expect(skill).toContain('我亲自在网页核对电脑与码');
  expect(skill).toContain('缺少绑定');expect(skill).toContain('TZ_CONNECT_REGISTRATION_PENDING');
  expect(skill).toContain('state=error');expect(skill).toContain('stage/diagnosticCode/childStarted/exitCode');
  expect(skill).toContain('不证明设备无旧身份，也不允许再次 join');
  expect(skill).toContain('缺少这些字段时均按结果待核实保留现场');
  expect(skill).not.toContain(ticket.pairingToken);expect(skill).not.toMatch(/npm(?:\.cmd)?(?:\s+--silent)?\s+run/);
  expect(()=>connectionSkillMarkdown({...context,serviceOrigin:'https://shared.example.com/?token=credential'})).toThrow();
});
it('native UI frames reject secrets, arbitrary fields, overlong diagnostics and misleading confirmation codes',()=>{
  const frame={state:'connect',stage:'awaiting_confirmation',confirmationCode:'A1B2C3D4',message:'请本人核对设备码',exitCode:0};
  expect(nativeDeviceConnectFrameSchema.parse(frame)).toEqual(frame);
  for(const patch of [{token:ticket.pairingToken},{confirmationCode:'bad'},{stage:'registered'},{message:'bad\nmessage'},{diagnosticCode:'execute-command'},{exitCode:-1}])
    expect(()=>nativeDeviceConnectFrameSchema.parse({...frame,...patch})).toThrow();
});
