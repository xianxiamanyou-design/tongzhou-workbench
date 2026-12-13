import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {Devices} from './devices.js';
import {registerDeviceDispatchRoutes,type DeviceDispatch} from './device-dispatch.js';
import type {DeviceConnections} from './device-connections.js';
import type {ConnectionOnboarding} from './connection-onboarding.js';
import type {LocalWorkspaces} from './local-workspaces.js';

export interface DeviceRouteAccess {
 // Supplied by the application's existing cookie-session verifier, never headers.
 session:(request:FastifyRequest)=>{userId:string;csrf:string}|undefined;
 hosts:ReadonlySet<string>; origins:ReadonlySet<string>;
 clientIp?:(request:FastifyRequest)=>string;
}
/** Device identity routes; pairing does not enable remote task execution. */
export async function registerDeviceRoutes(app:FastifyInstance,devices:Devices,access:DeviceRouteAccess,dispatch?:DeviceDispatch,connections?:DeviceConnections,onboarding?:ConnectionOnboarding,workspaces?:LocalWorkspaces){
 await app.register(async scoped=>{
  const attempts=new Map<string,{until:number;count:number}>();
  const actor=(req:FastifyRequest)=>{const s=access.session(req);if(!s)throw Object.assign(Error('请先登录'),{statusCode:401});return s.userId;};
  const deviceId=(req:FastifyRequest)=>z.object({id:z.guid()}).parse(req.params).id;
  const bearer=(req:FastifyRequest)=>{
   const header=req.headers.authorization;
   if(typeof header!=='string'||!/^Bearer [a-f0-9]{64}$/.test(header))throw Object.assign(Error('设备认证失败'),{statusCode:401});
   return header.slice(7);
  };
  scoped.setErrorHandler((error,_req,reply)=>{
   const declared=error&&typeof error==='object'&&'statusCode' in error?error.statusCode:undefined;
   const status=error instanceof z.ZodError?400:typeof declared==='number'&&Number.isInteger(declared)&&declared>=400&&declared<=599?declared:500;
   // Do not echo malformed bodies, bearer tokens, stack traces or file paths.
   reply.code(status).send({error:status>=500?'设备服务暂不可用':status===429?'请求过多，请稍后重试':'设备请求被拒绝，请检查登录、配对状态或输入'});
  });
  scoped.addHook('onRequest',async(req,reply)=>{
   reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff');
   if(!access.hosts.has(req.headers.host??''))return reply.code(403).send({error:'地址不被允许'});
   const worker=req.routeOptions.url?.startsWith('/executor/v1/')===true;
   if(worker){
    // Device protocol is not a cookie-based browser API.
    if(req.headers.cookie||req.headers.origin||req.headers['sec-fetch-site'])return reply.code(403).send({error:'设备接口不接受浏览器身份'});
   }else{
    if(req.headers['sec-fetch-site']==='cross-site')return reply.code(403).send({error:'来源不被允许'});
    if(req.headers.origin&&!access.origins.has(req.headers.origin))return reply.code(403).send({error:'来源不被允许'});
    const session=access.session(req);if(!session)return reply.code(401).send({error:'请先登录'});
    if(!['GET','HEAD'].includes(req.method)&&req.headers['x-relay-csrf']!==session.csrf)return reply.code(403).send({error:'请刷新后重试'});
   }
   const now=Date.now();for(const [key,value] of attempts)if(value.until<=now)attempts.delete(key);
   const claim=req.routeOptions.url==='/executor/v1/claim';
   const key=(worker?claim?'claim:':'worker:':'browser:')+(access.clientIp?.(req)??req.ip);let entry=attempts.get(key);
   if(!entry){if(attempts.size>=10000)return reply.code(429).send({error:'请稍后重试'});entry={until:now+60_000,count:0};attempts.set(key,entry);}
   if(++entry.count>(worker&&!claim?600:60))return reply.code(429).send({error:'请稍后重试'});
  });
  scoped.get('/api/devices',req=>devices.list(actor(req)));
  if(onboarding){
   scoped.get('/api/connection-onboarding',req=>onboarding.view(req));
   scoped.post('/api/connection-onboarding/ticket',{bodyLimit:4096},req=>onboarding.ticket(actor(req),req.body,req));
  }
  scoped.post('/api/devices/pairings',{bodyLimit:4096},req=>devices.begin(actor(req)));
  scoped.post('/api/devices/pairings/:id/cancel',{bodyLimit:4096},req=>{devices.cancelPairing(actor(req),deviceId(req));return {cancelled:true};});
  scoped.post('/api/devices/:id/approve',{bodyLimit:4096},req=>devices.approve(actor(req),deviceId(req),z.object({code:z.string()}).strict().parse(req.body).code));
  scoped.post('/api/devices/:id/revoke',{bodyLimit:4096},req=>devices.revoke(actor(req),deviceId(req)));
  scoped.post('/executor/v1/claim',{bodyLimit:4096},req=>devices.claim(req.body));
  scoped.get('/executor/v1/devices/:id',req=>devices.authenticate(deviceId(req),bearer(req)));
  scoped.get('/executor/v1/devices/:id/onboarding-status',req=>devices.onboardingStatus(deviceId(req),bearer(req)));
  scoped.post('/executor/v1/devices/:id/heartbeat',{bodyLimit:4096},req=>devices.heartbeat(deviceId(req),bearer(req),req.body));
  if(dispatch)registerDeviceDispatchRoutes(scoped,dispatch);
  if(workspaces)scoped.post('/executor/v1/devices/:id/workspaces',{bodyLimit:1500000},req=>workspaces.register(deviceId(req),bearer(req),req.body));
  if(workspaces)scoped.get('/executor/v1/devices/:id/adoptions/:runId',req=>workspaces.adoption(deviceId(req),bearer(req),z.object({runId:z.guid()}).passthrough().parse(req.params).runId));
  if(workspaces){
   scoped.get('/executor/v1/devices/:id/workspaces/:bindingId/revisions',req=>{
    const p=z.object({bindingId:z.guid()}).passthrough().parse(req.params);return workspaces.revisions(deviceId(req),bearer(req),p.bindingId);
   });
   scoped.get('/executor/v1/devices/:id/workspaces/:bindingId/revisions/:taskId/:versionId',req=>{
    const p=z.object({bindingId:z.guid(),taskId:z.guid(),versionId:z.guid()}).passthrough().parse(req.params);
    return workspaces.revision(deviceId(req),bearer(req),p.bindingId,p.taskId,p.versionId);
   });
  }
  if(connections)scoped.post('/executor/v1/devices/:id/connections',{bodyLimit:4096},req=>connections.register(deviceId(req),bearer(req),req.body));
  if(connections){
   scoped.get('/executor/v1/devices/:id/runs/:runId',req=>connections.runStatus(deviceId(req),bearer(req),z.object({runId:z.guid()}).passthrough().parse(req.params).runId));
   scoped.post('/executor/v1/devices/:id/runs/:runId/acknowledge-stopped',{bodyLimit:4096},req=>connections.acknowledgeStopped(deviceId(req),bearer(req),z.object({runId:z.guid()}).passthrough().parse(req.params).runId,req.body));
   scoped.get('/executor/v1/devices/:id/connections/:connectionId',req=>connections.metadata(deviceId(req),bearer(req),z.object({connectionId:z.guid()}).passthrough().parse(req.params).connectionId));
   scoped.post('/executor/v1/devices/:id/connection-grants',{bodyLimit:4096},req=>connections.grant(deviceId(req),bearer(req),req.body));
   scoped.post('/executor/v1/devices/:id/inspections',{bodyLimit:4096},req=>connections.beginInspection(deviceId(req),bearer(req),req.body));
   scoped.post('/executor/v1/devices/:id/inspection-reports',{bodyLimit:65536},req=>connections.report(deviceId(req),bearer(req),req.body));
  }
 });
}
