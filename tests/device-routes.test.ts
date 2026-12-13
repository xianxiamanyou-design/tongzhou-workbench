import {it,expect} from 'vitest';
import fastify from 'fastify';
import cookie from '@fastify/cookie';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {Store} from '../apps/server/src/store.js';
import {Auth} from '../apps/server/src/auth.js';
import {Devices} from '../apps/server/src/devices.js';
import {registerDeviceRoutes} from '../apps/server/src/device-routes.js';

async function fixture(){
 const root=mkdtempSync(join(tmpdir(),'relay-device-http-')),store=new Store(root),auth=new Auth(store);
 const bootstrap=auth.prepareBootstrap('p'.repeat(32))!;const owner=auth.bootstrap(bootstrap,'设备测试','abcdef123456');
 const friend=auth.registerInvited('队友测试','abcdef123456'),other=auth.createSession(friend.id);
 const app=fastify({logger:false});await app.register(cookie);
 await registerDeviceRoutes(app,new Devices(store),{hosts:new Set(['127.0.0.1:4317']),origins:new Set(['http://127.0.0.1:4317']),session:req=>{const s=auth.session(req.cookies.relay_session);return s?{userId:s.user.id,csrf:s.record.csrf}:undefined;}});
 const headers={host:'127.0.0.1:4317',cookie:`relay_session=${owner.token}`,'x-relay-csrf':owner.csrf};
 const otherHeaders={host:'127.0.0.1:4317',cookie:`relay_session=${other.token}`,'x-relay-csrf':other.csrf};
 return {app,headers,otherHeaders,close:async()=>{await app.close();store.close();rmSync(root,{recursive:true,force:true});}};
}
it('separates owner cookie/CSRF approval from device bearer authentication',async()=>{
 const f=await fixture();try{
  expect((await f.app.inject({method:'POST',url:'/api/devices/pairings',headers:{host:f.headers.host}})).statusCode).toBe(401);
  expect((await f.app.inject({method:'POST',url:'/api/devices/pairings',headers:{...f.headers,'x-relay-csrf':'bad'}})).statusCode).toBe(403);
  const prepared=await f.app.inject({method:'POST',url:'/api/devices/pairings',headers:f.headers});expect(prepared.statusCode,prepared.body).toBe(200);const ticket=prepared.json();
  const token=randomBytes(32).toString('hex'),payload={pairingToken:ticket.pairingToken,deviceToken:token,name:'朋友的电脑',platform:'win32',arch:'x64',clientVersion:'0.1.0',protocolVersion:1};
  expect((await f.app.inject({method:'POST',url:'/executor/v1/claim',headers:f.headers,payload})).statusCode).toBe(403);
  const worker={host:f.headers.host};const claimed=await f.app.inject({method:'POST',url:'/executor/v1/claim',headers:worker,payload});expect(claimed.statusCode).toBe(200);
  const {deviceId,confirmationCode}=claimed.json();
  expect((await f.app.inject({method:'POST',url:`/api/devices/${deviceId}/approve`,headers:f.otherHeaders,payload:{code:confirmationCode}})).statusCode).toBe(403);
  expect((await f.app.inject({method:'GET',url:'/api/devices',headers:f.otherHeaders})).json()).toEqual([]);
  const approved=await f.app.inject({method:'POST',url:`/api/devices/${deviceId}/approve`,headers:f.headers,payload:{code:confirmationCode}});expect(approved.statusCode).toBe(200);expect(approved.json().executionAuthorized).toBe(false);
  const bearer={...worker,authorization:`Bearer ${token}`};
  expect((await f.app.inject({method:'POST',url:`/executor/v1/devices/${deviceId}/heartbeat`,headers:bearer,payload:{sequence:1}})).json().online).toBe(true);
  await f.app.inject({method:'POST',url:`/api/devices/${deviceId}/revoke`,headers:f.headers});
  expect((await f.app.inject({method:'GET',url:`/executor/v1/devices/${deviceId}`,headers:bearer})).statusCode).toBe(401);
 }finally{await f.close();}
});
it('rejects hostile origins, oversized input and repeated unauthenticated claims',async()=>{
 const f=await fixture();try{
  expect((await f.app.inject({url:'/api/devices',headers:{...f.headers,origin:'https://untrusted.invalid'}})).statusCode).toBe(403);
  expect((await f.app.inject({url:'/api/devices',headers:{...f.headers,'sec-fetch-site':'cross-site'}})).statusCode).toBe(403);
  expect((await f.app.inject({url:'/api/devices',headers:{...f.headers,host:'untrusted.invalid'}})).statusCode).toBe(403);
  const h={host:f.headers.host};expect((await f.app.inject({method:'POST',url:'/executor/v1/claim',headers:h,payload:{value:'x'.repeat(5000)}})).statusCode).toBe(413);
  const invalid=await f.app.inject({method:'POST',url:'/executor/v1/claim',headers:h,payload:{deviceToken:'private-value'}});expect(invalid.statusCode).toBe(400);expect(invalid.body).not.toContain('private-value');
  let status=0;for(let i=0;i<61;i++)status=(await f.app.inject({method:'POST',url:'/executor/v1/claim',headers:h,payload:{}})).statusCode;expect(status).toBe(429);
 }finally{await f.close();}
});
