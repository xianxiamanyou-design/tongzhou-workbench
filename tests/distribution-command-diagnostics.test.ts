import {afterEach,expect,it} from 'vitest';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {runDistributionCommand} from '../scripts/distribution/control.mjs';

const roots:string[]=[];
let pending=0;
afterEach(async()=>{
  if(pending) return; // Preserve the exact fixture of an unobserved child.
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function child(body:string,{dependency=true,limit=65536}:{dependency?:boolean;limit?:number}={}) {
  const parent=resolve('.local/validation-setup-diagnostics');
  await mkdir(parent,{recursive:true,mode:0o700});
  const root=await mkdtemp(join(parent,'安装 中文 '));roots.push(root);
  const entry=join(root,'fixture.mjs'),marker=join(root,'started.txt');
  await writeFile(entry,`import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(marker)},'started\\n');\n${body}`);
  const env:NodeJS.ProcessEnv={PATH:dirname(process.execPath),
    ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:process.env.TEMP,TMP:process.env.TMP}:{})};
  pending++;
  let output:string|undefined,error:Error|undefined;
  try{output=await runDistributionCommand(process.execPath,[entry],root,env,limit,false,dependency);}
  catch(value){error=value as Error;}
  finally{pending--;}
  expect(await readFile(marker,'utf8')).toBe('started\n');
  return {output,error};
}

it('reports a split complete npm fetch failure without exposing subprocess paths, URLs or credentials',async()=>{
  const {error}=await child(`process.stderr.write('npm http fetch GET https://SYNTHETIC_SECRET.invalid/private?key=CANARY attempt 3 failed with ECONN');
await new Promise(done=>setTimeout(done,20));process.stderr.write('RESET\\n');
process.stderr.write('npm error Exit handler never called!\\nC:\\\\PRIVATE_CANARY\\n');process.exitCode=1;`);
  expect(error?.message).toContain('TZ_SETUP_NETWORK');
  expect(error?.message).toContain('没有自动重试');
  expect(error?.message).not.toMatch(/CANARY|SECRET|PRIVATE|https:|ECONNRESET|Exit handler/);
});

it.each(['ECONNRESET','ETIMEDOUT','EAI_AGAIN','ENOTFOUND','ECONNREFUSED'])('recognizes terminal npm network code %s',async code=>{
  const {error}=await child(`process.stderr.write(${JSON.stringify(`npm error code ${code}\n`)});process.exitCode=1;`);
  expect(error?.message).toContain('TZ_SETUP_NETWORK');
});

it.each([['EINTEGRITY','TZ_SETUP_INTEGRITY'],['ENOSPC','TZ_SETUP_SPACE'],['EACCES','TZ_SETUP_PERMISSION'],['EPERM','TZ_SETUP_PERMISSION']])('keeps npm %s distinct from account or network failure',async(code,tag)=>{
  const {error}=await child(`process.stderr.write(${JSON.stringify(`npm error code ${code}\n`)});process.exitCode=1;`);
  expect(error?.message).toContain(tag);
  expect(error?.message).not.toContain('TZ_SETUP_NETWORK');
});

it('identifies an incomplete npm exit independently of a proven network cause',async()=>{
  const {error}=await child(`process.stderr.write('npm error Exit handler never called!');process.exitCode=1;`);
  expect(error?.message).toContain('TZ_SETUP_NPM_EXIT');
  expect(error?.message).not.toContain('TZ_SETUP_NETWORK');
});

it('does not fail a successful npm operation after its internal download retry recovered',async()=>{
  const {output,error}=await child(`process.stderr.write('npm http fetch GET https://example.invalid/x attempt 1 failed with ECONNRESET\\n');process.stdout.write('SYNTHETIC_FINISHED');`);
  expect(error).toBeUndefined();expect(output).toBe('SYNTHETIC_FINISHED');
});

it('rejects token prefixes, unrelated text and oversized log lines without retaining their contents',async()=>{
  const {error}=await child(`process.stderr.write('npm error code ECONNRESET');await new Promise(done=>setTimeout(done,20));process.stderr.write('X\\n');
process.stderr.write('unrelated npm error code ENOSPC\\n');
process.stderr.write('npm error code EINTEGRITY'+'PRIVATE_CANARY'.repeat(170000)+'\\n');process.exitCode=1;`);
  expect(error?.message).toContain('TZ_SETUP_DEPENDENCIES');
  expect(error?.message).not.toMatch(/CANARY|TZ_SETUP_NETWORK|TZ_SETUP_INTEGRITY|TZ_SETUP_SPACE/);
});

it('keeps non-dependency subprocess errors on the existing generic boundary',async()=>{
  const {error}=await child(`process.stderr.write('npm error code ENOSPC\\n');process.exitCode=1;`,{dependency:false});
  expect(error?.message).toBe('准备步骤未通过；旧版本和数据已保留，请查看网络和磁盘空间后重试');
});

it('does not misclassify a successful child with excessive stdout as a network failure',async()=>{
  const {error}=await child(`process.stderr.write('npm error code ECONNRESET\\n');process.stdout.write('PRIVATE_CANARY'.repeat(100));`,{limit:8});
  expect(error?.message).not.toMatch(/TZ_SETUP_NETWORK|CANARY/);
  expect(error).toBeInstanceOf(Error);
});
