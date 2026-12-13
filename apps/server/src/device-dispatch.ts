import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {Devices} from './devices.js';
import {DeviceExecution} from './device-execution.js';
import {DeviceDocumentRuntime} from './device-runtime.js';
import type {FileEntry} from '../../../packages/contracts/src/index.js';

/** Explicitly installed by the coordinator, never selected by request-supplied commands. */
export class DeviceDispatch {
 private entries:{deviceId:string;runtime:DeviceDocumentRuntime}[]=[];
 constructor(private devices:Devices,public broker:DeviceExecution){}
 attach(runId:string,deviceId:string,files:FileEntry[]){
  if(this.entries.some(e=>!e.runtime.finished))throw Error('已有远程运行，不能并行启动');
  const runtime=new DeviceDocumentRuntime(this.broker,runId,deviceId,files);
  this.entries.push({deviceId,runtime});if(this.entries.length>4)this.entries.shift();return runtime;
 }
 poll(deviceId:string,token:string){
  this.devices.authenticate(deviceId,token);
  const entry=this.entries.find(e=>e.deviceId===deviceId&&!e.runtime.finished&&e.runtime.leaseId);
  return entry?this.broker.receive(entry.runtime.leaseId!,deviceId,token):null;
 }
 runtime(id:string){const entry=this.entries.find(e=>e.runtime.leaseId===id);if(!entry)throw Error('设备运行不可用');return entry.runtime;}
 close(){for(const e of this.entries)e.runtime.close();}
}

/** Must be registered inside device-routes' Host/browser/rate-limit scope. */
export function registerDeviceDispatchRoutes(app:FastifyInstance,dispatch:DeviceDispatch){
 const id=(req:FastifyRequest)=>z.object({id:z.guid()}).parse(req.params).id;
 const token=(req:FastifyRequest)=>{const auth=req.headers.authorization;if(typeof auth!=='string'||!/^Bearer [a-f0-9]{64}$/.test(auth))throw Object.assign(Error('设备认证失败'),{statusCode:401});return auth.slice(7);};
 app.get('/executor/v1/devices/:id/task',req=>dispatch.poll(id(req),token(req)));
 app.post('/executor/v1/leases/:id/start',{bodyLimit:4096},req=>{
  const body=z.object({deviceId:z.guid(),packetHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);
  return dispatch.broker.start(id(req),body.deviceId,token(req),body.packetHash);
 });
 app.post('/executor/v1/leases/:id/renew',{bodyLimit:4096},req=>{
  const body=z.object({deviceId:z.guid()}).strict().parse(req.body);return dispatch.broker.renew(id(req),body.deviceId,token(req));
 });
 app.post('/executor/v1/leases/:id/command',{bodyLimit:300000},req=>{
  const body=z.object({deviceId:z.guid(),command:z.unknown()}).strict().parse(req.body);return dispatch.runtime(id(req)).command(body.deviceId,token(req),body.command);
 });
}
