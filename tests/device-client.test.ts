import {it,expect} from 'vitest';
import fastify from 'fastify';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {Store} from '../apps/server/src/store.js';
import {Devices} from '../apps/server/src/devices.js';
import {registerDeviceRoutes} from '../apps/server/src/device-routes.js';
import {DeviceClient,deviceServiceOrigin} from '../apps/worker/src/device-client.js';
import {DeviceCredentialFile} from '../apps/worker/src/device-credentials.js';
const identity={name:'测试电脑',platform:'darwin' as const,arch:'arm64' as const,clientVersion:'0.1.0',protocolVersion:1 as const};

it('two independent outbound clients pair, reconnect and revoke over actual loopback HTTP',async()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-device-client-')),store=new Store(root),devices=new Devices(store),app=fastify({logger:false});
 try{
  store.put('user',{id:'first'});store.put('user',{id:'second'});
  // A real ephemeral listener restricted to loopback, not the formal service.
  const hosts=new Set<string>();await registerDeviceRoutes(app,devices,{session:()=>undefined,hosts,origins:new Set()});
  const origin=await app.listen({host:'127.0.0.1',port:0});hosts.add(new URL(origin).host);
  const first=new DeviceClient(origin),second=new DeviceClient(origin);
  const a=await first.claim(devices.begin('first').pairingToken,identity),b=await second.claim(devices.begin('second').pairingToken,{...identity,name:'朋友电脑'});
  await expect(first.heartbeat()).rejects.toThrow('401');
  devices.approve('first',a.deviceId,a.confirmationCode);devices.approve('second',b.deviceId,b.confirmationCode);
  expect(await first.heartbeat()).toMatchObject({online:true,executionAuthorized:false});expect(await second.heartbeat()).toMatchObject({online:true});
  const privateDirectory=join(realpathSync(root),'private-device');
  new DeviceCredentialFile(privateDirectory).saveNew(first.credentialForLocalStorage());
  const restarted=new DeviceClient(origin,new DeviceCredentialFile(privateDirectory).load());expect(await restarted.heartbeat()).toMatchObject({deviceId:a.deviceId,online:true});
  expect(devices.authenticate(a.deviceId,first.credentialForLocalStorage().deviceToken).lastSequence).toBe(2);
  devices.revoke('first',a.deviceId);await expect(restarted.heartbeat()).rejects.toThrow('401');
  expect(await second.heartbeat()).toMatchObject({online:true});expect(store.all('run')).toEqual([]);
 }finally{await app.close();store.close();rmSync(root,{recursive:true,force:true});}
});
it('requires TLS remotely and refuses embedded credentials or mixed services',()=>{
 for(const raw of ['http://192.168.1.2:4317','https://name:secret@example.com','https://example.com/path','https://example.com/?token=secret'])expect(()=>deviceServiceOrigin(raw)).toThrow();
 expect(deviceServiceOrigin('https://example.com')).toBe('https://example.com');
 expect(()=>new DeviceClient('https://elsewhere.invalid',{version:1,origin:'https://example.com',deviceId:'00000000-0000-4000-8000-000000000000',deviceToken:'a'.repeat(64)})).toThrow('另一服务');
});
it('bounds responses, forbids redirects, omits cookies and never retries failed claims',async()=>{
 let calls=0;const transport:typeof fetch=async(_input,init)=>{calls++;expect(init?.redirect).toBe('error');expect(init?.credentials).toBe('omit');expect(new Headers(init?.headers).get('connection')).toBe('close');return new Response('x'.repeat(17000),{headers:{'content-type':'application/json'}});};
 await expect(new DeviceClient('https://example.com',undefined,transport).claim('a'.repeat(64),identity)).rejects.toThrow('过大');expect(calls).toBe(1);
});

