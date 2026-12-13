import { assertFixturePrivate, setFixtureMode, fixtureSymlink } from './private-storage-fixture.js';
import {it,expect} from 'vitest';
import {mkdtempSync,rmSync,realpathSync,chmodSync,symlinkSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DeviceCredentialFile} from '../apps/worker/src/device-credentials.js';
const value={version:1 as const,origin:'https://collab.example',deviceId:'00000000-0000-4000-8000-000000000000',deviceToken:'f'.repeat(64)};
it('persists private device identity across reopening without replacing previous credentials',()=>{
 const area=realpathSync(mkdtempSync(join(tmpdir(),'relay-device-secret-'))),dir=join(area,'executor');
 try{
  const file=new DeviceCredentialFile(dir);file.saveNew(value);
  expect(new DeviceCredentialFile(dir).load()).toEqual(value);
  expect(()=>assertFixturePrivate(join(dir,'device-identity.json'))).not.toThrow();
  expect(()=>file.saveNew({...value,deviceToken:'e'.repeat(64)})).toThrow();
  expect(file.load()).toEqual(value);
  setFixtureMode(join(dir,'device-identity.json'),0o644);expect(()=>file.load()).toThrow(/权限|本人|私有/);
 }finally{rmSync(area,{recursive:true,force:true});}
});
it('rejects public directories, symlinks, oversized and malformed credential files',()=>{
 const area=realpathSync(mkdtempSync(join(tmpdir(),'relay-device-secret-')));
 try{
  const first=new DeviceCredentialFile(join(area,'first'));first.saveNew(value);
  fixtureSymlink(join(area,'first'),join(area,'link'));expect(()=>new DeviceCredentialFile(join(area,'link'))).toThrow();
  expect(()=>new DeviceCredentialFile(join(area,'link','nested'))).toThrow();
  const second=new DeviceCredentialFile(join(area,'second'));fixtureSymlink(join(area,'first','device-identity.json'),join(area,'second','device-identity.json'));expect(()=>second.load()).toThrow();
  const third=new DeviceCredentialFile(join(area,'third'));writeFileSync(join(area,'third','device-identity.json'),'x'.repeat(5000),{mode:0o600});expect(()=>third.load()).toThrow();
  writeFileSync(join(area,'third','device-identity.json'),'{}');expect(()=>third.load()).toThrow();
  setFixtureMode(join(area,'first'),0o755);expect(()=>new DeviceCredentialFile(join(area,'first'))).toThrow();
 }finally{rmSync(area,{recursive:true,force:true});}
});
