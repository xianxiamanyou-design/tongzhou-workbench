import {afterEach, expect, it} from 'vitest';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {runNativeDeviceConnect} from '../scripts/device-connect-native.js';
import {deviceConnectFinishAttemptFilename} from '../apps/worker/src/device-onboarding.js';
import {connectResumeContextSchema,nativeDeviceConnectFrameSchema,type ConnectInstallation} from '../packages/contracts/src/connection-onboarding.js';

const roots:string[]=[];
// These complete workflows perform many real NTFS/PowerShell audits.
// Bound the synthetic test only; transport and production deadlines stay fixed.
const repeatedAclWorkflowTimeout=process.platform==='win32'?90_000:20_000;
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'tongzhou-auto-registration-')));chmodSync(root,0o700);roots.push(root);
 const storage=join(root,'私有 中文 安装','executor'),directory=join(storage,'executor-device'),ticketPath=join(root,'本人接入票.json');
 const now=Date.now(),deviceId=randomUUID(),connectionId=randomUUID(),origin='https://synthetic.invalid';
 const installation:ConnectInstallation={releaseId:'synthetic-preview.6',version:'0.3.0-preview.6',target:'darwin-arm64',sourceHash:'b'.repeat(64),activationId:randomUUID()};
 const expectedContext={serviceOrigin:origin,agent:'codex' as const,installation};
 const ticket={version:1,agent:'codex',name:'本人 Codex',serviceOrigin:origin,pairingId:randomUUID(),pairingToken:'a'.repeat(64),expiresAt:new Date(now+300_000).toISOString()};
 writeFileSync(ticketPath,JSON.stringify(ticket),{mode:0o644});
 let approved=false,revoked=false,failRegistration=false,failMetadata=false,archived=false;
 let blockRegistration:(()=>Promise<void>)|undefined;
 const traffic:Array<{path:string;method:string}>=[];
 const transport:typeof fetch=async(input,init)=>{
  const url=new URL(String(input));expect(url.origin).toBe(origin);
  const path=url.pathname,method=init?.method??'GET';traffic.push({path,method});
  let body:unknown;
  if(path==='/executor/v1/claim')body={deviceId,confirmationCode:'A1B2C3D4',state:'awaiting_approval'};
  else if(path.endsWith('/onboarding-status'))body={deviceId,state:revoked?'revoked':approved?'active':'awaiting_approval',canConfirm:!approved&&!revoked,expiresAt:ticket.expiresAt};
  else if(path===`/executor/v1/devices/${deviceId}`){
   if(!approved||revoked)return new Response('synthetic denied',{status:401});
   body={deviceId,ownerId:'synthetic-owner',lastSequence:0,expiresAt:new Date(now+86_400_000).toISOString(),executionAuthorized:false};
  }else if(path.endsWith('/connections')){
   if(!approved||revoked)return new Response('synthetic denied',{status:401});
   await blockRegistration?.();
   if(failRegistration)throw Error('SYNTHETIC_RAW_ERROR_SHOULD_NOT_ESCAPE');
   const request=JSON.parse(String(init?.body));expect(request.agent).toBe('codex');expect(request.name).toBe(ticket.name);
   body={deviceId,connectionId,localConnectionId:request.localConnectionId,configVersion:1,executionAuthorized:false};
  }else if(path===`/executor/v1/devices/${deviceId}/connections/${connectionId}`){
   if(failMetadata)throw Error('SYNTHETIC_RAW_METADATA_ERROR');
   body={connectionId,configVersion:1,agent:'codex',state:archived?'archived':'disabled',inspection:null};
  }else throw Error('unexpected synthetic endpoint');
  return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
 };
 const options={transport,clock:()=>now,platform:'darwin' as const,arch:'arm64',installation};
 const command=(kind:'connect-join'|'connect-status'|'connect-finish',automatic=false)=>runNativeDeviceConnect(kind,storage,kind==='connect-join'?ticketPath:undefined,
  {...options,...(automatic?{expectedContext}:{})});
 return {root,storage,directory,ticketPath,ticket,installation,expectedContext,options,traffic,command,
  approve:()=>{approved=true;},revoke:()=>{revoked=true;},failRegistration:()=>{failRegistration=true;},failMetadata:(value:boolean)=>{failMetadata=value;},archive:()=>{archived=true;},
  blockRegistration:(block:()=>Promise<void>)=>{blockRegistration=block;},
  posts:()=>traffic.filter(x=>x.method==='POST'&&x.path.endsWith('/connections')).length,
  clear:()=>{traffic.length=0;}};
}
function expectNoExecution(f:ReturnType<typeof fixture>){
 expect(f.traffic.every(x=>!/(?:task|grant|inspection|heartbeat|lease)/.test(x.path))).toBe(true);
}

