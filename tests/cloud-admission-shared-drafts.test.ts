import {afterEach,describe,it,expect} from 'vitest';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {WebSocket,WebSocketServer} from 'ws';
import {startAdmissionProxy,admissionControl,parseAdmissionProxyConfig,type AdmissionStatus,type AdmissionProxyConfig} from '../scripts/cloud-admission-proxy.js';
const uid=process.getuid!(),sourcePath=fileURLToPath(new URL('../scripts/cloud-admission-proxy.ts',import.meta.url));
const hashFile=async(path:string)=>{const hash=createHash('sha256');for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest('hex');};
const nodeHash=hashFile(process.execPath),cleanup:(()=>Promise<void>)[]=[];
const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check:()=>boolean|Promise<boolean>,limit=4000){const end=Date.now()+limit;while(!await check()){if(Date.now()>end)throw Error('synthetic socket condition timeout');await delay(10);}}
async function port(){const server=net.createServer();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const value=(server.address() as net.AddressInfo).port;await new Promise<void>(resolve=>server.close(()=>resolve()));return value;}
async function fixture(enabled:boolean|null=true){
 const root=resolve(`.local/ws-${randomBytes(4).toString('hex')}`),stateRoot=join(root,'s'),dataRoot=join(root,'d');await fs.mkdir(root,{mode:0o700});for(const dir of [stateRoot,dataRoot])await fs.mkdir(dir,{mode:0o700});
 const backend=http.createServer((req,res)=>{if(req.method==='HEAD'){res.writeHead(200);res.end();return;}res.writeHead(200);res.end('fixture-http');});
 const wss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:1024*1024}),backendClients=new Set<WebSocket>(),backendSockets=new Set<net.Socket>(),clients=new Set<WebSocket>(),rawClients=new Set<net.Socket>(),requests:http.IncomingMessage[]=[];
 let behavior:'normal'|'deny'|'invalid-accept'|'disconnect'|'pending'='normal',persisted='';
 backend.on('connection',socket=>{backendSockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>backendSockets.delete(socket));});
 backend.on('upgrade',(req,socket,head)=>{
  requests.push(req);if(behavior==='pending')return;if(behavior==='deny'){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;}if(behavior==='disconnect'){socket.destroy();return;}if(behavior==='invalid-accept'){socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: invalid\r\n\r\n');return;}
  wss.handleUpgrade(req,socket,head,ws=>{backendClients.add(ws);ws.on('close',()=>backendClients.delete(ws));ws.on('error',()=>{});ws.on('message',(bytes,binary)=>{
   if(binary){ws.send(bytes,{binary:true});return;}
   // A synthetic application ACK is created only after its synchronous durable
   // stand-in commits; the gate must forward it unchanged, never synthesize it.
   const text=bytes.toString();persisted=text;ws.send(JSON.stringify({persisted:text}));
  });});
 });await new Promise<void>(resolve=>backend.listen(0,'127.0.0.1',resolve));
 const config:AdmissionProxyConfig={format:'tongzhou-admission-proxy-v1',serviceUid:uid,nodePath:process.execPath,nodeSha256:await nodeHash,sourcePath,sourceSha256:await hashFile(sourcePath),stateRoot,controlSocket:join(stateRoot,'c'),dataRoot,listenPort:await port(),upstreamPort:(backend.address() as net.AddressInfo).port,publicOrigin:'https://localhost:2443',edgeIp:'127.0.0.1',...(enabled===null?{}:{sharedDraftWebSocket:enabled})};
 const configPath=join(root,'config.json');await fs.writeFile(configPath,JSON.stringify(config),{mode:0o600});const proxy=await startAdmissionProxy(configPath,{testOwnerUid:uid});
 const lease={instanceId:proxy.instanceId,attemptId:randomUUID(),ownerToken:randomBytes(32).toString('hex')};
 const status=async()=>await admissionControl(config.controlSocket,{action:'status'}) as AdmissionStatus;
 const drain=async()=>{lease.attemptId=randomUUID();return await admissionControl(config.controlSocket,{action:'drain',...lease}) as AdmissionStatus;};
 const open=async()=>{await admissionControl(config.controlSocket,{action:'drain',...lease});expect(await admissionControl(config.controlSocket,{action:'reopen',...lease})).toMatchObject({mode:'open'});};
 const headers={host:'localhost:2443',origin:config.publicOrigin,'x-forwarded-for':'203.0.113.9','x-forwarded-proto':'https',cookie:'synthetic_session=owner'};
 const connect=(path='/api/shared-drafts/ws',extra:Record<string,string>={})=>new Promise<WebSocket>((accept,reject)=>{
  const ws=new WebSocket(`ws://127.0.0.1:${config.listenPort}${path}`,{headers:{...headers,...extra},perMessageDeflate:true,handshakeTimeout:4000});clients.add(ws);ws.on('error',()=>{});ws.once('close',()=>clients.delete(ws));ws.once('open',()=>accept(ws));ws.once('unexpected-response',(_req,res)=>{res.resume();reject(Object.assign(Error('fixture handshake refusal'),{status:res.statusCode}));ws.terminate();});ws.once('error',reject);
 });
 const raw=(change:string[]=[],path='/api/shared-drafts/ws',method='GET',omit:string[]=[])=>new Promise<{socket:net.Socket;header:string;rest:()=>Buffer}>((accept,reject)=>{
  const socket=net.createConnection(config.listenPort,'127.0.0.1');rawClients.add(socket);socket.once('close',()=>rawClients.delete(socket));let bytes:Buffer=Buffer.alloc(0),done=false;
  socket.on('error',()=>{});socket.once('error',reject);socket.on('data',chunk=>{bytes=Buffer.concat([bytes,chunk]);const at=bytes.indexOf('\r\n\r\n');if(at>=0&&!done){done=true;accept({socket,header:bytes.subarray(0,at).toString(),rest:()=>bytes.subarray(at+4)});}});
  socket.once('connect',()=>{const defaults=['Host: localhost:2443','Origin: https://localhost:2443','X-Forwarded-For: 203.0.113.9','X-Forwarded-Proto: https','Cookie: synthetic_session=owner','Connection: Upgrade','Upgrade: websocket','Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==','Sec-WebSocket-Version: 13'];socket.write(`${method} ${path} HTTP/1.1\r\n${[...defaults.filter(line=>!omit.some(name=>line.toLowerCase().startsWith(name.toLowerCase()+':'))),...change].join('\r\n')}\r\n\r\n`);});
 });
 cleanup.push(async()=>{for(const ws of clients)ws.terminate();for(const socket of rawClients)socket.destroy();for(const ws of backendClients)ws.terminate();for(const socket of backendSockets)socket.destroy();await proxy.close().catch(()=>{});wss.close();await new Promise<void>(resolve=>backend.close(()=>resolve()));await fs.rm(root,{recursive:true,force:true});});
 return {root,config,proxy,lease,status,drain,open,connect,raw,requests,backendClients,backendSockets,clients,get persisted(){return persisted;},set behavior(value:typeof behavior){behavior=value;}};
}
afterEach(async()=>{for(const close of cleanup.splice(0))await close();});