it('an actual Node device client closes idle sockets and reads metadata after synchronous blocking without repeating registration',async()=>{
 const deviceId='00000000-0000-4000-8000-000000000001',connectionId='00000000-0000-4000-8000-000000000002',localConnectionId='00000000-0000-4000-8000-000000000003';
 const requests:{path:string;method:string;connection?:string;hasCookie:boolean}[]=[],server=createServer(async(request,response)=>{
  const path=request.url??'';requests.push({path,method:request.method??'',connection:request.headers.connection,hasCookie:request.headers.cookie!==undefined});
  let size=0,raw='';for await(const chunk of request){size+=chunk.length;if(size<=4096)raw+=chunk.toString();}
  let value:unknown;
  if(path===`/executor/v1/devices/${deviceId}/onboarding-status`)value={deviceId,state:'active',canConfirm:false,expiresAt:new Date(Date.now()+60_000).toISOString()};
  else if(path===`/executor/v1/devices/${deviceId}`)value={deviceId,ownerId:'synthetic-owner',lastSequence:0,expiresAt:new Date(Date.now()+60_000).toISOString(),executionAuthorized:false};
  else if(path===`/executor/v1/devices/${deviceId}/connections`&&request.method==='POST'&&size<=4096&&JSON.parse(raw).localConnectionId===localConnectionId)value={deviceId,connectionId,localConnectionId,configVersion:1,executionAuthorized:false};
  else if(path===`/executor/v1/devices/${deviceId}/connections/${connectionId}`)value={connectionId,configVersion:1,agent:'codex',state:'disabled',inspection:null};
  else{response.writeHead(400);response.end();return;}
  response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(value));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const delay=server.keepAliveTimeout+server.keepAliveTimeoutBuffer+500;
  expect(server.keepAliveTimeout).toBeGreaterThan(0);expect(delay).toBeLessThan(10_000);
  const source=pathToFileURL(resolve('apps/worker/src/device-client.ts')).href,loader=pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href;
  const childSource=`
import {DeviceClient} from ${JSON.stringify(source)};
const [origin,delay]=process.argv.slice(1);
const client=new DeviceClient(origin,{version:1,origin,deviceId:${JSON.stringify(deviceId)},deviceToken:'a'.repeat(64)});
const result={status:false,identity:false,post:false,metadata:false,failureKind:null};
try{
 await client.onboardingStatus();result.status=true;await client.identity();result.identity=true;
 await new Promise(setImmediate);
 await client.registerConnection({agent:'codex',name:'Synthetic device',localConnectionId:${JSON.stringify(localConnectionId)}});result.post=true;
 // Emulate synchronous native inspection; the real server stays responsive in
 // this parent process and can expire the child's old pooled connections.
 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(delay));
 await client.connectionMetadata(${JSON.stringify(connectionId)});result.metadata=true;
}catch{result.failureKind='request_failed';}
process.stdout.write(JSON.stringify(result));
`;
  const child=spawn(process.execPath,['--import',loader,'--input-type=module','-e',childSource,`http://127.0.0.1:${(server.address() as {port:number}).port}`,String(delay)],{shell:false,windowsHide:true,stdio:['ignore','pipe','ignore'],timeout:30_000});
  let output='',bytes=0;child.stdout.on('data',chunk=>{bytes+=chunk.length;if(bytes<=4096)output+=chunk.toString();});
  const exit=await new Promise<number|null>((resolve,reject)=>{child.once('error',()=>reject(Error('Synthetic Node child failed.')));child.once('close',resolve);});
  expect(exit).toBe(0);expect(bytes).toBeLessThanOrEqual(4096);
  const result=JSON.parse(output),diagnostic=result.status===true&&result.identity===true&&result.post===true&&result.metadata===false&&
   result.failureKind==='request_failed'&&requests.length===3?'TZ_DEVICE_CLIENT_METADATA_NOT_REACHED':'TZ_DEVICE_CLIENT_UNEXPECTED_RESPONSE';
  expect(result,diagnostic).toEqual({status:true,identity:true,post:true,metadata:true,failureKind:null});
  expect(requests).toEqual([
   {path:`/executor/v1/devices/${deviceId}/onboarding-status`,method:'GET',connection:'close',hasCookie:false},
   {path:`/executor/v1/devices/${deviceId}`,method:'GET',connection:'close',hasCookie:false},
   {path:`/executor/v1/devices/${deviceId}/connections`,method:'POST',connection:'close',hasCookie:false},
   {path:`/executor/v1/devices/${deviceId}/connections/${connectionId}`,method:'GET',connection:'close',hasCookie:false},
  ]);
 }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},process.platform==='win32'?45_000:20_000);
