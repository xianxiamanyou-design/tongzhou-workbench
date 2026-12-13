import { assertFixturePrivate, setFixtureMode, fixtureSymlink } from './private-storage-fixture.js';
import {it,expect} from 'vitest';
import {mkdtempSync,realpathSync,rmSync,chmodSync,symlinkSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {openDeviceJournal} from '../apps/worker/src/device-journal-file.js';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),'relay-device-file-')));return {root,dir:join(root,'private'),close:()=>rmSync(root,{recursive:true,force:true})};}
function packet(){return {protocolVersion:1 as const,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),projectId:randomUUID(),taskId:randomUUID(),ownerId:'owner',deviceId:randomUUID(),connectionId:randomUUID(),configVersion:1,model:'synthetic',role:'develop' as const,kind:'document' as const,input:'非敏感合成样本',inputHash:hash('非敏感合成样本'),files:[{path:'document.md',content:'',hash:hash(''),writable:true}],expiresAt:new Date(Date.now()+60000).toISOString(),maxDurationMs:60000};}
it('private journal excludes a second executor and preserves unresolved starts across restart',()=>{
 const f=fixture();let j=openDeviceJournal(f.dir);try{
  expect(()=>assertFixturePrivate(join(f.dir,'device-runs.sqlite'))).not.toThrow();
  expect(()=>openDeviceJournal(f.dir)).toThrow('已有执行端');
  const p=packet();j.journal.receive(p,p.deviceId,p.ownerId);j.journal.reserveStart(p);j.close();j=openDeviceJournal(f.dir);
  expect(j.journal.hasUnresolved()).toBe(true);expect(j.journal.get(p.runId)?.state).toBe('unknown');
  j.journal.acknowledgeStopped(p.runId);expect(j.journal.hasUnresolved()).toBe(false);expect(j.journal.reserveStart(p)).toBe(false);
  expect(()=>j.journal.acknowledgeStopped(p.runId)).toThrow('未知');
 }finally{j.close();f.close();}
});
it('rejects public journals and linked SQLite sidecars without removing data',()=>{
 const f=fixture(),j=openDeviceJournal(f.dir);j.close();try{
  const path=join(f.dir,'device-runs.sqlite');setFixtureMode(path,0o644);expect(()=>openDeviceJournal(f.dir)).toThrow(/不安全|本人/);
  setFixtureMode(path,0o600);fixtureSymlink(path,path+'-wal');expect(()=>openDeviceJournal(f.dir)).toThrow('附属文件');
 }finally{f.close();}
});
it('does not trust a fabricated or linked executor lock',()=>{
 const f=fixture(),j=openDeviceJournal(f.dir);j.close();try{
  const lock=join(f.dir,'executor.lock');writeFileSync(lock,'{"pid":0}',{mode:0o600});expect(()=>openDeviceJournal(f.dir)).toThrow('无效');
  rmSync(lock);fixtureSymlink(join(f.dir,'device-runs.sqlite'),lock);expect(()=>openDeviceJournal(f.dir)).toThrow();
 }finally{f.close();}
});

it('local failure diagnostics survive reopen, retain the first cause classification and never store raw credentials or paths',()=>{
 const f=fixture();let j=openDeviceJournal(f.dir);try{
  const p=packet(),cause=new Error('协议请求超时：thread/start password=should-not-persist /Users/private/credential.json');
  j.journal.receive(p,p.deviceId,p.ownerId);j.journal.reserveStart(p);
  j.journal.interrupt(p.runId,{phase:'runtime',error:cause});
  const first=j.journal.failure(p.runId);expect(first).toMatchObject({run_id:p.runId,phase:'runtime',code:'rpc-timeout',message:'协议请求超时：thread/start'});
  expect(JSON.stringify(first)).not.toMatch(/should-not-persist|Users|credential/);
  j.close();j=openDeviceJournal(f.dir);expect(j.journal.failure(p.runId)).toEqual(first);
  expect(j.journal.receive(p,p.deviceId,p.ownerId)).toEqual({state:'unknown',duplicate:true});expect(j.journal.reserveStart(p)).toBe(false);
  j.journal.interrupt(p.runId,{phase:'finish-ack',error:new Error('替换原原因')});expect(j.journal.failure(p.runId)).toEqual(first);
  const other=packet();j.journal.receive(other,other.deviceId,other.ownerId);j.journal.reserveStart(other);
  j.journal.interrupt(other.runId,{phase:'runtime',error:new Error('协议请求超时：privateSecretValue password=privatePassword C:\\Secrets\\private.json')});
  expect(j.journal.failure(other.runId)).toMatchObject({code:'rpc-timeout',message:'协议请求超时（方法未列入本机诊断白名单）'});
 }finally{j.close();f.close();}
});