it('binds single claim to the expected origin, Agent and exact installation, then observes actual owner approval without a second phrase',async()=>{
 const f=fixture();
 const joined=await f.command('connect-join',true);
 expect(joined).toMatchObject({stage:'awaiting_confirmation',registrationIntent:f.expectedContext,installation:f.installation,canAutoFinish:false,confirmationCode:'A1B2C3D4'});
 expect(await f.command('connect-finish',true)).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_FINISH'});
 expect(f.posts()).toBe(0);expect(existsSync(join(f.directory,deviceConnectFinishAttemptFilename))).toBe(false);
 f.approve();
 const confirmed=await f.command('connect-status');
 expect(confirmed).toMatchObject({stage:'confirmed',exitCode:0,canAutoFinish:true,registrationIntent:f.expectedContext,installation:f.installation});
 expect(f.posts()).toBe(0);expect(confirmed.confirmationCode).toBeUndefined();
 expect(await f.command('connect-finish',true)).toMatchObject({stage:'registered',canAutoFinish:false});
 expect(f.posts()).toBe(1);expect(existsSync(join(f.directory,deviceConnectFinishAttemptFilename))).toBe(false);
 expect(await f.command('connect-status')).toMatchObject({stage:'registered',registrationIntent:f.expectedContext,canAutoFinish:false});
 expect(await f.command('connect-finish',true)).toMatchObject({stage:'registered'});
 expect(f.posts()).toBe(1);expect(f.traffic.filter(x=>x.path==='/executor/v1/claim')).toHaveLength(1);
 const identity=JSON.parse(readFileSync(join(f.directory,'device-identity.json'),'utf8'));
 for(const frame of [joined,confirmed]){const safe=JSON.stringify(frame);expect(safe).not.toContain(identity.deviceToken);expect(safe).not.toContain(f.ticket.pairingToken);expect(safe).not.toContain(f.root);}
 expectNoExecution(f);
},repeatedAclWorkflowTimeout);

it.each(['serviceOrigin','agent','releaseId','version','target','sourceHash','activationId'] as const)('rejects automatic expected-context drift before any credential request: %s',async field=>{
 const f=fixture();await f.command('connect-join',true);f.approve();f.clear();
 const identity=readFileSync(join(f.directory,'device-identity.json'));
 const expected=structuredClone(f.expectedContext);
 if(field==='serviceOrigin')expected.serviceOrigin='https://other.invalid';
 else if(field==='agent')(expected as {agent:string}).agent='hermes';
 else (expected.installation as Record<string,string>)[field]=field==='activationId'?randomUUID():field==='sourceHash'?'c'.repeat(64):field==='target'?'darwin-x64':field==='version'?'0.3.0-preview.7':'another-release';
 const result=await runNativeDeviceConnect('connect-finish',f.storage,undefined,{...f.options,expectedContext:expected});
 expect(result).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_CONTEXT',exitCode:1});
 expect(f.traffic).toEqual([]);expect(f.posts()).toBe(0);expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(identity);
 expect(existsSync(join(f.directory,deviceConnectFinishAttemptFilename))).toBe(false);
});

