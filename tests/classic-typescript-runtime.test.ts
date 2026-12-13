import {afterEach,describe,expect,it} from 'vitest';
import {chmod,copyFile,link,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execute=promisify(execFile),roots:string[]=[],actual=resolve('scripts/distribution/classic-typescript-runtime.mjs');
const valueSource='export const value="native-ts";export const url=import.meta.url;export class Synthetic{constructor(readonly label:string){}}';
const program='import {value,url,Synthetic} from "../../apps/server/src/value.js";process.stdout.write(JSON.stringify({value,url,field:new Synthetic("parameter-property").label,entry:import.meta.url,args:process.argv.slice(2)}));';
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function file(path:string,text:string){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,text,{mode:0o600});await chmod(path,0o600);}
async function fixture(){
  const local=resolve('.local/validation-c47-20261015/classic-protocol');await mkdir(local,{recursive:true,mode:0o700});
  const base=await realpath(await mkdtemp(join(local,'native-runtime-')));roots.push(base);const root=join(base,'源码 中文 空格'),distribution=join(root,'scripts/distribution');await mkdir(distribution,{recursive:true,mode:0o700});
  for(const name of ['classic-typescript-runtime.mjs','manifest.mjs','runtime-pins.mjs'])await copyFile(resolve('scripts/distribution',name),join(distribution,name));
  await file(join(root,'package.json'),'{"type":"module"}');await file(join(root,'apps/server/src/value.ts'),valueSource);const entry=join(distribution,'synthetic-entry.ts');await file(entry,program);
  return {root,base,entry,hook:join(distribution,'classic-typescript-runtime.mjs'),value:join(root,'apps/server/src/value.ts')};
}
async function run(hook:string,entry:string,options:{native?:boolean;eval?:string;args?:string[]}={}){
  const args=[...(options.native===false?[]:['--experimental-transform-types']),'--import',hook,...(options.eval===undefined?[entry,...(options.args??[])]:['--input-type=module','--eval',options.eval])];
  try{const result=await execute(process.execPath,args,{cwd:homedir(),env:{HOME:homedir(),PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'},timeout:10000,maxBuffer:65536});return {code:0,out:result.stdout,error:result.stderr};}
  catch(error:any){return {code:error.code,out:error.stdout??'',error:error.stderr??''};}
}

describe.runIf(process.platform==='darwin')('fixed native TypeScript maintenance preload',()=>{
  it('loads a Chinese/space source through original TS URLs, transforms parameter properties and preserves the CLI argument boundary',async()=>{
    const f=await fixture(),result=await run(f.hook,f.entry,{args:['--root','中文 路径','--source-ref','4'.repeat(40)]});
    expect(result).toMatchObject({code:0,error:''});expect(JSON.parse(result.out)).toEqual({value:'native-ts',url:pathToFileURL(f.value).href,field:'parameter-property',entry:pathToFileURL(f.entry).href,args:['--root','中文 路径','--source-ref','4'.repeat(40)]});
  });
  it('keeps a genuine existing JS module rather than replacing it with a TS sibling',async()=>{
    const f=await fixture(),javascript=f.value.slice(0,-3)+'.js';await file(javascript,'export const value="existing-js";export const url=import.meta.url;export class Synthetic{constructor(label){this.label=label;}}');
    const result=await run(f.hook,f.entry);expect(result).toMatchObject({code:0,error:''});expect(JSON.parse(result.out)).toMatchObject({value:'existing-js',url:pathToFileURL(javascript).href});
  });
  it('keeps unrelated MJS resolution and its original import.meta.url',async()=>{
    const f=await fixture(),mjs=join(dirname(f.entry),'plain.mjs');await file(mjs,'export const url=import.meta.url;');await file(f.entry,'import {url} from "./plain.mjs";process.stdout.write(url);');
    expect(await run(f.hook,f.entry)).toEqual({code:0,out:pathToFileURL(mjs).href,error:''});
  });
  it('refuses default strip mode instead of silently loading tsx or changing the runtime',async()=>{
    const f=await fixture(),result=await run(f.hook,f.entry,{native:false});expect(result.code).not.toBe(0);expect(result.error).toContain('ERR_CLASSIC_TYPESCRIPT_RUNTIME');expect(result.out).toBe('');
  });
  it.each(['outside missing JS','outside existing JS','target symlink','parent symlink','hardlink','writable source','existing JS symlink'] as const)('rejects %s within the project-relative compatibility boundary',async reason=>{
    const f=await fixture(),outside=join(f.base,'outside.ts');await file(outside,valueSource);
    if(reason.startsWith('outside')){if(reason==='outside existing JS')await file(join(f.base,'outside.js'),'throw Error("outside JS must never execute");');await file(f.entry,'import "../../../outside.js";');}
    if(reason==='target symlink'){await rm(f.value);await symlink(outside,f.value);}
    if(reason==='parent symlink'){const external=join(f.base,'outside-source');await mkdir(external,{mode:0o700});await file(join(external,'value.ts'),valueSource);await rm(dirname(f.value),{recursive:true});await symlink(external,dirname(f.value));}
    if(reason==='hardlink')await link(f.value,join(f.base,'same-inode.ts'));
    if(reason==='writable source')await chmod(f.value,0o666);
    if(reason==='existing JS symlink'){const external=join(f.base,'outside.js');await file(external,'throw Error("outside JS must never execute");');await symlink(external,f.value.slice(0,-3)+'.js');}
    const result=await run(f.hook,f.entry);expect(result.code).not.toBe(0);expect(result.error).toContain('ERR_CLASSIC_TYPESCRIPT_RUNTIME');expect(result.out).toBe('');
  });
  it.each(['directory JS','invalid existing JS','query JS','npm TypeScript'] as const)('never conceals %s with a TS fallback',async reason=>{
    const f=await fixture();
    if(reason==='directory JS')await mkdir(f.value.slice(0,-3)+'.js',{mode:0o700});
    if(reason==='invalid existing JS')await file(f.value.slice(0,-3)+'.js','export { syntax is invalid');
    if(reason==='query JS')await file(f.entry,'import "../../apps/server/src/value.js?ambiguous";');
    if(reason==='npm TypeScript'){
      const dependency=join(f.root,'node_modules/synthetic');await file(join(dependency,'package.json'),'{"name":"synthetic","type":"module","exports":"./index.js"}');
      await file(join(dependency,'index.js'),'import "./value.js";');await file(join(dependency,'value.ts'),'throw Error("npm TS must never be transformed");');await file(f.entry,'import "synthetic";');
    }
    const result=await run(f.hook,f.entry);expect(result.code).not.toBe(0);expect(result.out).toBe('');
    expect(result.error).toContain(reason==='invalid existing JS'?'SyntaxError':reason==='directory JS'?'ERR_UNSUPPORTED_DIR_IMPORT':'ERR_MODULE_NOT_FOUND');
  });
  it('imports the actual current classic core with no child/worker, write or database-open attempt and preserves its TS source identity',async()=>{
    // Guards exist only inside this owned read-only probe. The production
    // preload does not monkeypatch process/filesystem/database behavior.
    const core=pathToFileURL(resolve('scripts/distribution/classic-upgrade.ts')).href;
    const code=`import fs from 'node:fs';import fsp from 'node:fs/promises';import cp from 'node:child_process';import wt from 'node:worker_threads';import sqlite from 'node:sqlite';import {registerHooks,syncBuiltinESMExports} from 'node:module';let children=0,writes=0,databases=0,loadedCoreUrl;
registerHooks({load(url,context,nextLoad){if(url===${JSON.stringify(core)})loadedCoreUrl=url;return nextLoad(url,context);}});
for(const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])cp[key]=()=>{children++;throw Error('readonly probe refuses child');};wt.Worker=class{constructor(){children++;throw Error('readonly probe refuses worker');}};
for(const [object,names]of [[fsp,['appendFile','chmod','chown','copyFile','cp','link','mkdir','mkdtemp','rename','rm','rmdir','symlink','truncate','unlink','writeFile']],[fs,['appendFile','chmod','chown','copyFile','cp','link','mkdir','mkdtemp','rename','rm','rmdir','symlink','truncate','unlink','writeFile','appendFileSync','chmodSync','chownSync','copyFileSync','cpSync','linkSync','mkdirSync','mkdtempSync','renameSync','rmSync','rmdirSync','symlinkSync','truncateSync','unlinkSync','writeFileSync','createWriteStream']]])for(const key of names)object[key]=()=>{writes++;throw Error('readonly probe refuses write');};
for(const object of [fs,fsp])for(const key of ['open','openSync']){if(!object[key])continue;const original=object[key];object[key]=function(path,flags,...args){if(typeof flags==='string'?!['r','rs','sr'].includes(flags):typeof flags!=='number'||flags&(fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_APPEND)){writes++;throw Error('readonly probe refuses writable open');}return original.call(this,path,flags,...args);};}
sqlite.DatabaseSync=class{constructor(){databases++;throw Error('readonly probe refuses database');}};syncBuiltinESMExports();
const core=await import(${JSON.stringify(core)}),error=new core.ClassicUpgradeError('readonly-import',undefined,undefined);process.stdout.write(JSON.stringify({children,writes,databases,stage:error.stage,loadedCoreUrl,runtime:process.features.typescript,exports:Object.keys(core)}));`;
    const result=await run(actual,'',{eval:code});expect(result).toMatchObject({code:0,error:''});expect(JSON.parse(result.out)).toEqual({children:0,writes:0,databases:0,stage:'readonly-import',loadedCoreUrl:core,runtime:'transform',exports:['ClassicUpgradeError','inspectClassicUpgrade','recoverClassicUpgrade','upgradeClassicService']});
  });
  it('has no configurable root/command or production mutation/child interception',async()=>{
    const source=await readFile(actual,'utf8');expect(source).not.toContain('process.argv');expect(source).not.toContain('process.env');expect(source).not.toContain('child_process');expect(source).not.toContain('syncBuiltinESMExports');expect(source).toContain("error.code!=='ERR_MODULE_NOT_FOUND'");
  });
});
