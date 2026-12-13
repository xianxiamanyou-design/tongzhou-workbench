/** Build and publication boundary checks, not native Windows execution. */
import {beforeAll,afterAll,describe,it,expect,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
const gate=vi.hoisted(()=>({program:undefined as unknown}));
vi.mock('node:fs',async original=>{
 const fs=await original<typeof import('node:fs')>();
 return {...fs,readFileSync:(path:any,...args:any[])=>gate.program!==undefined&&String(path).endsWith('/agent-client-program.json')?JSON.stringify(gate.program):(fs.readFileSync as any)(path,...args)};
});
import * as fs from 'node:fs';
import {agentClientSource} from '../apps/server/src/agent-guide.js';
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const publicPath=resolve('apps/server/src/agent-client-program.json'),builder=resolve('scripts/build-agent-client.ts'),loader=resolve('node_modules/tsx/dist/loader.mjs');
let root:string,outside:string,path:string,publicHash:string,program:any,completed=0;
function build(args:string[]){return spawnSync(process.execPath,['--import',loader,builder,...args],{encoding:'utf8',maxBuffer:1048576});}
beforeAll(()=>{
 root=fs.mkdtempSync(join(resolve('.local'),'test-windows-candidate-'));outside=fs.mkdtempSync(join(tmpdir(),'tz-candidate-outside-'));path=join(root,'Windows 私有候选.json');
 publicHash=sha(fs.readFileSync(publicPath));fs.writeFileSync(join(outside,'sentinel.json'),'SYNTHETIC-KEEP',{mode:0o600});
 const result=build(['--windows-config-candidate',path]);expect(result.error).toBeUndefined();expect(result.status).toBe(0);expect(result.signal).toBeNull();
 program=JSON.parse(fs.readFileSync(path,'utf8'));expect(sha(fs.readFileSync(publicPath))).toBe(publicHash);
},30000);
afterAll(()=>{
 gate.program=undefined;
 // Keep unexpected failures for diagnosis. Successful fixtures contain only
 // our labelled generated program, optional symlink and synthetic sentinel.
 if(completed===(process.platform==='win32'?5:6)){fs.rmSync(root,{recursive:true});fs.rmSync(outside,{recursive:true});}
});
describe('Windows configuration candidate stays separate from the public client',()=>{
 it('compiles its switch into a separately labelled artifact; the public switch cannot be set at runtime',()=>{
  const normal=JSON.parse(fs.readFileSync(publicPath,'utf8'));
  expect(normal.format).toBe('tongzhou-agent-client-v2');expect(program).toMatchObject({format:'tongzhou-agent-client-windows-candidate-v1',candidateOnly:true,publicDistributionAllowed:false});
  expect(program.code).toContain('TZ_CONFIG_WINDOWS_COMPONENTS');expect(normal.code).not.toContain('TZ_CONFIG_WINDOWS_COMPONENTS');
  for(const value of [normal.code,program.code])expect(value).not.toContain('__TZ_WINDOWS_CONFIGURATION_CANDIDATE__');
  expect(program.sources).toEqual(normal.sources);expect(sha(fs.readFileSync(publicPath))).toBe(publicHash);completed++;
 });
 it('the actual public source reader rejects the candidate format',()=>{
  try{gate.program=program;expect(()=>agentClientSource()).toThrow('接入程序未准备好');}
  finally{gate.program=undefined;}
  expect(agentClientSource()).toBe(JSON.parse(fs.readFileSync(publicPath,'utf8')).code);completed++;
 });
 it('checks the exact existing candidate and refuses to overwrite it on a repeated build',()=>{
  const before=sha(fs.readFileSync(path)),check=build(['--windows-config-candidate',path,'--check']);expect(check.status).toBe(0);expect(check.signal).toBeNull();expect(JSON.parse(check.stdout)).toMatchObject({candidateOnly:true,checked:true,path});
  const duplicate=build(['--windows-config-candidate',path]);expect(duplicate.status).toBe(1);expect(duplicate.signal).toBeNull();expect(duplicate.stderr).toContain('EEXIST');
  expect(sha(fs.readFileSync(path))).toBe(before);expect(sha(fs.readFileSync(publicPath))).toBe(publicHash);completed++;
 },30000);
 it('refuses an outside destination without changing even the synthetic outside file',()=>{
  const result=build(['--windows-config-candidate',join(outside,'sentinel.json')]);expect(result.status).toBe(1);expect(result.stderr).toContain('项目.local以外');
  expect(fs.readFileSync(join(outside,'sentinel.json'),'utf8')).toBe('SYNTHETIC-KEEP');expect(sha(fs.readFileSync(publicPath))).toBe(publicHash);completed++;
 });
 it.runIf(process.platform!=='win32')('refuses a private-looking symlink that resolves outside the allowed directory',()=>{
  const link=join(root,'outside-link');fs.symlinkSync(outside,link,'dir');
  const result=build(['--windows-config-candidate',join(link,'new.json')]);expect(result.status).toBe(1);expect(result.stderr).toContain('项目.local以外');
  expect(fs.existsSync(join(outside,'new.json'))).toBe(false);expect(sha(fs.readFileSync(publicPath))).toBe(publicHash);completed++;
 });
 it('rejects unknown build flags instead of silently changing the public program',()=>{
  const result=build(['--windows-config-candidate',join(root,'unexpected.json'),'--enable-more']);expect(result.status).toBe(1);expect(result.stderr).toContain('仅支持默认构建');
  expect(fs.existsSync(join(root,'unexpected.json'))).toBe(false);expect(sha(fs.readFileSync(publicPath))).toBe(publicHash);completed++;
 });
});