describe('opt-in exact shared-draft websocket admission over real local sockets',()=>{
 it('keeps old config rejecting upgrades and accepts only a boolean explicit opt-in',async()=>{
  for(const enabled of [null,false]){const f=await fixture(enabled);await f.open();const response=await f.raw();expect(response.header).toContain('405');response.socket.destroy();expect(f.requests).toHaveLength(0);expect((await f.status()).activeRequests).toBe(0);}
  const f=await fixture();expect(parseAdmissionProxyConfig(f.config).sharedDraftWebSocket).toBe(true);expect(()=>parseAdmissionProxyConfig({...f.config,sharedDraftWebSocket:'true'})).toThrow('E_ADMISSION_CONFIG');
 });
 it('forwards text/binary frames and original cookies/trusted proxy headers, without emitting an application ACK of its own',async()=>{
  const f=await fixture();await f.open();const ws=await f.connect();expect(await f.status()).toMatchObject({activeRequests:1,drained:false});const text=new Promise<string>(resolve=>ws.once('message',bytes=>resolve(bytes.toString())));ws.send('同步正文 中文');expect(await text).toBe(JSON.stringify({persisted:'同步正文 中文'}));expect(f.persisted).toBe('同步正文 中文');
  const binary=new Promise<Buffer>(resolve=>ws.once('message',bytes=>resolve(Buffer.from(bytes as Buffer))));ws.send(Buffer.from([0,1,2,255]));expect(await binary).toEqual(Buffer.from([0,1,2,255]));expect(f.requests[0].headers).toMatchObject({cookie:'synthetic_session=owner',origin:f.config.publicOrigin,'x-forwarded-for':'203.0.113.9','x-forwarded-proto':'https','x-forwarded-host':'localhost:2443'});expect(f.requests[0].headers['sec-websocket-extensions']).toBeUndefined();ws.close();await until(async()=>(await f.status()).activeRequests===0);expect((await f.status()).completedRequests).toBe(1);
 });
 it('rejects cross origin, missing/duplicate/invalid handshake headers, untrusted proxy and every non-exact target before backend work',async()=>{
  const f=await fixture();await f.open();const cases:[string[],string,string,string[]][]=[
   [['Origin: https://evil.example'],'/api/shared-drafts/ws','GET',['origin']],
   [[],'/api/shared-drafts/ws','GET',['origin']],
   [['Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='],'/api/shared-drafts/ws','GET',[]],
   [['Sec-WebSocket-Version: 12'],'/api/shared-drafts/ws','GET',['sec-websocket-version']],
   [['Sec-WebSocket-Version: 13'],'/api/shared-drafts/ws','GET',[]],
   [['Sec-WebSocket-Key: invalid'],'/api/shared-drafts/ws','GET',['sec-websocket-key']],
   [['X-Forwarded-Proto: http'],'/api/shared-drafts/ws','GET',['x-forwarded-proto']],
   [['X-Forwarded-For: 203.0.113.1, 198.51.100.2'],'/api/shared-drafts/ws','GET',['x-forwarded-for']],
   [['Forwarded: proto=https'],'/api/shared-drafts/ws','GET',[]],
   [['Cookie: other=duplicate'],'/api/shared-drafts/ws','GET',[]],
   [[],'/api/shared-drafts/ws?token=forbidden','GET',[]],
   [[],'/api/shared-drafts/ws/','GET',[]],
   [[],'/api/other/ws','GET',[]],
   [[],'/api/shared-drafts/ws','POST',[]],
  ];for(const [headers,path,method,omit]of cases){const response=await f.raw(headers,path,method,omit);expect(response.header,JSON.stringify({headers,path,method})).toContain('403');response.socket.destroy();}expect(f.requests).toHaveLength(0);expect((await f.status()).activeRequests).toBe(0);
 });
 it('counts pending/live tunnels in the same activeRequests and enforces five connections',async()=>{
  const f=await fixture();await f.open();const clients:WebSocket[]=[];for(let at=0;at<5;at++)clients.push(await f.connect());expect(await f.status()).toMatchObject({activeRequests:5});await expect(f.connect()).rejects.toMatchObject({status:429});expect(f.requests).toHaveLength(5);for(const ws of clients)ws.close();await until(async()=>(await f.status()).activeRequests===0);
 });
 it('drains with a 1012 close, blocks new admission, and waits for actual transport closure before quiet',async()=>{
  const f=await fixture();await f.open();const connection=await f.raw();expect(connection.header).toContain('101');expect((await f.status()).activeRequests).toBe(1);expect(f.backendClients.size).toBe(1);
  expect(await f.drain()).toMatchObject({mode:'draining',activeRequests:1,drained:false});await until(()=>connection.rest().length>0);expect(connection.rest()[0]).toBe(0x88);expect(connection.rest().readUInt16BE(2)).toBe(1012);await delay(30);expect(await f.status()).toMatchObject({activeRequests:1,drained:false});await expect(f.connect()).rejects.toMatchObject({status:503});
  connection.socket.destroy();await until(async()=>(await f.status()).drained);expect((await f.status()).activeRequests).toBe(0);await until(()=>f.backendClients.size===0);
 });
 it('allows queued application bytes before maintenance but inserts close only at a complete frame boundary',async()=>{
  const f=await fixture();await f.open();const ws=await f.connect(),messages:string[]=[];ws.on('message',bytes=>messages.push(bytes.toString()));ws.send('drain-before-close');await until(()=>f.persisted==='drain-before-close');const closed=new Promise<number>(resolve=>ws.once('close',code=>resolve(code)));await f.drain();expect(await closed).toBe(1012);await until(async()=>(await f.status()).drained);expect(messages).toContain(JSON.stringify({persisted:'drain-before-close'}));
 });
 it('does not insert a maintenance Close into an incomplete upstream WebSocket frame',async()=>{
  const f=await fixture();await f.open();const raw=await f.raw();expect(raw.header).toContain('101');await until(()=>f.backendClients.size===1);
  const transport=([...f.backendClients][0] as unknown as {_socket:net.Socket})._socket;transport.write(Buffer.from([0x81,5,104,101]));await delay(30);expect(raw.rest()).toHaveLength(0);await f.drain();await delay(30);expect(raw.rest()).toHaveLength(0);expect((await f.status()).activeRequests).toBe(1);
  transport.write(Buffer.from([108,108,111]));await until(()=>raw.rest().length>7);expect(raw.rest().subarray(0,7)).toEqual(Buffer.from([0x81,5,...Buffer.from('hello')]));expect(raw.rest()[7]).toBe(0x88);raw.socket.destroy();await until(async()=>(await f.status()).drained);
 });
 it('reserves pending handshakes in the five-tunnel cap and cancels them during drain without an upgrade',async()=>{
  const f=await fixture();await f.open();f.behavior='pending';const pending:Promise<unknown>[]=[];for(let at=0;at<5;at++)pending.push(f.connect().catch(error=>error));await until(()=>f.requests.length===5);expect((await f.status()).activeRequests).toBe(5);await expect(f.connect()).rejects.toMatchObject({status:429});await f.drain();expect(await Promise.all(pending)).toEqual(expect.arrayContaining([expect.objectContaining({status:503})]));await until(async()=>(await f.status()).drained);expect((await f.status()).cancelledRequests).toBe(5);
 });
 it('rejects malformed frames and a size header beyond the bounded gate allowance, releasing both sockets',async()=>{
  const f=await fixture();await f.open();for(const header of [Buffer.from([0x81,1,97]),Buffer.from([0x82,0xff,0,0,0,0,0,0x40,0,0,0,0,0,0])]){const raw=await f.raw();expect(raw.header).toContain('101');raw.socket.write(header);await until(()=>raw.socket.destroyed);await until(async()=>(await f.status()).activeRequests===0);}expect((await f.status()).failedRequests).toBe(2);
 });
 it('preserves backend auth refusal and handles invalid accept/disconnection without leaking a live tunnel or claiming completion',async()=>{
  const f=await fixture();await f.open();for(const behavior of ['deny','invalid-accept','disconnect'] as const){f.behavior=behavior;await expect(f.connect()).rejects.toMatchObject({status:behavior==='deny'?401:502});await until(async()=>(await f.status()).activeRequests===0);}expect(await f.status()).toMatchObject({failedRequests:3,completedRequests:0,tainted:false});
 });
 it('honors the cold lock and graceful gate shutdown without treating WS quiet as backend task quiet',async()=>{
  const f=await fixture();await f.open();const ws=await f.connect();await fs.writeFile(join(f.config.dataRoot,'.tongzhou-cold-backup.lock'),'synthetic cold lock',{mode:0o600});await expect(f.connect()).rejects.toMatchObject({status:503});expect(await f.status()).toMatchObject({tainted:true,drained:false});ws.terminate();await until(async()=>(await f.status()).activeRequests===0);await fs.unlink(join(f.config.dataRoot,'.tongzhou-cold-backup.lock'));
  const g=await fixture();await g.open();const live=await g.connect();const closed=new Promise<number>(resolve=>live.once('close',code=>resolve(code)));await g.proxy.close();expect(await closed).toBe(1012);await until(()=>g.backendClients.size===0);await expect(fs.stat(g.config.controlSocket)).rejects.toMatchObject({code:'ENOENT'});
 });
});