it.each(['serviceOrigin','agent'] as const)('does not claim a ticket for another selected context: %s',async field=>{
 const f=fixture();writeFileSync(f.ticketPath,JSON.stringify({...f.ticket,[field]:field==='agent'?'hermes':'https://other.invalid'}));
 expect(await f.command('connect-join',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_CONTEXT',exitCode:1});
 expect(f.traffic).toEqual([]);expect(existsSync(join(f.directory,'device-identity.json'))).toBe(false);
 expect(existsSync(join(f.directory,'device-connect-attempt.json'))).toBe(false);
});

it('rejects an installation target that differs from the actual device contract before claiming',async()=>{
 const f=fixture(),installation={...f.installation,target:'win32-x64' as const};
 expect(await runNativeDeviceConnect('connect-join',f.storage,f.ticketPath,{...f.options,installation,expectedContext:{...f.expectedContext,installation}}))
  .toMatchObject({diagnosticCode:'TZ_CONNECT_CONTEXT',exitCode:1});
 expect(f.traffic).toEqual([]);expect(existsSync(join(f.directory,'device-identity.json'))).toBe(false);
 expect(existsSync(join(f.directory,'device-connect-attempt.json'))).toBe(false);
});

it('treats an orphaned registration marker as an unresolved result instead of allowing a new claim',async()=>{
 const f=fixture();mkdirSync(f.directory,{recursive:true,mode:0o700});
 const marker=join(f.directory,deviceConnectFinishAttemptFilename),bytes=JSON.stringify({version:1,pid:process.pid,createdAt:new Date().toISOString()});
 writeFileSync(marker,bytes,{mode:0o600});
 expect(await f.command('connect-status')).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_STATUS'});
 expect(await f.command('connect-join',true)).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_PENDING'});
 expect(f.traffic).toEqual([]);expect(existsSync(join(f.directory,'device-identity.json'))).toBe(false);expect(readFileSync(marker,'utf8')).toBe(bytes);
});

it('does not automatically finish when an interrupted claim left its attempt marker after saving identity',async()=>{
 const f=fixture();await f.command('connect-join',true);f.approve();
 const marker=join(f.directory,'device-connect-attempt.json'),bytes=JSON.stringify({version:1,pairingId:f.ticket.pairingId,pid:process.pid,createdAt:new Date().toISOString()});
 writeFileSync(marker,bytes,{mode:0o600});
 expect(await f.command('connect-status')).toMatchObject({stage:'confirmed',canAutoFinish:false,diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING'});
 f.clear();expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING',exitCode:1});
 expect(f.traffic).toEqual([]);expect(f.posts()).toBe(0);expect(readFileSync(marker,'utf8')).toBe(bytes);
 expect(existsSync(join(f.directory,deviceConnectFinishAttemptFilename))).toBe(false);
});

it('explains installation replacement and old cacheless intent while preserving the original manual finish',async()=>{
 const f=fixture();await f.command('connect-join',true);f.approve();
 const changed={...f.options,installation:{...f.installation,activationId:randomUUID()}};
 expect(await runNativeDeviceConnect('connect-status',f.storage,undefined,changed)).toMatchObject({stage:'confirmed',canAutoFinish:false,diagnosticCode:'TZ_CONNECT_CONTEXT'});
 f.clear();expect(await runNativeDeviceConnect('connect-finish',f.storage,undefined,{...changed,expectedContext:{...f.expectedContext,installation:changed.installation}})).toMatchObject({diagnosticCode:'TZ_CONNECT_CONTEXT'});
 expect(f.traffic).toEqual([]);
 const path=join(f.directory,'device-connect-intent.json'),intent=JSON.parse(readFileSync(path,'utf8'));delete intent.installation;writeFileSync(path,JSON.stringify(intent));
 expect(await f.command('connect-status')).toMatchObject({stage:'confirmed',canAutoFinish:false,diagnosticCode:'TZ_CONNECT_MANUAL_REQUIRED'});
 f.clear();expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_CONTEXT'});expect(f.traffic).toEqual([]);
 expect(await f.command('connect-finish')).toMatchObject({stage:'registered'});expect(f.posts()).toBe(1);expectNoExecution(f);
});

it('keeps an ambiguous registration blocked and never repeats its POST or claim',async()=>{
 const f=fixture();await f.command('connect-join',true);f.approve();f.failRegistration();
 const before=readFileSync(join(f.directory,'device-identity.json'));
 const failed=await f.command('connect-finish',true);
 expect(failed).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING',exitCode:1});
 expect(JSON.stringify(failed)).not.toContain('SYNTHETIC_RAW_ERROR');expect(f.posts()).toBe(1);
 expect(existsSync(join(f.directory,deviceConnectFinishAttemptFilename))).toBe(true);
 expect(await f.command('connect-status')).toMatchObject({stage:'confirmed',canAutoFinish:false,diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING'});
 expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING'});
 expect(await f.command('connect-finish')).toMatchObject({diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING'});
 expect(await f.command('connect-join',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_EXISTING'});
 expect(f.posts()).toBe(1);expect(f.traffic.filter(x=>x.path==='/executor/v1/claim')).toHaveLength(1);expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(before);expectNoExecution(f);
},repeatedAclWorkflowTimeout);

it('recovers only by read-only exact receipt metadata after a successful registration reply but lost final metadata',async()=>{
 const f=fixture();await f.command('connect-join',true);f.approve();f.failMetadata(true);
 expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING'});expect(f.posts()).toBe(1);
 expect(await f.command('connect-status')).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_STATUS'});
 expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_STATUS'});expect(f.posts()).toBe(1);
 expect(await f.command('connect-finish')).toMatchObject({diagnosticCode:'TZ_CONNECT_STATUS'});expect(f.posts()).toBe(1);
 f.failMetadata(false);f.clear();
 expect(await f.command('connect-status')).toMatchObject({stage:'registered',registrationIntent:f.expectedContext,canAutoFinish:false});
 expect(await f.command('connect-finish',true)).toMatchObject({stage:'registered'});expect(f.posts()).toBe(0);expect(f.traffic.every(x=>x.method==='GET')).toBe(true);expectNoExecution(f);
 expect(await f.command('connect-finish')).toMatchObject({stage:'registered'});expect(f.posts()).toBe(0);expect(f.traffic.every(x=>x.method==='GET')).toBe(true);
 f.archive();expect(await f.command('connect-status')).toMatchObject({stage:'confirmed',diagnosticCode:'TZ_CONNECT_MANUAL_REQUIRED',canAutoFinish:false});
 expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_MANUAL_REQUIRED'});expect(f.posts()).toBe(0);
},repeatedAclWorkflowTimeout);

it('an exclusive automatic marker prevents concurrent registration even when both calls initially read a confirmed identity',async()=>{
 const f=fixture();await f.command('connect-join',true);f.approve();
 let release!:()=>void,arrived!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{arrived=resolve;});
 f.blockRegistration(async()=>{arrived();await held;});
 const first=f.command('connect-finish',true);await entered;
 try{expect(await f.command('connect-finish',true)).toMatchObject({diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING'});expect(f.posts()).toBe(1);}
 finally{release();}
 expect(await first).toMatchObject({stage:'registered'});expect(f.posts()).toBe(1);expectNoExecution(f);
});

it('revocation between a safe status and finish still prevents registration and never authorizes execution',async()=>{
 const f=fixture();await f.command('connect-join',true);f.approve();
 expect(await f.command('connect-status')).toMatchObject({canAutoFinish:true});f.revoke();
 expect(await f.command('connect-finish',true)).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_FINISH'});
 expect(await f.command('connect-status')).toMatchObject({stage:'revoked'});expect(f.posts()).toBe(0);expect(existsSync(join(f.directory,deviceConnectFinishAttemptFilename))).toBe(false);expectNoExecution(f);
});

it('context and safe-frame schemas refuse secrets, arbitrary runtime paths and unconfirmed automatic claims',()=>{
 const f=fixture();expect(connectResumeContextSchema.parse(f.expectedContext)).toEqual(f.expectedContext);
 for(const patch of [{token:'a'.repeat(64)},{installation:{...f.installation,path:'/arbitrary/executable'}},{serviceOrigin:'https://synthetic.invalid/?key=secret'}])
  expect(()=>connectResumeContextSchema.parse({...f.expectedContext,...patch})).toThrow();
 const valid={state:'connect',stage:'confirmed',message:'本人网页已确认',exitCode:0,installation:f.installation,registrationIntent:f.expectedContext,canAutoFinish:true};
 expect(nativeDeviceConnectFrameSchema.parse(valid)).toEqual(valid);
 for(const patch of [{stage:'awaiting_confirmation'},{registrationIntent:{serviceOrigin:f.expectedContext.serviceOrigin,agent:'codex'}},{installation:{...f.installation,sourceHash:'c'.repeat(64)}},{exitCode:1}])
  expect(()=>nativeDeviceConnectFrameSchema.parse({...valid,...patch})).toThrow();
});
