import {afterEach,describe,expect,it} from 'vitest';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parse} from 'yaml';
import {configurationAdapters,editAgentConfiguration,resolveAgentConfiguration,configureAgent} from '../apps/server/src/agent-config-adapters.mjs';
import {agentEnrollmentPrompt,agentRepairPrompt} from '../apps/server/src/agent-guide.js';
import {syntheticDeepSeekRuntime,syntheticDeepSeekProfile} from './fixtures/deepseek-runtime.js';
const adapter=configurationAdapters.find(a=>a.id==='deepseek-harness')!;
const id='tongzhou_0123456789abcdef';
const entry={id,name:'@deepseek-ai/dsh-mcp-client',disabled:false,config:{transport:'stdio',serverName:id,command:'/本机 目录/node',args:['/同舟 客户端.mjs','--mcp','/私有 身份.json']}};
const roots:string[]=[];
function remove(path:string){for(const name of fs.readdirSync(path)){const child=join(path,name),st=fs.lstatSync(child);if(st.isDirectory()&&!st.isSymbolicLink()){fs.chmodSync(child,0o700);remove(child);}}fs.rmSync(path,{recursive:true,force:true});}
afterEach(()=>{for(const root of roots.splice(0))remove(root);});
function fixture(text?:string){
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'同舟 DSH 配置-')));roots.push(root);
  const profilePath=join(root,'本人 中文 工作配置'),journalRoot=join(root,'同舟 私有'),configPath=join(profilePath,'cordis.patch.yml');
  syntheticDeepSeekProfile(profilePath);fs.mkdirSync(journalRoot,{mode:0o700});
  if(text!==undefined)fs.writeFileSync(configPath,text,{mode:0o600});
  const runtimeManifestPath=syntheticDeepSeekRuntime(join(root,'已安装 程序'));
  const options={target:adapter.id,origin:'http://127.0.0.1:4319',clientId:randomUUID(),identityPath:join(root,'身份.json'),clientPath:join(root,'客户端.mjs'),profilePath,runtimeManifestPath,journalRoot,home:root,env:{}};
  return {root,profilePath,journalRoot,configPath,options,run:(overrides:any={})=>configureAgent({...options,...overrides})};
}
describe('DSH explicit profile and ordered plugin configuration',()=>{
  it.each(['','[]\n','# 本人配置\n','---\n[]\n'])('adds a plugin to an empty patch: %j',text=>{
    const result=editAgentConfiguration(text,adapter,id,entry);expect(parse(result.text)).toEqual([{insert:[entry]}]);
    expect(result.previous).toBeNull();
    expect(parse(editAgentConfiguration(result.text,adapter,id,undefined).text)??[]).toEqual([]);
  });
  it.each(['\n','\r\n'])('preserves other plugins, comments, dynamic expression and order byte-for-byte (%j)',newline=>{
    const before='# 插件头\n- id: model\n  name: untouched-model\n  config:\n    key: !!js process.env.SYNTHETIC_NOT_READ\n# 末尾注释\n'.replaceAll('\n',newline);
    const result=editAgentConfiguration(before,adapter,id,entry);
    expect(result.text.startsWith(before)).toBe(true);
    expect(editAgentConfiguration(result.text,adapter,id,undefined).text).toBe(before);
    expect(editAgentConfiguration(result.text,adapter,id,{...entry,disabled:true}).text.startsWith(before)).toBe(true);
  });
  it('replaces only the owned row between two user entries',()=>{
    const head='- id: a\n  config: {model: keep}\n',tail='# 本人说明\n- id: b\n  config: {enabled: true}\n';
    const input=editAgentConfiguration(head,adapter,id,entry).text+tail;
    const result=editAgentConfiguration(input,adapter,id,{...entry,disabled:true});
    expect(result.previous).toEqual(entry);expect(result.text.startsWith(head)).toBe(true);expect(result.text.endsWith(tail)).toBe(true);
    expect(editAgentConfiguration(result.text,adapter,id,undefined).text).toBe(head+tail);
  });
  it('keeps repeated user overrides and unrelated inserted groups in order',()=>{
    const text='- id: user\n  disabled: true\n- insert:\n    - id: user-group\n      group: true\n      config: [{id: nested, name: unchanged}]\n- id: user\n  disabled: false\n';
    const result=editAgentConfiguration(text,adapter,id,entry);
    expect(result.text.startsWith(text)).toBe(true);expect(parse(result.text).at(-1)).toEqual({insert:[entry]});
    expect(editAgentConfiguration(result.text,adapter,id,undefined).text).toBe(text);
  });
  it.each(['- name: missing-id\n','plugins: {}\n','- id: a\n  id: b\n','- insert: invalid\n','- id: a\n  config: &x {other: 1}\n- id: b\n  config: *x\n','[{id: a}]\n'])('ambiguous patch stops before editing: %j',text=>{
    expect(()=>editAgentConfiguration(text,adapter,id,entry)).toThrow();
  });
  it('never treats executable YAML as a literal owned command',()=>{
    const text=`- insert:\n    - id: ${id}\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        command: !!js 'same-looking-command'\n`;
    expect(()=>editAgentConfiguration(text,adapter,id,entry)).toThrow('动态表达式');
  });
  it('refuses shared insertion rows, duplicate owned ids, legacy overrides and later overrides',()=>{
    const good=editAgentConfiguration('',adapter,id,entry).text;
    for(const text of [good+good,good+`- id: ${id}\n  disabled: true\n`,`- id: ${id}\n  name: example\n`,`- insert:\n    - id: ${id}\n    - id: user-owned\n`]){
      expect(()=>editAgentConfiguration(text,adapter,id,entry)).toThrow('冲突');
    }
  });
  it('requires an explicit local profile, refusing relative paths and symlinks',()=>{
    const f=fixture();
    expect(()=>resolveAgentConfiguration(adapter.id,{home:f.root,env:{}})).toThrow('不会猜选');
    expect(()=>resolveAgentConfiguration(adapter.id,{profilePath:'../other'})).toThrow('绝对路径');
    const linked=join(f.root,'shortcut');fs.symlinkSync(f.profilePath,linked);
    expect(()=>resolveAgentConfiguration(adapter.id,{profilePath:linked})).toThrow('符号链接');
    expect(resolveAgentConfiguration(adapter.id,{profilePath:f.profilePath}).configPath).toBe(f.configPath);
  });
  it.runIf(process.platform==='darwin')('repeats/reopens without duplicate plugins, stores no other settings, and rolls back',async()=>{
    const original='- id: user-model\n  config: {model: SYNTHETIC-KEEP}\n',f=fixture(original);
    const first=await f.run(),bytes=fs.readFileSync(f.configPath,'utf8');
    const rows=parse(bytes);expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({insert:[{id:first.entryName,name:'@deepseek-ai/dsh-mcp-client',config:{serverName:first.entryName,transport:'stdio',reconnect:{enabled:false},failOnStartupError:false}}]});
    expect((await f.run()).unchanged).toBe(true);expect((await f.run({action:'inspect'})).state).toBe('configured');
    expect(fs.readFileSync(f.configPath,'utf8')).toBe(bytes);
    expect(fs.readFileSync(join(f.journalRoot,'config-deepseek-harness.json'),'utf8')).not.toContain('SYNTHETIC-KEEP');
    await f.run({action:'rollback'});expect(fs.readFileSync(f.configPath,'utf8')).toBe(original);
  });
  it.runIf(process.platform==='darwin')('failed network check restores owned row while retaining a concurrent user edit',async()=>{
    const f=fixture('- id: user-model\n  config: {model: before}\n');
    await expect(f.run({verify:async()=>{fs.writeFileSync(f.configPath,fs.readFileSync(f.configPath,'utf8').replace('model: before','model: after'));throw Error('SYNTHETIC OFFLINE');}})).rejects.toThrow('原连接身份保留');
    expect(fs.readFileSync(f.configPath,'utf8')).toBe('- id: user-model\n  config: {model: after}\n');
    expect(JSON.parse(fs.readFileSync(join(f.journalRoot,'config-deepseek-harness.json'),'utf8')).state).toBe('rolled-back');
  });
  it.runIf(process.platform==='darwin')('overwritten plugin remains untouched until explicit repair',async()=>{
    const f=fixture('- id: unrelated\n  config: {keep: true}\n');await f.run();
    const changed=fs.readFileSync(f.configPath,'utf8').replace('disabled: false','disabled: true');fs.writeFileSync(f.configPath,changed);
    expect((await f.run({action:'inspect'})).state).toBe('overwritten');await expect(f.run()).rejects.toThrow('配置被覆盖');
    expect(fs.readFileSync(f.configPath,'utf8')).toBe(changed);await f.run({repair:true});
    await f.run({action:'rollback'});expect(fs.readFileSync(f.configPath,'utf8')).toBe(changed);
  });
  it.runIf(process.platform==='darwin')('missing plugin stops before modification; removed runtime still permits exact rollback',async()=>{
    const original='- id: user\n  disabled: false\n',f=fixture(original);
    await expect(f.run({runtimeManifestPath:undefined})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PLUGIN_UNVERIFIED'});
    expect(fs.readFileSync(f.configPath,'utf8')).toBe(original);expect(fs.readdirSync(f.journalRoot)).toEqual([]);
    await f.run();fs.unlinkSync(f.options.runtimeManifestPath);
    await expect(f.run()).rejects.toThrow();await f.run({action:'rollback'});
    expect(fs.readFileSync(f.configPath,'utf8')).toBe(original);
  });
  it('prompts keep profile selection local and distinguish configuration from client activation',()=>{
    const prompt=agentEnrollmentPrompt('http://127.0.0.1:4319',{enrollmentId:randomUUID(),token:'synthetic',expiresAt:'2099-01-01',projectIds:['project'],scopes:['project.read']},'dsh',adapter.id);
    expect(prompt).toContain('configurationProfile');expect(prompt).toContain('Contents/Resources/app.asar');expect(prompt).toContain('Windows 桌面布局仍待单独验证');expect(prompt).toContain('不能猜选');expect(prompt).toContain('不安装插件');expect(prompt).toContain('不代表厂商客户端已经加载');
    const repair=agentRepairPrompt('http://127.0.0.1:4319',{id:randomUUID(),ownerId:'owner',agentLabel:'dsh',name:'name',projectIds:['project'],scopes:['project.read']} as any,adapter.id);
    expect(repair).toContain('找回原绑定');expect(repair).toContain('不创建新连接');
  });
});
