import {createHash} from 'node:crypto';
import {z} from 'zod';
import {DeviceClient} from './device-client.js';
import {DeviceRunJournal,type DeviceRunPhase} from './device-run-journal.js';
import {UncertainRunError,type Runtime} from './connectors.js';
import {deviceDocumentTaskSchema,deviceTaskHash,type DeviceDocumentTask} from '../../../packages/contracts/src/device-task.js';
import {deviceCommandSchema,deviceUsageSchema} from '../../../packages/contracts/src/device-command.js';

const effortSchema=z.enum(['none','minimal','low','medium','high','xhigh','max','ultra']).optional();
export const deviceDocumentToolSchema=z.object({action:z.enum(['list','read','write']),path:z.string().max(160).optional(),content:z.string().max(262144).optional()}).strict();
export type DeviceDocumentTool=z.infer<typeof deviceDocumentToolSchema>;
export interface LocalDocumentBinding {
 runtime:Runtime;
 /** Trusted local configuration only; never supplied by the task packet. */
 cwd:string;
 /** Runs only after the current cloud tool authorization and operation succeeded. */
 applyAuthorizedTool?:(args:DeviceDocumentTool,result:unknown)=>void;
 localWorkspace?:{bindingId:string;copyId:string;baseManifestHash:string};
}

/** Single-task consumer used by the opt-in device execute command.
 * resolveLocal must verify the local owner's connection/config/model and tool policy.
 * No driver selection, shell command, working directory or credentials come from HTTP.
 */
