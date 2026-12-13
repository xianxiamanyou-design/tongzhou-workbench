import { assertFixturePrivate, setFixtureMode, fixtureSymlink } from './private-storage-fixture.js';
import {it,expect} from 'vitest';
import {mkdtempSync,realpathSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DeviceApprovalStore} from '../apps/worker/src/device-approval-store.js';
import type {DeviceBinding} from '../apps/worker/src/device-binding.js';
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'relay-approvals-'))),dir=join(root,'private'),deviceId=randomUUID(),origin='http://127.0.0.1:4317';
 const binding:DeviceBinding={deviceId,ownerId:'owner',connectionId:randomUUID(),agent:'codex',model:'fixture',configVersion:1,policyFingerprint:'a'.repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()};
 return {root,dir,deviceId,origin,binding,open:()=>new DeviceApprovalStore(dir,origin,deviceId,'owner'),cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
it('retains grants and revocations across reopening, and rotates the approval identity',()=>{
 const f=fixture();let store=f.open();try{
  const first=store.grant(f.binding,0);expect(store.read(f.binding.connectionId)).toEqual(first.binding);
  store.close();store=new DeviceApprovalStore(f.dir,f.origin,f.deviceId);expect(store.read(f.binding.connectionId)).toEqual(first.binding);
  store.revoke(f.binding.connectionId,1);expect(()=>store.read(f.binding.connectionId)).toThrow('撤销');
  expect(()=>store.grant(f.binding,1)).toThrow('已改变');
  const second=store.grant(f.binding,2);expect(second.binding.approvalId).not.toBe(first.binding.approvalId);
  store.close();store=f.open();expect(store.read(f.binding.connectionId)).toEqual(second.binding);
 }finally{store.close();f.cleanup();}
});
it('keeps exact instruction evidence only in the local approval across reopening',()=>{
 const f=fixture(),instructions=[{path:join(f.root,'说明 中文.md'),hash:'e'.repeat(64)}];let store=f.open();try{
  const grant=store.grant({...f.binding,inheritedInstructionSnapshots:instructions},0);store.close();store=f.open();
  expect(store.read(f.binding.connectionId).inheritedInstructionSnapshots).toEqual(instructions);
  expect(store.read(f.binding.connectionId).approvalId).toBe(grant.binding.approvalId);
  expect(()=>store.grant({...f.binding,inheritedInstructionSnapshots:[{path:'relative.md',hash:'e'.repeat(64)}]},1)).toThrow();
  expect(()=>store.grant({...f.binding,inheritedInstructionSnapshots:[...instructions,...instructions]},1)).toThrow();
 }finally{store.close();f.cleanup();}
});
it('persists explicit bounded Goal opt-in without upgrading old single-task approvals',()=>{
 const f=fixture();let store=f.open();try{
  store.grant(f.binding,0);store.close();store=f.open();expect(store.read(f.binding.connectionId).goalPolicy).toBeUndefined();
  const goalPolicy={protocolVersion:3 as const,maxSteps:2 as const,maxMinutes:6,maxStepDurationMs:180000};
  const approved=store.grant({...f.binding,goalPolicy},1);store.close();store=f.open();
  expect(store.read(f.binding.connectionId).goalPolicy).toEqual(goalPolicy);expect(store.read(f.binding.connectionId).approvalId).toBe(approved.binding.approvalId);
  const single=store.grant(f.binding,2);expect(single.binding.goalPolicy).toBeUndefined();
  expect(single.binding.approvalId).not.toBe(approved.binding.approvalId);
 }finally{store.close();f.cleanup();}
});
it('rejects other identities, excessive expiry and stale concurrent decisions',()=>{
 const f=fixture(),store=f.open();try{
  for(const patch of [{ownerId:'other'},{deviceId:randomUUID()},{expiresAt:new Date(Date.now()+25*3600000).toISOString()}])expect(()=>store.grant({...f.binding,...patch},0)).toThrow('身份或有效期');
  store.grant(f.binding,0);const other=f.open();try{other.revoke(f.binding.connectionId,1);expect(()=>store.grant(f.binding,1)).toThrow('已改变');}finally{other.close();}
  expect(()=>new DeviceApprovalStore(f.dir,'https://example.invalid',f.deviceId,'owner')).toThrow('另一服务');
  expect(()=>new DeviceApprovalStore(f.dir,f.origin,f.deviceId,'other')).toThrow('另一服务');
 }finally{store.close();f.cleanup();}
});
it('rejects permissive files and symbolic SQLite sidecars',()=>{
 const f=fixture(),store=f.open();store.close();try{
  const path=join(f.dir,'execution-approvals.sqlite');setFixtureMode(path,0o644);expect(()=>f.open()).toThrow(/私有|本人/);
  setFixtureMode(path,0o600);fixtureSymlink(path,path+'-journal');expect(()=>f.open()).toThrow('附属文件');
 }finally{f.cleanup();}
});
