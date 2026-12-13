import {it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {Store} from '../apps/server/src/store.js';
import {Devices} from '../apps/server/src/devices.js';
import {DeviceConnections} from '../apps/server/src/device-connections.js';
import {backup,restore} from '../scripts/backup.js';

it('real backup restore preserves device identity but revokes both pending and active credentials',async()=>{
 const area=mkdtempSync(join(tmpdir(),'relay-device-restore-')),root=join(area,'source');
 let store:Store|undefined=new Store(join(root,'data'));let restored:Store|undefined;
 try{
  store.put('user',{id:'owner'});const devices=new Devices(store);
  const ticket=devices.begin('owner'),deviceToken=randomBytes(32).toString('hex');
  const claim=devices.claim({pairingToken:ticket.pairingToken,deviceToken,name:'自己的电脑',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1});
  devices.approve('owner',claim.deviceId,claim.confirmationCode);
  devices.heartbeat(claim.deviceId,deviceToken,{sequence:1});
  const connection=new DeviceConnections(store,devices).register(claim.deviceId,deviceToken,{localConnectionId:randomUUID(),agent:'codex',name:'设备Codex'});
  store.put('agent_connection',{...store.get<any>('agent_connection',connection.connectionId),deviceGrant:{connectionId:connection.connectionId,approvalId:randomUUID(),model:'synthetic',configVersion:1,policyFingerprint:'a'.repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()}});
  const pending=devices.begin('owner');
  store.close();store=undefined;
  await backup(root,join(area,'backup'));await restore(join(area,'backup'),join(area,'restored'));
  restored=new Store(join(area,'restored','data'));const recovered=new Devices(restored);
  expect(recovered.list('owner')).toMatchObject([{id:claim.deviceId,name:'自己的电脑',state:'revoked',online:false,executionAuthorized:false}]);
  expect(()=>recovered.authenticate(claim.deviceId,deviceToken)).toThrow();
  expect(()=>recovered.claim({pairingToken:pending.pairingToken,deviceToken:randomBytes(32).toString('hex'),name:'另一台',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1})).toThrow();
  expect(restored.all('run')).toEqual([]);
  expect(restored.get<any>('execution_device',claim.deviceId).tokenHash).toBe('');
  expect(restored.get<any>('agent_connection',connection.connectionId)).toMatchObject({deviceId:claim.deviceId,deviceLocalConnectionId:connection.localConnectionId,health:'unchecked',state:'disabled'});
  expect(restored.get<any>('agent_connection',connection.connectionId).deviceGrant).toBeUndefined();
 }finally{store?.close();restored?.close();rmSync(area,{recursive:true,force:true});}
});

it('restore rejects a device linked to a missing owner or pairing',async()=>{
 const area=mkdtempSync(join(tmpdir(),'relay-device-invalid-')),root=join(area,'source');
 const store=new Store(join(root,'data'));
 try{
  store.put('execution_device',{id:'broken-device',ownerId:'missing',pairingId:'missing',state:'active',tokenHash:'a'.repeat(64)});
 }finally{store.close();}
 try{
  await backup(root,join(area,'backup'));
  await expect(restore(join(area,'backup'),join(area,'restored'))).rejects.toThrow('设备所有者引用');
 }finally{rmSync(area,{recursive:true,force:true});}
});
