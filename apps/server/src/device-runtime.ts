import {deviceCommandSchema as commandSchema} from '../../../packages/contracts/src/device-command.js';
import {hash} from './files.js';
import {DeviceExecution} from './device-execution.js';
import {UncertainRunError,type Runtime,type RuntimeContext} from '../../worker/src/connectors.js';
import type {FileEntry} from '../../../packages/contracts/src/index.js';

/** Remote transport endpoint implementing the SAME Runtime contract as local Agents.
 * Its tool callbacks are the Engine's existing authorized tools. No new filesystem.
 * Selected only by the explicit device coordinator, never as a local fallback.
 */
export class DeviceDocumentRuntime implements Runtime {
 leaseId?:string;
 private ctx?:RuntimeContext;
 private done=false;
 private sequence=0;
 private busy=false;
 private bytes=0;
 private responseBytes=0;
 private timer?:NodeJS.Timeout;
 private resolve?:(result:{output:string;stopped:boolean})=>void;
 private reject?:(error:Error)=>void;
 private replies=new Map<number,{hash:string;promise:Promise<unknown>}>();
 constructor(private broker:DeviceExecution,private runId:string,private deviceId:string,private files:FileEntry[]){}
 get finished(){return this.done;}
 async start(ctx:RuntimeContext){
  if(this.ctx||this.done)throw Error('运行不可重复打开');
  if(ctx.taskKind!=='document'||ctx.browserTool||ctx.resume){this.done=true;throw Error('远程入口只接受独立文稿运行');}
  this.ctx=ctx;
  try{
   this.leaseId=this.broker.offer(this.runId,this.deviceId,this.files);
   const packet=this.broker.local(this.leaseId).packet;
   if(ctx.input!==packet.input||ctx.model!==packet.model||ctx.role!==packet.role||ctx.effort!==packet.effort)throw Error('运行上下文与固定交接不一致');
  }catch(error){this.done=true;if(this.leaseId)this.broker.stop(this.leaseId);throw error;}
  return new Promise<{output:string;stopped:boolean}>((resolve,reject)=>{
   this.resolve=resolve;this.reject=reject;
   this.timer=setInterval(()=>{
    try{this.broker.sweep();const state=this.broker.local(this.leaseId!).state;
     if(state==='unknown')this.fail(new UncertainRunError('远程执行失联或授权失效，外部状态待核实'));
     else if(state==='closed')this.fail(Error('设备交接已关闭，未获得完成证据'));
    }catch{this.fail(new UncertainRunError('无法核实远程执行状态'));}
   },1000);this.timer.unref();
  });
 }
 private fail(error:Error){if(this.done)return;this.done=true;clearInterval(this.timer);this.reject?.(error);}
 async command(deviceId:string,token:string,raw:unknown):Promise<unknown>{
  if(!this.leaseId||!this.ctx)throw Error('运行尚未准备');
  if(this.done){
   const command=commandSchema.parse(raw),previous=this.replies.get(command.sequence);
   if(command.kind!=='finish'||!previous||previous.hash!==hash(JSON.stringify(command)))throw Error('运行已结束');
   this.broker.receipt(this.leaseId,deviceId,token);return previous.promise;
  }
  const lease=this.broker.check(this.leaseId,deviceId,token);
  if(lease.state!=='started')throw Error('设备未获得启动许可');
  const command=commandSchema.parse(raw),fingerprint=hash(JSON.stringify(command));
  if(command.kind==='effective_model'&&command.model!==lease.packet.model)throw Error('设备会话模型与固定请求不一致');
  if(command.kind==='effective_effort'&&lease.packet.effort&&command.effort!==lease.packet.effort)throw Error('设备思考设置与固定请求不一致');
  const previous=this.replies.get(command.sequence);
  if(previous){if(previous.hash!==fingerprint)throw Error('重复序号的内容不一致');return previous.promise;}
  const bytes=Buffer.byteLength(JSON.stringify(command));
  if(this.busy||command.sequence!==this.sequence+1||command.sequence>256||this.bytes+bytes>2*1024*1024)throw Error('工具顺序或数量超限');
  if(command.kind==='tool'){
   const a=command.args;
   if(a.action!=='list'){
    const file=lease.packet.files.find(f=>f.path===a.path);
    if(!file||(a.action==='write'&&!file.writable))throw Error('文件不在本次读写范围');
   }
  }
  this.sequence=command.sequence;this.bytes+=bytes;this.busy=true;
  // Store the promise before invoking the Engine tool: retries join this exact call.
  const promise=Promise.resolve().then(async()=>{
   this.broker.check(this.leaseId!,deviceId,token);
   if(command.kind==='tool'){
    const result=await this.ctx!.tool(command.args);
    this.broker.check(this.leaseId!,deviceId,token);
    const size=Buffer.byteLength(JSON.stringify(result)??'null');
    if(size>300000||this.responseBytes+size>4*1024*1024)throw Error('工具结果超限');this.responseBytes+=size;return result;
   }
   if(command.kind==='text'){this.ctx!.event('text',command.text);return {received:true};}
   if(command.kind==='session'){
    await this.ctx!.session(command.sessionId,command.turnId,command.model);
    this.broker.check(this.leaseId!,deviceId,token);return {received:true};
   }
   if(command.kind==='effective_model'){this.ctx!.event('effective_model',command.model);return {received:true};}
   if(command.kind==='effective_effort'){this.ctx!.event('effective_effort',command.effort);return {received:true};}
   if(command.kind==='usage'){this.ctx!.event('usage_evidence',JSON.stringify(command.evidence));return {received:true};}
   this.broker.finish(this.leaseId!,deviceId,token);this.done=true;clearInterval(this.timer);
   this.resolve!({output:command.output,stopped:command.stopped});return {received:true};
  }).finally(()=>{this.busy=false;});
  this.replies.set(command.sequence,{hash:fingerprint,promise});return promise;
 }
 async cancel(){
  if(this.done)return;
  const started=this.leaseId?this.broker.stop(this.leaseId):false;
  if(started)this.fail(new UncertainRunError('已撤销远程工具访问，实际停止仍待核实'));
  else{this.done=true;clearInterval(this.timer);this.resolve?.({output:'',stopped:true});}
 }
 close(){void this.cancel();}
}
