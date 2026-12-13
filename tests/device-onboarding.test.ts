import {it,expect,vi,afterEach} from 'vitest';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {chmodSync,linkSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {DeviceCredentialFile} from '../apps/worker/src/device-credentials.js';
import {assertDevicePrivateDirectory,assertDevicePrivateFile,ensureDevicePrivateDirectory} from '../apps/worker/src/device-private-storage.js';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from '../apps/worker/src/windows-powershell.js';
import {deviceConfirmationFilename,saveDeviceConfirmationReceipt} from '../apps/worker/src/device-confirmation-cache.js';
import {deviceOnboardingDiagnostic,finishDeviceConnect,joinDeviceFromTicket,readDeviceConnectTicket,reconcileDeviceConnectAttempt,
 deviceConnectStatus,inspectDeviceConnectRecovery,reconcileUnregisteredDeviceConnect,validateWindowsConnectTicketFile,windowsConnectTicketFileProgram} from '../apps/worker/src/device-onboarding.js';
const renameControl=vi.hoisted(()=>({failIdentity:false}));
vi.mock('node:fs',async importActual=>{
 const actual=await importActual<typeof import('node:fs')>();
 return {...actual,renameSync:(from:Parameters<typeof actual.renameSync>[0],to:Parameters<typeof actual.renameSync>[1])=>{
  if(renameControl.failIdentity&&String(from).endsWith('device-identity.json'))throw Error('synthetic rename failure');
  return actual.renameSync(from,to);
 }};
});
afterEach(()=>{renameControl.failIdentity=false;});

const now=Date.parse('2026-09-30T00:00:00Z');
// These assertions audit real NTFS ACLs on Windows; stat.mode is POSIX-only.
function expectPrivateFile(path:string){expect(()=>assertDevicePrivateFile(path,statSync(path),4096)).not.toThrow();}
// Only the selected disposable fixture file changes. Restore its exact original
// ACL, rather than treating chmod as an NTFS privacy change or weakening audits.
const fixtureFileAclProgram=String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($request.operation -eq 'expose') {
 $acl = [System.IO.File]::GetAccessControl([string]$request.path)
 $original = $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)
 $sid = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')
 $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'Modify','Allow')
 $acl.AddAccessRule($rule)
 [System.IO.File]::SetAccessControl([string]$request.path,$acl)
 $actual = [System.IO.File]::GetAccessControl([string]$request.path)
 $broad = @($actual.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object {
  $_.IdentityReference.Value -eq 'S-1-1-0' -and $_.AccessControlType -eq 'Allow' -and
  (($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::Modify) -eq [System.Security.AccessControl.FileSystemRights]::Modify)
 })
 if ($broad.Count -ne 1) { throw 'fixture ACL mutation did not take effect' }
 @{sddl=$original} | ConvertTo-Json -Compress
} elseif ($request.operation -eq 'restore') {
 $acl = [System.IO.File]::GetAccessControl([string]$request.path)
 $acl.SetSecurityDescriptorSddlForm([string]$request.sddl,[System.Security.AccessControl.AccessControlSections]::Access)
 [System.IO.File]::SetAccessControl([string]$request.path,$acl)
 [Console]::Out.WriteLine('{}')
} else { throw 'unknown fixture operation' }
`;
function fixtureFileAcl(request:{path:string;operation:'expose'|'restore';sddl?:string}){
 const {binary,env}=windowsPowerShell51Context();
 const result=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',fixtureFileAclProgram],
  {env,input:JSON.stringify(request),encoding:'utf8',timeout:10000,maxBuffer:8192,windowsHide:true});
 if(result.error||result.status!==0)throw Error('Disposable NTFS fixture ACL operation failed');
 return JSON.parse(result.stdout.replace(/^\uFEFF/,'')) as {sddl?:string};
}
function exposeFixtureFile(path:string){
 if(process.platform!=='win32'){
  const mode=statSync(path).mode&0o777;chmodSync(path,0o644);return()=>chmodSync(path,mode);
 }
 const {sddl}=fixtureFileAcl({path,operation:'expose'});
 if(typeof sddl!=='string'||!sddl)throw Error('Disposable NTFS fixture original ACL missing');
 return()=>{fixtureFileAcl({path,operation:'restore',sddl});};
}
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'tongzhou-onboarding-'))),directory=join(root,'private'),path=join(root,'接入票 空格.json');
 const ticket={version:1,serviceOrigin:'https://example.invalid',pairingId:randomUUID(),pairingToken:'a'.repeat(64),expiresAt:new Date(now+300_000).toISOString(),agent:'codex',name:'本人Codex'};
 const save=(value:unknown=ticket)=>writeFileSync(path,typeof value==='string'?value:JSON.stringify(value),{mode:0o644});save();
 return {root,directory,path,ticket,save,close:()=>rmSync(root,{recursive:true,force:true})};
}
function transportFixture(){
 const deviceId=randomUUID(),connectionId=randomUUID(),paths:string[]=[],bodies:Record<string,any>[]=[];let approved=true,state='disabled';
 let onboarding:unknown={deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:new Date(now-1000).toISOString()};
 const transport:typeof fetch=async(input,init)=>{
  const path=new URL(String(input)).pathname;paths.push(path);
  expect(init?.redirect).toBe('error');expect(init?.credentials).toBe('omit');
  if(init?.body)bodies.push(JSON.parse(String(init.body)));
  let value:unknown;
  if(path==='/executor/v1/claim')value={deviceId,confirmationCode:'A1B2C3D4',state:'awaiting_approval'};
  else if(path===`/executor/v1/devices/${deviceId}/onboarding-status`)value=onboarding;
  else if(path===`/executor/v1/devices/${deviceId}`){
   if(!approved)return new Response('rejected',{status:401});
   value={deviceId,ownerId:'test-owner',lastSequence:0,expiresAt:new Date(now+86400000).toISOString(),executionAuthorized:false};
  }else if(path===`/executor/v1/devices/${deviceId}/connections`)value={deviceId,connectionId,localConnectionId:bodies.at(-1)!.localConnectionId,configVersion:1,executionAuthorized:false};
  else if(path===`/executor/v1/devices/${deviceId}/connections/${connectionId}`)value={connectionId,configVersion:1,agent:'codex',state,inspection:null};
  else throw Error('Unexpected endpoint: '+path);
  return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
 };
 return {deviceId,connectionId,paths,bodies,transport,setApproved:(value:boolean)=>{approved=value;},setState:(value:string)=>{state=value;},setOnboarding:(value:unknown)=>{onboarding=value;}};
}
const options=(transport:typeof fetch)=>({transport,clock:()=>now,platform:'darwin' as const,arch:'arm64'});

it('imports an ordinary downloaded ticket without TTY and privately binds the fixed intent without a token',async()=>{
 const f=fixture(),http=transportFixture();try{
  expect(readDeviceConnectTicket(f.path,()=>now)).toEqual(f.ticket);
  expect(await joinDeviceFromTicket(f.path,f.directory,options(http.transport))).toEqual({confirmationCode:'A1B2C3D4'});
  expect(http.paths).toEqual(['/executor/v1/claim']);
  expect(http.bodies[0]).toMatchObject({pairingToken:f.ticket.pairingToken,name:f.ticket.name,platform:'darwin',arch:'arm64'});
  expect(http.bodies[0].deviceToken).toMatch(/^[a-f0-9]{64}$/);expect(http.bodies[0].deviceToken).not.toBe(f.ticket.pairingToken);
  const identity=new DeviceCredentialFile(f.directory).load(),intentText=readFileSync(join(f.directory,'device-connect-intent.json'),'utf8');
  expect(JSON.parse(intentText)).toEqual({version:1,origin:f.ticket.serviceOrigin,deviceId:http.deviceId,pairingId:f.ticket.pairingId,agent:'codex',name:f.ticket.name});
  expect(intentText).not.toContain(f.ticket.pairingToken);expect(intentText).not.toContain(identity.deviceToken);
  expect(()=>assertDevicePrivateDirectory(f.directory)).not.toThrow();
  for(const file of ['device-identity.json','device-connect-intent.json'])expectPrivateFile(join(f.directory,file));
  expect(readdirSync(f.directory)).not.toContain('device-connect-attempt.json');
 }finally{f.close();}
});

it('rejects altered, expired, unbounded or malformed tickets before making any request',async()=>{
 const f=fixture();let calls=0;const transport:typeof fetch=async()=>{calls++;throw Error('unexpected');};
 try{
  const invalid=[{},'{broken',JSON.stringify({...f.ticket,version:2}),{...f.ticket,extra:'secret'},
   {...f.ticket,expiresAt:new Date(now).toISOString()},{...f.ticket,expiresAt:new Date(now+360_001).toISOString()},
   {...f.ticket,pairingToken:'wrong'},{...f.ticket,pairingId:'wrong'},{...f.ticket,name:'bad\nname'},
   ...['http://192.168.1.2:4317','https://user:password@example.invalid','https://example.invalid/path','https://example.invalid?token=secret','https://example.invalid/#fragment'].map(serviceOrigin=>({...f.ticket,serviceOrigin}))];
  for(const value of invalid){f.save(value);await expect(joinDeviceFromTicket(f.path,f.directory,options(transport))).rejects.toThrow('接入票未通过');}
  expect(calls).toBe(0);expect(readdirSync(f.directory)).toEqual([]);
 }finally{f.close();}
});

it('bounds ticket reads and refuses directories, relative paths, hardlinks and symlink ancestors',()=>{
 const f=fixture();try{
  expect(()=>readDeviceConnectTicket('relative.json',()=>now)).toThrow('接入票未通过');
  expect(()=>readDeviceConnectTicket(f.root,()=>now)).toThrow('接入票未通过');
  f.save('x'.repeat(16385));expect(()=>readDeviceConnectTicket(f.path,()=>now)).toThrow('接入票未通过');f.save();
  const link=join(f.root,'file-link.json');symlinkSync(f.path,link);expect(()=>readDeviceConnectTicket(link,()=>now)).toThrow('接入票未通过');
  const hardlink=join(f.root,'hardlink.json');linkSync(f.path,hardlink);expect(()=>readDeviceConnectTicket(f.path,()=>now)).toThrow('接入票未通过');
  const ordinary=join(f.root,'ordinary');mkdirSync(ordinary);writeFileSync(join(ordinary,'ticket.json'),JSON.stringify(f.ticket));
  symlinkSync(ordinary,join(f.root,'directory-link'));expect(()=>readDeviceConnectTicket(join(f.root,'directory-link','ticket.json'),()=>now)).toThrow('接入票未通过');
  expect(windowsConnectTicketFileProgram).toContain('ReparsePoint');expect(windowsConnectTicketFileProgram).toContain('[Console]::In.ReadToEnd()');
  expect(windowsConnectTicketFileProgram).not.toMatch(/Set-Acl|Get-Acl|ExecutionPolicy|Invoke-Expression/);
  expect(validateWindowsConnectTicketFile({ordinary:true,reparse:false})).toEqual({ordinary:true,reparse:false});
  for(const value of [{ordinary:false,reparse:false},{ordinary:true,reparse:true},{ordinary:true,reparse:false,path:'sensitive'}])expect(()=>validateWindowsConnectTicketFile(value)).toThrow();
 }finally{f.close();}
});

it('refuses unsupported systems and Windows products without claiming or reading Agent accounts',async()=>{
 const f=fixture();let calls=0;const transport:typeof fetch=async()=>{calls++;throw Error('unexpected');};try{
  await expect(joinDeviceFromTicket(f.path,f.directory,{...options(transport),platform:'linux'})).rejects.toThrow('暂不支持');
  await expect(joinDeviceFromTicket(f.path,f.directory,{...options(transport),arch:'ia32'})).rejects.toThrow('暂不支持');
  f.save({...f.ticket,agent:'hermes'});
  await expect(joinDeviceFromTicket(f.path,f.directory,{...options(transport),platform:'win32'})).rejects.toThrow('暂不支持');
  expect(calls).toBe(0);expect(readdirSync(f.directory)).toEqual([]);
 }finally{f.close();}
});

it('never overwrites an existing identity or follows an identity symlink to repeat a claim',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));const before=readFileSync(join(f.directory,'device-identity.json'));
  await expect(joinDeviceFromTicket(f.path,f.directory,options(http.transport))).rejects.toThrow('已有设备身份');
  expect(http.paths).toEqual(['/executor/v1/claim']);expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(before);
  const other=ensureDevicePrivateDirectory(join(f.root,'other'));symlinkSync(join(f.root,'missing'),join(other,'device-identity.json'));
  await expect(joinDeviceFromTicket(f.path,other,options(http.transport))).rejects.toThrow('已有设备身份');expect(http.paths).toHaveLength(1);
 }finally{f.close();}
});

it('a concurrent join cannot claim twice, and an ambiguous failure stays blocked until human reconciliation',async()=>{
 const f=fixture(),http=transportFixture();try{
  let release!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve;});
  const transport:typeof fetch=async(input,init)=>{await waiting;return http.transport(input,init);};
  const first=joinDeviceFromTicket(f.path,f.directory,options(transport));
  await expect(joinDeviceFromTicket(f.path,f.directory,options(transport))).rejects.toThrow('上次接入结果尚未核实');
  release();await first;expect(http.paths).toEqual(['/executor/v1/claim']);
 }finally{f.close();}
 const failed=fixture();let calls=0;const failing:typeof fetch=async()=>{calls++;throw Error('raw ticket token '+failed.ticket.pairingToken+' '+failed.path);};try{
  let error:unknown;try{await joinDeviceFromTicket(failed.path,failed.directory,options(failing));}catch(caught){error=caught;}
  expect(deviceOnboardingDiagnostic(error,'join')).not.toContain(failed.ticket.pairingToken);expect(deviceOnboardingDiagnostic(error,'join')).not.toContain(failed.path);
  await expect(joinDeviceFromTicket(failed.path,failed.directory,options(failing))).rejects.toThrow('上次接入结果尚未核实');expect(calls).toBe(1);
  expect(()=>reconcileDeviceConnectAttempt(failed.directory,false,()=>false)).toThrow('尚未核实');
  expect(()=>reconcileDeviceConnectAttempt(failed.directory,true,()=>true)).toThrow('尚未核实');
  reconcileDeviceConnectAttempt(failed.directory,true,()=>false);
  const archived=readdirSync(failed.directory);expect(archived).toHaveLength(1);expect(archived[0]).toMatch(/^device-connect-attempt.json.reconciled-/);
  expectPrivateFile(join(failed.directory,archived[0]));
  failed.save({...failed.ticket,pairingId:randomUUID(),pairingToken:'b'.repeat(64)});
  await joinDeviceFromTicket(failed.path,failed.directory,options(transportFixture().transport));
  expect(calls).toBe(1);
 }finally{failed.close();}
});

it('finish requires server approval and only registers the locally bound intent with stable identity',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;http.setApproved(false);
  await expect(finishDeviceConnect(f.directory,options(http.transport))).rejects.toThrow('请人类先在网页确认');
  expect(http.paths).toEqual([`/executor/v1/devices/${http.deviceId}`]);expect(readdirSync(f.directory)).not.toContain('connection-codex.json');
  http.setApproved(true);http.paths.length=0;
  expect(await finishDeviceConnect(f.directory,options(http.transport))).toEqual({state:'disabled'});
  expect(http.paths).toEqual([`/executor/v1/devices/${http.deviceId}`,`/executor/v1/devices/${http.deviceId}/connections`,`/executor/v1/devices/${http.deviceId}/connections/${http.connectionId}`]);
  const first=http.bodies.at(-1)!;expect(first).toMatchObject({agent:f.ticket.agent,name:f.ticket.name});
  http.setState('enabled');expect(await finishDeviceConnect(f.directory,options(http.transport))).toEqual({state:'enabled'});
  expect(http.bodies.at(-1)).toEqual(first);
  expect(http.paths.some(path=>/inspection|grant|task|heartbeat/.test(path))).toBe(false);
 }finally{f.close();}
});

it('rejects changed identity intent and unsafe intent permissions before contacting the service',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;
  const path=join(f.directory,'device-connect-intent.json'),original=JSON.parse(readFileSync(path,'utf8'));
  for(const patch of [{origin:'https://different.invalid'},{deviceId:randomUUID()},{extra:'unexpected'}]){
   writeFileSync(path,JSON.stringify({...original,...patch}));await expect(finishDeviceConnect(f.directory,options(http.transport))).rejects.toThrow('连接登记未完成');
  }
  writeFileSync(path,JSON.stringify(original));const restore=exposeFixtureFile(path);
  try{await expect(finishDeviceConnect(f.directory,options(http.transport))).rejects.toThrow('连接登记未完成');expect(http.paths).toEqual([]);}
  finally{restore();}
  expectPrivateFile(path);
  expect(()=>reconcileDeviceConnectAttempt(f.directory,true,()=>false)).toThrow('已确认、已撤销身份');
 }finally{f.close();}
});

it('onboarding status is strict, device-bound and only a read-only recovery hint',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;http.setApproved(false);
  const valid={deviceId:http.deviceId,state:'awaiting_approval',canConfirm:true,expiresAt:new Date(now+1000).toISOString()};http.setOnboarding(valid);
  expect(await deviceConnectStatus(f.directory,options(http.transport))).toEqual(valid);
  await expect(finishDeviceConnect(f.directory,options(http.transport))).rejects.toThrow('请人类先在网页确认');
  expect(http.paths).toEqual([`/executor/v1/devices/${http.deviceId}/onboarding-status`,`/executor/v1/devices/${http.deviceId}`]);
  for(const raw of [{...valid,deviceId:randomUUID()},{...valid,state:'unknown'},{...valid,state:'active'},{...valid,expiresAt:'wrong'},{...valid,deviceToken:'SECRET'},{...valid,canConfirm:'true'}]){
   http.setOnboarding(raw);await expect(deviceConnectStatus(f.directory,options(http.transport))).rejects.toThrow('接入状态无法核实');
  }
  expect(readdirSync(f.directory)).toEqual(['device-connect-intent.json','device-identity.json']);
 }finally{f.close();}
});

it.each([{reason:'expired',expiresAt:new Date(now-1000).toISOString()},{reason:'canceled',expiresAt:new Date(now+100000).toISOString()}])(
 'only human confirmation can archive an unused $reason pending identity, preserving private records',async({expiresAt})=>{
  const f=fixture(),http=transportFixture();try{
   await joinDeviceFromTicket(f.path,f.directory,options(http.transport));
   http.setOnboarding({deviceId:http.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt});http.paths.length=0;
   const identity=readFileSync(join(f.directory,'device-identity.json')),intent=readFileSync(join(f.directory,'device-connect-intent.json'));
   expect(await inspectDeviceConnectRecovery(f.directory,options(http.transport))).toEqual({canArchive:true});
   await expect(reconcileUnregisteredDeviceConnect(f.directory,false,options(http.transport))).rejects.toThrow('不能通过接入恢复');
   expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(identity);
   await reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport));
   const archived=readdirSync(f.directory);expect(archived).toHaveLength(2);
   const identityName=archived.find(name=>name.startsWith('device-identity.json.reconciled-'))!,intentName=archived.find(name=>name.startsWith('device-connect-intent.json.reconciled-'))!;
   expect(readFileSync(join(f.directory,identityName))).toEqual(identity);expect(readFileSync(join(f.directory,intentName))).toEqual(intent);
   for(const name of archived)expectPrivateFile(join(f.directory,name));
   expect(http.paths.every(path=>path.endsWith('/onboarding-status'))).toBe(true);
   const second=transportFixture();f.save({...f.ticket,pairingId:randomUUID(),pairingToken:'c'.repeat(64)});
   await joinDeviceFromTicket(f.path,f.directory,options(second.transport));
   expect(second.paths).toEqual(['/executor/v1/claim']);expect(readdirSync(f.directory)).toHaveLength(4);
  }finally{f.close();}
});

it('live pending, active, revoked and unverifiable identities are never archived',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));const identity=readFileSync(join(f.directory,'device-identity.json'));
  for(const stage of [{state:'awaiting_approval',canConfirm:true},{state:'active',canConfirm:false},{state:'revoked',canConfirm:false}]){
   http.setOnboarding({deviceId:http.deviceId,...stage,expiresAt:new Date(now-1000).toISOString()});
   await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport))).rejects.toThrow('不能通过接入恢复');
   expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(identity);
  }
  const offline:typeof fetch=async()=>{throw Error('raw private path '+f.directory+' token '+f.ticket.pairingToken);};
  let error:unknown;try{await reconcileUnregisteredDeviceConnect(f.directory,true,options(offline));}catch(caught){error=caught;}
  const message=deviceOnboardingDiagnostic(error,'connect-reconcile');expect(message).not.toContain(f.directory);expect(message).not.toContain(f.ticket.pairingToken);
  expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(identity);expect(readdirSync(f.directory)).toHaveLength(2);
 }finally{f.close();}
});

it('human recovery archives the bound confirmation cache with identity under one suffix and validates it for later recovery',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));
  saveDeviceConfirmationReceipt(f.directory,new DeviceCredentialFile(f.directory).load(),f.ticket.expiresAt,'A1B2C3D4');
  http.setOnboarding({deviceId:http.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:f.ticket.expiresAt});
  const before=new Map(readdirSync(f.directory).map(name=>[name,readFileSync(join(f.directory,name))]));
  await reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport));
  const archived=readdirSync(f.directory);expect(archived).toHaveLength(3);
  expect(new Set(archived.map(name=>name.split('.reconciled-')[1])).size).toBe(1);
  for(const name of archived)expect(readFileSync(join(f.directory,name))).toEqual(before.get(name.split('.reconciled-')[0]!));
  const second=transportFixture();f.save({...f.ticket,pairingId:randomUUID(),pairingToken:'c'.repeat(64)});
  await joinDeviceFromTicket(f.path,f.directory,options(second.transport));
  expect(await inspectDeviceConnectRecovery(f.directory,options(second.transport))).toEqual({canArchive:true});
  const oldCache=join(f.directory,archived.find(name=>name.startsWith(deviceConfirmationFilename))!);
  const invalid={...JSON.parse(readFileSync(oldCache,'utf8')),confirmationCode:'FFFFFFFF'};writeFileSync(oldCache,JSON.stringify(invalid));
  await expect(inspectDeviceConnectRecovery(f.directory,options(second.transport))).rejects.toThrow('不能通过接入恢复');
  expect(readdirSync(f.directory)).toHaveLength(5);
 }finally{f.close();}
},process.platform==='win32'?60000:20000);

it.each(['active','revoked','registered','confirmationCode','deviceId','expiresAt','extra','permissions','oversize','orphan'] as const)(
 'confirmation cache never enables unsafe recovery: %s',async(reason)=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));
  saveDeviceConfirmationReceipt(f.directory,new DeviceCredentialFile(f.directory).load(),f.ticket.expiresAt,'A1B2C3D4');
  const path=join(f.directory,deviceConfirmationFilename),cache=readFileSync(path),identity=readFileSync(join(f.directory,'device-identity.json'));
  http.setOnboarding({deviceId:http.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:f.ticket.expiresAt});
  if(reason==='active'||reason==='revoked')http.setOnboarding({deviceId:http.deviceId,state:reason,canConfirm:false,expiresAt:f.ticket.expiresAt});
  else if(reason==='registered')writeFileSync(join(f.directory,'connection-codex.json'),'unused registration marker',{mode:0o600});
  else if(reason==='orphan'){
   unlinkSync(join(f.directory,'device-identity.json'));
   expect(()=>reconcileDeviceConnectAttempt(f.directory,true,()=>false)).toThrow('尚未核实');expect(readFileSync(path)).toEqual(cache);return;
  }else if(reason==='oversize')writeFileSync(path,'x'.repeat(4097));
  else if(reason!=='permissions'){
   const patches={confirmationCode:'FFFFFFFF',deviceId:randomUUID(),expiresAt:new Date(now+1).toISOString(),extra:'unexpected'};
   writeFileSync(path,JSON.stringify({...JSON.parse(cache.toString()),[reason]:patches[reason]}));
  }
  const restore=reason==='permissions'?exposeFixtureFile(path):()=>{};
  try{await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport))).rejects.toThrow('不能通过接入恢复');}
  finally{restore();}
  expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(identity);
  expect(readdirSync(f.directory).some(name=>name.includes('.reconciled-'))).toBe(false);
  if(reason==='permissions'){expectPrivateFile(path);expect(readFileSync(path)).toEqual(cache);}
 }finally{f.close();}
});

it.each(['cache','active'] as const)('a changed %s during recovery is detected before renaming current metadata',async(change)=>{
  const f=fixture(),http=transportFixture();try{
   await joinDeviceFromTicket(f.path,f.directory,options(http.transport));
   saveDeviceConfirmationReceipt(f.directory,new DeviceCredentialFile(f.directory).load(),f.ticket.expiresAt,'A1B2C3D4');
   http.setOnboarding({deviceId:http.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:f.ticket.expiresAt});
   const identity=readFileSync(join(f.directory,'device-identity.json')),intent=readFileSync(join(f.directory,'device-connect-intent.json'));
   let checks=0;const transport:typeof fetch=async(input,init)=>{
    if(String(input).endsWith('/onboarding-status')&&++checks===2){
     if(change==='active')http.setOnboarding({deviceId:http.deviceId,state:'active',canConfirm:false,expiresAt:f.ticket.expiresAt});
     else{const path=join(f.directory,deviceConfirmationFilename);writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path,'utf8')),confirmationCode:'FFFFFFFF'}));}
    }
    return http.transport(input,init);
   };
   await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(transport))).rejects.toThrow('不能通过接入恢复');
   expect(readFileSync(join(f.directory,'device-identity.json'))).toEqual(identity);expect(readFileSync(join(f.directory,'device-connect-intent.json'))).toEqual(intent);
   expect(readdirSync(f.directory).some(name=>name.includes('.reconciled-'))).toBe(false);
  }finally{f.close();}
});

it('a metadata move failure restores both intent and confirmation cache and retains the current identity',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));
  saveDeviceConfirmationReceipt(f.directory,new DeviceCredentialFile(f.directory).load(),f.ticket.expiresAt,'A1B2C3D4');
  http.setOnboarding({deviceId:http.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:f.ticket.expiresAt});
  const before=new Map(readdirSync(f.directory).map(name=>[name,readFileSync(join(f.directory,name))]));
  renameControl.failIdentity=true;
  await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport))).rejects.toThrow('不能通过接入恢复');
  expect(readdirSync(f.directory)).toEqual([...before.keys()]);
  for(const [name,bytes]of before)expect(readFileSync(join(f.directory,name))).toEqual(bytes);
 }finally{renameControl.failIdentity=false;f.close();}
});

it.each(['connection-codex.json','connection-codex.json.receipt','connection-hermes.json','execution-approvals.sqlite','execution-approvals.sqlite-wal',
  'execution-approvals.sqlite-shm','execution-approvals.sqlite-journal','device-runs.sqlite','device-runs.sqlite-wal','executor.lock',
  'windows-acceptance-pending.json','windows-codex-acceptance-proof.json','windows-acceptance-reconciled-123.json','document.md','unknown'])(
 'a registration, approval, journal, execution or unknown entry blocks recovery without opening it: %s',async(name)=>{
  const f=fixture(),http=transportFixture();try{
   await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;
   const path=join(f.directory,name);writeFileSync(path,'unknown, deliberately not parsed',{mode:0o600});
   await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport))).rejects.toThrow('不能通过接入恢复');
   expect(readFileSync(path,'utf8')).toBe('unknown, deliberately not parsed');expect(http.paths).toEqual([]);
   expect(readdirSync(f.directory)).toHaveLength(3);
  }finally{f.close();}
});

it('an unknown directory blocks recovery without opening it or requesting service status',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;
  mkdirSync(join(f.directory,'windows-acceptance-task'),{mode:0o700});
  await expect(inspectDeviceConnectRecovery(f.directory,options(http.transport))).rejects.toThrow('不能通过接入恢复');expect(http.paths).toEqual([]);
 }finally{f.close();}
});

it.each(['missing','deviceId','origin','version','permissions'] as const)(
 'an invalid or unsafe intent cannot prove recovery eligibility: %s',async(reason)=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;
  const path=join(f.directory,'device-connect-intent.json'),original=JSON.parse(readFileSync(path,'utf8'));
  if(reason==='missing')unlinkSync(path);
  else if(reason!=='permissions'){
   const patches={deviceId:randomUUID(),origin:'https://other.invalid',version:0};
   writeFileSync(path,JSON.stringify({...original,[reason]:patches[reason]}));
  }
  const restore=reason==='permissions'?exposeFixtureFile(path):()=>{};
  try{await expect(inspectDeviceConnectRecovery(f.directory,options(http.transport))).rejects.toThrow('不能通过接入恢复');}
  finally{restore();}
  expect(http.paths).toEqual([]);
  expect(readdirSync(f.directory).some(name=>name.includes('.reconciled-'))).toBe(false);
  if(reason==='permissions'){expectPrivateFile(path);expect(JSON.parse(readFileSync(path,'utf8'))).toEqual(original);}
 }finally{f.close();}
});

it.each(['live','foreign','malformed'] as const)('an ambiguous attempt cannot prove recovery eligibility: %s',async(reason)=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));http.paths.length=0;
  const attemptPath=join(f.directory,'device-connect-attempt.json'),attempt={version:1,pairingId:f.ticket.pairingId,pid:12345,createdAt:new Date(now).toISOString()};
  writeFileSync(attemptPath,reason==='malformed'?'malformed':JSON.stringify({...attempt,pairingId:reason==='foreign'?randomUUID():f.ticket.pairingId}),{mode:0o600});
  await expect(inspectDeviceConnectRecovery(f.directory,{...options(http.transport),isProcessAlive:()=>reason==='live'})).rejects.toThrow('不能通过接入恢复');
  expect(http.paths).toEqual([]);
  expect(readdirSync(f.directory).some(name=>name.includes('.reconciled-'))).toBe(false);
 }finally{f.close();}
});

it('a human can archive a matching unused dead attempt together with its identity and intent',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));
  const attemptPath=join(f.directory,'device-connect-attempt.json'),attempt={version:1,pairingId:f.ticket.pairingId,pid:12345,createdAt:new Date(now).toISOString()};
  writeFileSync(attemptPath,JSON.stringify(attempt),{mode:0o600});
  await reconcileUnregisteredDeviceConnect(f.directory,true,{...options(http.transport),isProcessAlive:()=>false});
  expect(readdirSync(f.directory)).toHaveLength(3);expect(readdirSync(f.directory).every(name=>name.includes('.reconciled-'))).toBe(true);
 }finally{f.close();}
});

it('rechecks authoritative state and local traces after human approval without archiving late changes',async()=>{
 const f=fixture(),http=transportFixture();try{
  await joinDeviceFromTicket(f.path,f.directory,options(http.transport));await inspectDeviceConnectRecovery(f.directory,options(http.transport));
  http.setOnboarding({deviceId:http.deviceId,state:'active',canConfirm:false,expiresAt:new Date(now+1000).toISOString()});
  await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(http.transport))).rejects.toThrow('不能通过接入恢复');
  http.setOnboarding({deviceId:http.deviceId,state:'awaiting_approval',canConfirm:false,expiresAt:new Date(now-1000).toISOString()});
  const lateTrace:typeof fetch=async(input,init)=>{writeFileSync(join(f.directory,'connection-codex.json'),'late draft',{mode:0o600});return http.transport(input,init);};
  await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(lateTrace))).rejects.toThrow('不能通过接入恢复');
  expect(readdirSync(f.directory).some(name=>name.includes('.reconciled-'))).toBe(false);
  unlinkSync(join(f.directory,'connection-codex.json'));
  const lateIntent:typeof fetch=async(input,init)=>{const path=join(f.directory,'device-connect-intent.json'),raw=JSON.parse(readFileSync(path,'utf8'));writeFileSync(path,JSON.stringify({...raw,name:'changed'}));return http.transport(input,init);};
  await expect(reconcileUnregisteredDeviceConnect(f.directory,true,options(lateIntent))).rejects.toThrow('不能通过接入恢复');
  expect(readdirSync(f.directory).some(name=>name.includes('.reconciled-'))).toBe(false);
 }finally{f.close();}
});

async function runCli(cwd:string,args:string[]){
 const child=spawn(process.execPath,[resolve('node_modules/tsx/dist/cli.mjs'),resolve('scripts/device.ts'),...args],{cwd,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',data=>{stdout+=data.toString();});child.stderr.on('data',data=>{stderr+=data.toString();});
 return await new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve({code,stdout,stderr}));});
}
async function runNpmCli(cwd:string,args:string[]){
 // An isolated package forwards arguments as an argv array, never shell text.
 writeFileSync(join(cwd,'package.json'),JSON.stringify({name:'relay-workbench',private:true,scripts:{device:'node run-device.cjs'}}));
 writeFileSync(join(cwd,'run-device.cjs'),`const {spawn}=require('node:child_process');const child=spawn(process.execPath,${JSON.stringify([resolve('node_modules/tsx/dist/cli.mjs'),resolve('scripts/device.ts')])}.concat(process.argv.slice(2)),{stdio:'inherit'});child.on('close',code=>{process.exitCode=code??1;});`);
 const child=spawn('npm',['--silent','run','device','--',...args],{cwd,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',data=>{stdout+=data.toString();});child.stderr.on('data',data=>{stderr+=data.toString();});
 return await new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve({code,stdout,stderr}));});
}
async function httpFixture(){
 const deviceId=randomUUID(),connectionId=randomUUID(),paths:string[]=[];let approved=false;
 const server=createServer(async(req,res)=>{
  paths.push(req.url!);const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):undefined;
  let result:unknown;
  if(req.url==='/executor/v1/claim')result={deviceId,confirmationCode:'A1B2C3D4',state:'awaiting_approval'};
  else if(req.url===`/executor/v1/devices/${deviceId}/onboarding-status`)result={deviceId,state:approved?'active':'awaiting_approval',canConfirm:!approved,expiresAt:new Date(Date.now()+300000).toISOString()};
  else if(req.url===`/executor/v1/devices/${deviceId}`){if(!approved){res.writeHead(401);res.end('no');return;}result={deviceId,ownerId:'isolated-owner',lastSequence:0,expiresAt:new Date(Date.now()+86400000).toISOString(),executionAuthorized:false};}
  else if(req.url===`/executor/v1/devices/${deviceId}/connections`)result={deviceId,connectionId,localConnectionId:body.localConnectionId,configVersion:1,executionAuthorized:false};
  else if(req.url===`/executor/v1/devices/${deviceId}/connections/${connectionId}`)result={connectionId,configVersion:1,agent:'codex',state:'disabled',inspection:null};
  else{res.writeHead(404);res.end('unexpected');return;}
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();if(typeof address!=='object'||address===null)throw Error('fixture');
 return {server,origin:`http://127.0.0.1:${address.port}`,paths,approve:()=>{approved=true;},close:()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))};
}
it.skipIf(process.platform!=='darwin')('the actual CLI joins and finishes without TTY against isolated HTTP, with only safe visible output',async()=>{
 const f=fixture(),http=await httpFixture();try{
  f.save({...f.ticket,serviceOrigin:http.origin,expiresAt:new Date(Date.now()+300000).toISOString()});
  const joined=await runNpmCli(f.root,['join','--ticket',f.path]);expect(joined.code).toBe(0);expect(joined.stdout).toContain('设备码：A1B2C3D4');expect(joined.stdout).toContain('connect-finish');
  expect(joined.stdout+joined.stderr).not.toContain(f.ticket.pairingToken);expect(joined.stdout+joined.stderr).not.toContain(f.path);expect(joined.stdout+joined.stderr).not.toContain(http.origin);
  const status=await runCli(f.root,['connect-status']);expect(status.code).toBe(0);expect(status.stdout).toContain('待人类确认');
  expect(status.stdout+status.stderr).not.toContain(f.ticket.pairingToken);expect(status.stdout+status.stderr).not.toContain(f.path);expect(status.stdout+status.stderr).not.toContain(http.origin);
  const beforeApproval=await runCli(f.root,['connect-finish']);expect(beforeApproval.code).toBe(1);expect(beforeApproval.stderr).toContain('请人类先在网页确认');
  http.approve();const finished=await runCli(f.root,['connect-finish']);expect(finished.code).toBe(0);expect(finished.stdout).toContain('登记完成；连接仍禁用');
  const again=await runCli(f.root,['join','--ticket',f.path]);expect(again.code).toBe(1);expect(again.stderr).toContain('已有设备身份');
  expect(http.paths.filter(path=>path==='/executor/v1/claim')).toHaveLength(1);
  const bad=await runCli(f.root,['join','--ticket',join(f.root,'not-present-secret-token.json')]);expect(bad.stderr).not.toContain(f.root);
  const reconcile=await runCli(f.root,['connect-reconcile']);expect(reconcile.code).toBe(1);expect(reconcile.stderr).toContain('接入结果尚未核实');
 }finally{await http.close();f.close();}
});
