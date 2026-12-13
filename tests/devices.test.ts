import {afterEach,it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Store} from '../apps/server/src/store.js';
import {Devices} from '../apps/server/src/devices.js';
const clean:(()=>void)[]=[];
afterEach(()=>{for(const fn of clean.splice(0))fn();});
function setup(){const root=mkdtempSync(join(tmpdir(),'relay-devices-')),store=new Store(root);clean.push(()=>{store.close();rmSync(root,{recursive:true,force:true});});
 store.put('user',{id:'alice'});store.put('user',{id:'bob'});let now=1_800_000_000_000;const clock=()=>now;const devices=new Devices(store,clock);
 return {store,devices,clock,advance:(n:number)=>now+=n};}
function claim(d:Devices,owner='alice'){
 const ticket=d.begin(owner);const input={pairingToken:ticket.pairingToken,deviceToken:randomBytes(32).toString('hex'),name:'我的电脑',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1};
 const result=d.claim(input);return {ticket,input,...result};
}
it('requires both a ticket and owner approval, never grants task execution',()=>{
 const {devices,store}=setup(),c=claim(devices);
 expect(()=>devices.authenticate(c.deviceId,c.input.deviceToken)).toThrow('认证');
 expect(()=>devices.approve('bob',c.deviceId,c.confirmationCode)).toThrow();
 expect(()=>devices.approve('alice',c.deviceId,'00000000')).toThrow();
 expect(devices.approve('alice',c.deviceId,c.confirmationCode)).toMatchObject({state:'active',online:false,executionAuthorized:false});
 expect(devices.authenticate(c.deviceId,c.input.deviceToken)).toMatchObject({ownerId:'alice',executionAuthorized:false});
 expect(devices.list('bob')).toEqual([]);
 const publicText=JSON.stringify(devices.list('alice'));expect(publicText).not.toContain(c.input.deviceToken);expect(publicText).not.toContain('tokenHash');
 const stored=JSON.stringify([...store.all('execution_device'),...store.all('device_pairing')]);expect(stored).not.toContain(c.input.deviceToken);expect(stored).not.toContain(c.ticket.pairingToken);
});
it('onboarding status accepts only the exact device token and active account; reads are inert and expose only stage',()=>{
 const {devices,store}=setup(),a=claim(devices,'alice'),b=claim(devices,'bob');
 const before=JSON.stringify([store.all('execution_device'),store.all('device_pairing')]);
 expect(devices.onboardingStatus(a.deviceId,a.input.deviceToken)).toEqual({deviceId:a.deviceId,state:'awaiting_approval',canConfirm:true,expiresAt:a.ticket.expiresAt});
 expect(()=>devices.onboardingStatus(a.deviceId,b.input.deviceToken)).toThrow('认证');
 expect(()=>devices.onboardingStatus(b.deviceId,a.input.deviceToken)).toThrow('认证');
 expect(()=>devices.onboardingStatus(a.deviceId,'invalid')).toThrow('认证');
 expect(()=>devices.authenticate(a.deviceId,a.input.deviceToken)).toThrow('认证');
 expect(JSON.stringify([store.all('execution_device'),store.all('device_pairing')])).toBe(before);
 store.put('user',{id:'alice',disabledAt:new Date().toISOString()});
 expect(()=>devices.onboardingStatus(a.deviceId,a.input.deviceToken)).toThrow('账号');
 expect(store.all('run')).toEqual([]);
});
it('expired, cancelled or restarted approval reports canConfirm=false without recreating claims or approval',()=>{
 const {devices,store,clock,advance}=setup(),a=claim(devices,'alice');
 advance(300_000);
 expect(devices.onboardingStatus(a.deviceId,a.input.deviceToken)).toEqual({deviceId:a.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:a.ticket.expiresAt});
 expect(()=>devices.approve('alice',a.deviceId,a.confirmationCode)).toThrow('结束');
 const b=claim(devices,'bob'),restarted=new Devices(store,clock);
 expect(restarted.onboardingStatus(b.deviceId,b.input.deviceToken).canConfirm).toBe(false);
 devices.cancelPairing('bob',b.ticket.pairingId);
 expect(devices.onboardingStatus(b.deviceId,b.input.deviceToken).canConfirm).toBe(false);
 expect(store.all('execution_device')).toHaveLength(2);expect(store.all('run')).toEqual([]);
});
it('revoked tokens can read only their stage; active expiry and restored credentials do not regain identity',()=>{
 const {devices,store,advance}=setup(),a=claim(devices);
 devices.approve('alice',a.deviceId,a.confirmationCode);
 const expiry=new Date(store.get<any>('execution_device',a.deviceId).expiresAt).toISOString();
 expect(devices.onboardingStatus(a.deviceId,a.input.deviceToken)).toEqual({deviceId:a.deviceId,state:'active',canConfirm:false,expiresAt:expiry});
 devices.revoke('alice',a.deviceId);
 expect(devices.onboardingStatus(a.deviceId,a.input.deviceToken)).toEqual({deviceId:a.deviceId,state:'revoked',canConfirm:false,expiresAt:expiry});
 expect(()=>devices.authenticate(a.deviceId,a.input.deviceToken)).toThrow('认证');
 expect(()=>devices.heartbeat(a.deviceId,a.input.deviceToken,{sequence:1})).toThrow('认证');
 const b=claim(devices,'bob');devices.approve('bob',b.deviceId,b.confirmationCode);advance(30*24*60*60_000);
 const status=devices.onboardingStatus(b.deviceId,b.input.deviceToken);
 expect(status.state).toBe('active');expect(status.canConfirm).toBe(false);
 expect(()=>devices.authenticate(b.deviceId,b.input.deviceToken)).toThrow('认证');
 devices.invalidateRestoredCredentials();expect(()=>devices.onboardingStatus(a.deviceId,a.input.deviceToken)).toThrow('认证');
 expect(store.all('run')).toEqual([]);
});
it('coalesces only identical claim retries and rejects ticket reuse',()=>{
 const {devices}=setup(),c=claim(devices);expect(devices.claim(c.input)).toEqual({deviceId:c.deviceId,confirmationCode:c.confirmationCode,state:'awaiting_approval'});
 expect(()=>devices.claim({...c.input,name:'不同机器'})).toThrow();expect(()=>devices.claim({...c.input,deviceToken:randomBytes(32).toString('hex')})).toThrow();
 devices.approve('alice',c.deviceId,c.confirmationCode);expect(()=>devices.claim(c.input)).toThrow();expect(devices.list('alice')).toHaveLength(1);
});
it('expires, replaces and cancels pairing without disturbing active devices',()=>{
 const {devices,advance}=setup(),c=claim(devices);advance(300_000);expect(()=>devices.approve('alice',c.deviceId,c.confirmationCode)).toThrow();
 const pending=devices.begin('alice');devices.begin('alice');expect(()=>devices.claim({...c.input,pairingToken:pending.pairingToken})).toThrow();
 const last=devices.begin('alice');expect(()=>devices.cancelPairing('bob',last.pairingId)).toThrow();devices.cancelPairing('alice',last.pairingId);
 expect(()=>devices.claim({...c.input,pairingToken:last.pairingToken})).toThrow();
});
it('heartbeat is monotonic, bounded and cannot manufacture capabilities',()=>{
 const {devices,advance}=setup(),c=claim(devices);devices.approve('alice',c.deviceId,c.confirmationCode);
 expect(devices.heartbeat(c.deviceId,c.input.deviceToken,{sequence:1}).online).toBe(true);
 advance(75_000);expect(devices.list('alice')[0].online).toBe(false);
 expect(()=>devices.heartbeat(c.deviceId,c.input.deviceToken,{sequence:1})).toThrow('序号');
 expect(()=>devices.heartbeat(c.deviceId,c.input.deviceToken,{sequence:2,canExecute:true})).toThrow();
 expect(()=>devices.heartbeat(c.deviceId,c.input.deviceToken,{sequence:Infinity})).toThrow();
 expect(devices.heartbeat(c.deviceId,c.input.deviceToken,{sequence:2}).online).toBe(true);
});
it('revocation and account disabling immediately reject authentication',()=>{
 const {devices,store}=setup(),c=claim(devices);devices.approve('alice',c.deviceId,c.confirmationCode);
 expect(()=>devices.revoke('bob',c.deviceId)).toThrow();
 store.put('user',{id:'alice',disabledAt:new Date().toISOString()});expect(()=>devices.authenticate(c.deviceId,c.input.deviceToken)).toThrow('账号');
 store.put('user',{id:'alice'});devices.revoke('alice',c.deviceId);expect(()=>devices.authenticate(c.deviceId,c.input.deviceToken)).toThrow();
 expect(()=>devices.approve('alice',c.deviceId,c.confirmationCode)).toThrow();expect(devices.revoke('alice',c.deviceId).state).toBe('revoked');
});
it('normal restart preserves credentials but clears online observations and tickets',()=>{
 const {devices,store,clock}=setup(),c=claim(devices);devices.approve('alice',c.deviceId,c.confirmationCode);devices.heartbeat(c.deviceId,c.input.deviceToken,{sequence:10});
 const pending=devices.begin('alice'),restarted=new Devices(store,clock);
 expect(restarted.list('alice')[0].online).toBe(false);expect(restarted.authenticate(c.deviceId,c.input.deviceToken).lastSequence).toBe(10);
 expect(()=>restarted.claim({...c.input,pairingToken:pending.pairingToken})).toThrow();
 expect(restarted.heartbeat(c.deviceId,c.input.deviceToken,{sequence:11}).online).toBe(true);
});
it('device records persist through an independent SQLite connection',()=>{
 const {devices,store,clock}=setup(),c=claim(devices);devices.approve('alice',c.deviceId,c.confirmationCode);
 const reopened=new Store(store.root);clean.unshift(()=>reopened.close());const otherProcess=new Devices(reopened,clock);
 expect(otherProcess.authenticate(c.deviceId,c.input.deviceToken).ownerId).toBe('alice');
 otherProcess.revoke('alice',c.deviceId);expect(()=>devices.authenticate(c.deviceId,c.input.deviceToken)).toThrow();
});
it('restore and token expiry do not restart or reauthorize a device',()=>{
 const {devices,advance,store}=setup(),c=claim(devices);devices.approve('alice',c.deviceId,c.confirmationCode);advance(30*24*60*60_000);
 expect(()=>devices.authenticate(c.deviceId,c.input.deviceToken)).toThrow();
 const other=claim(devices);devices.approve('alice',other.deviceId,other.confirmationCode);devices.invalidateRestoredCredentials();
 expect(()=>devices.authenticate(other.deviceId,other.input.deviceToken)).toThrow();expect(store.all('run')).toHaveLength(0);
});
it('rejects extra authority fields, reused device credentials and unlimited active devices',()=>{
 const {devices}=setup(),c=claim(devices);devices.approve('alice',c.deviceId,c.confirmationCode);
 const p=devices.begin('bob');expect(()=>devices.claim({...c.input,pairingToken:p.pairingToken})).toThrow('独立凭证');
 expect(()=>devices.claim({...c.input,pairingToken:p.pairingToken,ownerId:'alice'})).toThrow();
 for(let i=1;i<10;i++){const d=claim(devices);devices.approve('alice',d.deviceId,d.confirmationCode);}
 expect(()=>devices.begin('alice')).toThrow('10台');
});
