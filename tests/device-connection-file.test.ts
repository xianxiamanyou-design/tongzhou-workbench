import { assertFixturePrivate, setFixtureMode, fixtureSymlink } from './private-storage-fixture.js';
import {it,expect} from 'vitest';
import {mkdtempSync,realpathSync,rmSync,statSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DeviceConnectionFile} from '../apps/worker/src/device-connection-file.js';

function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),'relay-device-local-'))),directory=join(root,'private'),deviceId=randomUUID(),origin='http://127.0.0.1:4317';return {root,directory,deviceId,origin,files:new DeviceConnectionFile(directory,origin,deviceId),close:()=>rmSync(root,{recursive:true,force:true})};}
it('persists registration before networking and reuses it after reopening without renaming',()=>{
 const f=fixture();try{
  const first=f.files.prepare('codex','原名称');
  const reopened=new DeviceConnectionFile(f.directory,f.origin,f.deviceId);
  expect(reopened.load('codex')).toEqual(first);
  expect(reopened.prepare('codex','新名称')).toEqual(first);
  expect(()=>assertFixturePrivate(join(f.directory,'connection-codex.json'))).not.toThrow();
  const receipt={connectionId:randomUUID(),deviceId:f.deviceId,localConnectionId:first.localConnectionId,configVersion:1,executionAuthorized:false};
  expect(reopened.record('codex',receipt)).toEqual(receipt);expect(f.files.record('codex',receipt)).toEqual(receipt);
  expect(()=>f.files.record('codex',{...receipt,connectionId:randomUUID()})).toThrow('不同连接');
 }finally{f.close();}
});
it('does not reuse a local registration for another service, device, or product path',()=>{
 const f=fixture();try{
  f.files.prepare('codex','名称');
  expect(()=>new DeviceConnectionFile(f.directory,'https://example.invalid',f.deviceId).prepare('codex','名称')).toThrow('另一设备或服务');
  expect(()=>new DeviceConnectionFile(f.directory,f.origin,randomUUID()).prepare('codex','名称')).toThrow('另一设备或服务');
  expect(()=>f.files.prepare('../outside','名称')).toThrow();
 }finally{f.close();}
});
it('rejects permissive files and symbolic links without replacing them',()=>{
 const f=fixture();try{
  f.files.prepare('codex','名称');const path=join(f.directory,'connection-codex.json');setFixtureMode(path,0o644);
  expect(()=>f.files.prepare('codex','名称')).toThrow(/权限|本人|私有/);
  fixtureSymlink(path,join(f.directory,'connection-hermes.json'));
  expect(()=>f.files.prepare('hermes','名称')).toThrow();
 }finally{f.close();}
});