export class DeviceDocumentRunner {
 private busy=false;
 private stopCurrent?:()=>void;
 constructor(private client:DeviceClient,private journal:DeviceRunJournal,
  private resolveLocal:(packet:DeviceDocumentTask)=>Promise<LocalDocumentBinding>){}
 async run(raw:unknown){
  if(this.busy)throw Error('本设备已有运行');this.busy=true;
  let packet:DeviceDocumentTask|undefined,binding:LocalDocumentBinding|undefined;
  let reserved=false,ended=false,timer:NodeJS.Timeout|undefined,renewing=false;
  let failure:Error|undefined,failurePhase:DeviceRunPhase|undefined,phase:DeviceRunPhase='identity',rejectFailure!:(error:Error)=>void;
  const failed=new Promise<never>((_,reject)=>{rejectFailure=reject;});void failed.catch(()=>{});
  const fail=(error:unknown,at:DeviceRunPhase=phase)=>{
   if(ended||failure)return;
   failure=error instanceof Error?error:Error('设备运行失败',{cause:error});failurePhase=at;rejectFailure(failure);
   // Do not await an unresponsive driver. Revocation/lease expiry on the server
   // denies further tools; cancellation is NOT evidence of external termination.
   if(binding)void Promise.resolve().then(()=>binding!.runtime.cancel()).catch(()=>{});
  };
  this.stopCurrent=()=>fail(Error('设备端请求停止'));
  try{
   packet=deviceDocumentTaskSchema.parse(raw);const effort=effortSchema.parse(packet.effort);
   const identity=await this.client.identity();
   phase='receive';const received=this.journal.receive(packet,identity.deviceId,identity.ownerId);
   if(received.state!=='received')return {state:received.state,duplicate:true as const};
   if(this.journal.hasUnresolved())throw Error('本设备有状态待核实的运行，不能启动新调用');
   phase='binding';binding=await this.resolveLocal(packet);
   if(failure)throw failure;
   // Persist before either start acknowledgement or driver start. A lost ACK
   // must leave an unknown record rather than permit a second model call.
   phase='reserve';if(!this.journal.reserveStart(packet))return {state:this.journal.get(packet.runId)!.state,duplicate:true as const};
   reserved=true;
   phase='start-ack';let lease=(await this.client.startTask(packet.authorizationId,deviceTaskHash(packet))).leaseExpiresAt;
   const deadline=Math.min(Date.parse(packet.expiresAt),Date.now()+packet.maxDurationMs);
   let lastRenew=Date.now(),sequence=0,queuedBytes=0,tail:Promise<unknown>=Promise.resolve();
   const live=()=>{if(ended||failure||Date.now()>=Math.min(lease,deadline))throw failure??Error('设备运行授权已失效');};
   const send=(body:object)=>{
    live();const bytes=Buffer.byteLength(JSON.stringify(body));queuedBytes+=bytes;
    if(queuedBytes>2*1024*1024||sequence>=256){fail(Error('设备事件超限'));throw failure!;}
    const command=deviceCommandSchema.parse({...body,sequence:++sequence});
    if(command.kind==='effective_model'&&command.model!==packet!.model)throw Error('设备会话模型与固定请求不一致');
    if(command.kind==='effective_effort'&&packet!.effort&&command.effort!==packet!.effort)throw Error('设备思考设置与固定请求不一致');
    const result=tail.then(()=>{live();return this.client.taskCommand(packet!.authorizationId,command);});
    tail=result;const at:DeviceRunPhase=command.kind==='tool'?'tool':command.kind==='finish'?'finish-ack':command.kind==='session'?'session-ack':'progress';
    void result.catch(error=>fail(error,at));return result;
   };
   timer=setInterval(()=>{
    try{live();}catch(e){fail(e,'lease');return;}
    if(renewing||Date.now()-lastRenew<5000)return;
    renewing=true;lastRenew=Date.now();
    void this.client.renewTask(packet!.authorizationId).then(reply=>{if(!ended)lease=reply.leaseExpiresAt;},error=>fail(error,'lease-renewal')).finally(()=>{renewing=false;});
   },250);
   live();
   phase='runtime';const result=await Promise.race([binding.runtime.start({
    cwd:binding.cwd,input:packet.input,model:packet.model,effort,role:packet.role,taskKind:'document',
    event:(kind,text)=>{try{
     if(kind==='text')void send({kind:'text',text});
     else if(kind==='effective_model')void send({kind,model:text});
     else if(kind==='effective_effort')void send({kind,effort:text});
     else if(kind==='usage_evidence')void send({kind:'usage',evidence:deviceUsageSchema.parse(JSON.parse(text))});
    }catch(e){fail(e);}},
    tool:async rawArgs=>{
     const args=deviceDocumentToolSchema.parse(rawArgs);const file=packet!.files.find(f=>f.path===args.path);
     if(args.action!=='list'&&(!file||(args.action==='write'&&!file.writable)))throw Error('文件不在固定任务范围');
     const reply=await send({kind:'tool',args});live();binding!.applyAuthorizedTool?.(args,reply);live();return reply;
    },
    session:async(sessionId,turnId,model)=>{
     try{
      // The Agent must not receive task text until the platform has persisted
      // this identity. A lost/rejected ACK stays uncertain and is never retried.
      const reply=await send({kind:'session',sessionId,turnId,model});
      z.object({received:z.literal(true)}).strict().parse(reply);live();
     }catch(e){fail(e,'session-ack');throw e;}
    },
   }),failed]);
   await Promise.race([tail,failed]);live();
   phase='validate-output';const output=z.object({output:z.string().max(200000),stopped:z.boolean()}).strict().parse(result);
   phase='finish-ack';const reply=await Promise.race([send({kind:'finish',...output}),failed]);
   z.object({received:z.literal(true)}).strict().parse(reply);
   ended=true;clearInterval(timer);
   phase='journal-complete';this.journal.complete(packet.runId,createHash('sha256').update(JSON.stringify(output)).digest('hex'));
   return {state:'completed' as const,duplicate:false as const,...(binding.localWorkspace?{localWorkspace:binding.localWorkspace}:{})};
  }catch(error){
   const cause=failure??error,at=failurePhase??phase;
   if(packet){try{if(this.journal.get(packet.runId))this.journal.interrupt(packet.runId,{phase:at,error:cause});}
    catch{try{if(this.journal.get(packet.runId))this.journal.interrupt(packet.runId);}catch{/* A broken journal must not replace the original execution cause. */}}}
   fail(cause,at);
   if(reserved)throw new UncertainRunError('设备运行未取得完整回执，状态待核实；不会自动重试',{cause});
   throw error;
  }finally{ended=true;clearInterval(timer);this.stopCurrent=undefined;try{binding?.runtime.close();}catch{/* State evidence is retained even if local cleanup fails. */}finally{this.busy=false;}}
 }
 stop(){this.stopCurrent?.();}
}
