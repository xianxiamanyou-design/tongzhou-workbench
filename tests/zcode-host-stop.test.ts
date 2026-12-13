import { afterEach, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertZCodeHostMaintenanceIdle, validateRegisteredHostProcesses, hostObservationEnvironment, type HostProcess } from '../scripts/distribution/zcode-host-stop.js';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { reviewedZCodeTransportDelta } from '../scripts/distribution/zcode-transport-rebuild.js';
import { readFile } from 'node:fs/promises';

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const expected={pid:40,uid:501,node:'/fixed/node',host:'/project/中文 空格/zcode-host-old',workspace:'/private/empty'};
const parent:HostProcess={pid:30,ppid:1,uid:501,started:'known-parent-start',command:`${expected.node} ${expected.host}/start-host.mjs`,cwd:expected.host};
const child:HostProcess={pid:40,ppid:30,uid:501,started:'known-child-start',command:`${expected.node} ${expected.host}/packages/server/dist/entry-http.js`,cwd:expected.workspace};
it('binds exact parent, child, owner, executable, host and empty workspace before normal shutdown',()=>{
  expect(()=>validateRegisteredHostProcesses(child,parent,expected)).not.toThrow();
  for(const patch of [{pid:41},{ppid:29},{uid:502},{started:''},{command:'/fixed/node /another/entry-http.js'},{cwd:'/personal-project'}])
    expect(()=>validateRegisteredHostProcesses({...child,...patch},parent,expected)).toThrow('未发送停止信号');
  for(const patch of [{pid:31},{uid:502},{started:''},{command:parent.command+' --extra'},{cwd:'/different-host'}])
    expect(()=>validateRegisteredHostProcesses(child,{...parent,...patch},expected)).toThrow('未发送停止信号');
});
async function database() {
  const root=await realpath(await mkdtemp(join(tmpdir(),'relay-host-stop-')));roots.push(root);
  await chmod(root,0o700);await mkdir(join(root,'data'),{mode:0o700});
  const path=join(root,'data/workbench.sqlite'),db=new DatabaseSync(path);
  db.exec('CREATE TABLE objects(kind TEXT,id TEXT,body TEXT)');db.close();await chmod(path,0o600);
  return {root,path};
}
it.skipIf(process.platform!=='darwin')('accepts an offline terminal database but never takes over even a stale server lock',async()=>{
  const f=await database();await expect(assertZCodeHostMaintenanceIdle(f.root)).resolves.toBeUndefined();
  await writeFile(join(f.root,'server.lock'),JSON.stringify({pid:999999}),{mode:0o600});
  await expect(assertZCodeHostMaintenanceIdle(f.root)).rejects.toThrow('请先正常停止旧工作台');
});
it.skipIf(process.platform!=='darwin')('unknown, incomplete and pending records block maintenance; completed records remain unchanged',async()=>{
  const f=await database();
  for(const [kind,body] of [['run',{state:'running'}],['run',{state:'unknown'}],['run',{}],['execution_request',{state:'pending'}]] as const) {
    const db=new DatabaseSync(f.path);db.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,'one',JSON.stringify(body));db.close();
    await expect(assertZCodeHostMaintenanceIdle(f.root)).rejects.toThrow('阻止旧 Host 维护');
    const after=new DatabaseSync(f.path);expect(JSON.parse((after.prepare('SELECT body FROM objects').get() as {body:string}).body)).toEqual(body);
    after.exec('DELETE FROM objects');after.close();
  }
});
it('diagnostic rebuild rejects any unreviewed entry or error classification change',async()=>{
  const entry=await readFile(new URL('../scripts/zcode-host-transport-entry.ts',import.meta.url),'utf8');
  const errors=await readFile(new URL('../apps/worker/src/zcode-host-errors.ts',import.meta.url),'utf8');
  expect(reviewedZCodeTransportDelta(entry,entry,errors)).toBe(false);
  expect(reviewedZCodeTransportDelta(entry,entry+'\nprocess.env.NEW_PERMISSION="yes";',errors)).toBe(false);
  expect(reviewedZCodeTransportDelta(entry,entry,errors.replace("'createSession'","'sendPrompt'"))).toBe(false);
});
it.skipIf(process.platform!=='darwin')('actual process observation retains Chinese and space paths without changing the parent environment',async()=>{
  const base=await realpath(await mkdtemp(join(tmpdir(),'relay-host-locale-')));roots.push(base);
  const directory=join(base,'中文 空格'),script=join(directory,'模拟 Host.mjs');
  await mkdir(directory);await writeFile(script,'setTimeout(()=>{},10000);');
  const child=spawn(process.execPath,[script],{cwd:directory,stdio:'ignore'});
  const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  try {
    await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
    const run=promisify(execFile),pid=String(child.pid);
    const command=(await run('/bin/ps',['-ww','-p',pid,'-o','command='],{env:hostObservationEnvironment})).stdout.trim();
    const cwd=(await run('/usr/sbin/lsof',['-a','-p',pid,'-d','cwd','-Fn'],{env:hostObservationEnvironment})).stdout;
    expect(command).toBe(`${process.execPath} ${script}`);expect(cwd.split('\n')).toContain(`n${directory}`);
  }finally{child.kill('SIGTERM');await closed;}
});
