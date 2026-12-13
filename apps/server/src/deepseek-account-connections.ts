import {createHash} from 'node:crypto';
import {mkdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {deepSeekAccountAuthorizationInput,deepSeekAccountConnectionInput,type DeepSeekAccountAuthorizationView} from '../../../packages/contracts/src/deepseek-connections.js';
import {prepareDeepSeekAccountAuthorization,type DeepSeekAccountAuthorization} from '../../worker/src/deepseek-account-authorization.js';
import {saveDeepSeekAccountSecret,discardDeepSeekAccountSecret} from '../../worker/src/deepseek-account-secrets.js';
import type {DeepSeekConnections} from './deepseek-connections.js';
import {id} from './store.js';

const kind='deepseek_account_authorization';
const lifetime=10*60*1000;
const pending=new Set(['starting','waiting-browser','unknown']);
type Attempt={id:string;ownerId:string;target?:string;connectionId:string;inputDigest:string;
  expectedConfigVersion?:number;expectedRevision?:number;expectedAccountId?:string;createdAt:string;expiresAt:string;
  state:DeepSeekAccountAuthorizationView['state'];accountId?:string;credentialId?:string;mayBeRunning?:boolean;
  reason?:'account-mismatch'|'storage-unavailable'|'configuration-changed'};
export type DeepSeekAccountServices={start?:(options:{privateRoot:string;timeoutMs:number;expectedAccountId?:string})=>Promise<DeepSeekAccountAuthorization>;
  save?:typeof saveDeepSeekAccountSecret;discard?:typeof discardDeepSeekAccountSecret;clock?:()=>number};
const conflict=(message:string)=>Object.assign(Error(message),{statusCode:409});

/** Authorization attempts and configuration receipts survive response loss.
 * Only the owner can obtain the temporary URL; grants never enter the store,
 * logs or browser. A restart never relaunches a previous helper. */
export class DeepSeekAccountConnections {
  private handles=new Map<string,DeepSeekAccountAuthorization>();
  private jobs=new Map<string,Promise<void>>();
  private cancellations=new Map<string,Promise<DeepSeekAccountAuthorizationView>>();
  private closed=false;
  constructor(private configs:DeepSeekConnections,private services:DeepSeekAccountServices={}){}
  private get store(){return this.configs.connections.engine.store;}
  private time(){return (this.services.clock??Date.now)();}
  private owned(actor:string,ref:string){
    z.guid().parse(ref);
    const a=this.store.get<Attempt>(kind,ref);
    if(a.ownerId!==actor)throw Object.assign(Error('不能查看或使用别人的DSH授权'),{statusCode:403});
    return a;
  }
  private view(a:Attempt):DeepSeekAccountAuthorizationView {
    const handle=this.handles.get(a.id);
    if(a.state!=='saved'&&a.state!=='cancelled'&&Date.parse(a.expiresAt)<=this.time())a={...a,state:'expired'};
    else if(pending.has(a.state)&&!this.jobs.has(a.id))a={...a,state:'unknown'};
    const snapshot=handle?.snapshot();
    const waiting=a.state==='starting'&&snapshot?.state==='waiting-browser';
    const state=waiting?'waiting-browser':a.state;
    const detail:Record<DeepSeekAccountAuthorizationView['state'],string>={
      starting:'正在准备独立授权；未读取桌面账号，未调用模型。',
      'waiting-browser':'请在这台Mac的浏览器打开官方授权页，使用本人选择的账号完成登录。',
      authorized:'独立授权已取得并加密保存；请核对账号和模型后保存连接。尚未验证真实任务。',
      saved:'此申请已保存到原连接；重新打开连接即可，未调用模型。',
      cancelled:'本次申请的保存资格已取消；原连接保持。宿主退出仍以实际观察为准。',
      expired:'本次申请已过期，不能再保存；原连接保持。',
      failed:'独立授权准备失败，未改原连接；请检查已安装的DSH，再明确发起新申请。',
      unknown:'原授权结果或宿主退出待核实；不会重放申请。请等待原申请到期后再重新授权。',
    };
    const reasons={'account-mismatch':'本次登录账号与原连接不同；未保存授权、未切换账号，请使用原账号重新授权。',
      'storage-unavailable':'账号授权凭据未能安全保存；原连接保持，请检查本机私有数据目录后重新授权。',
      'configuration-changed':'原连接在授权期间发生变化，未覆盖新设置；请重新打开原连接核对。'};
    return{id:a.id,state,expiresAt:a.expiresAt,detail:state==='failed'&&a.reason?reasons[a.reason]:detail[state],
      ...(state==='authorized'||state==='saved'?{accountId:a.accountId}:{}),
      ...(state==='saved'?{connectionId:a.connectionId}:{}),
      ...(waiting?{authorizeUrl:snapshot.authorizeUrl}:{}),
    };
  }
  status(actor:string,ref:string){return this.view(this.owned(actor,ref));}
  latest(actor:string,target?:string){
    if(target)this.configs.connections.get(target,actor);
    // Store.all is insertion ordered: clock changes or same-millisecond
    // attempts must not hide the newest request behind an older saved one.
    const a=this.store.all<Attempt>(kind).filter(a=>a.ownerId===actor&&a.target===target).at(-1);
    return a?this.view(a):null;
  }
  begin(actor:string,raw:unknown){
    if(this.closed)throw conflict('服务正在关闭，未开始新授权');
    const d=deepSeekAccountAuthorizationInput.parse(raw);
    const digest=createHash('sha256').update(JSON.stringify(d)).digest('hex');
    const existing=this.store.all<Attempt>(kind).find(a=>a.id===d.clientRequestId);
    if(existing){
      if(existing.ownerId!==actor||existing.inputDigest!==digest)throw conflict('同一申请的账号或内容已改变，未重放');
      return this.view(existing);
    }
    const before=this.configs.validate(actor,d.target,d,'deepseek-account');
    for(const a of this.store.all<Attempt>(kind).filter(a=>a.ownerId===actor)){
      if(this.jobs.has(a.id)||((pending.has(a.state)||a.mayBeRunning)&&this.time()<Date.parse(a.expiresAt)+30000)||
        a.state==='authorized'&&this.time()<Date.parse(a.expiresAt))
        throw conflict('已有DSH授权申请，请先查回原结果、保存或取消；不会重复启动');
    }
    const a:Attempt={id:d.clientRequestId,ownerId:actor,target:d.target,connectionId:before?.id??id(),inputDigest:digest,
      expectedConfigVersion:d.expectedConfigVersion,expectedRevision:d.expectedRevision,expectedAccountId:before?.deepseekAccount?.accountId,
      createdAt:new Date(this.time()).toISOString(),expiresAt:new Date(this.time()+lifetime).toISOString(),state:'starting',mayBeRunning:true};
    this.store.put(kind,a);
    // The first continuation is deferred until the durable attempt exists and
    // jobs is populated; duplicate requests cannot launch another process.
    const job=Promise.resolve().then(()=>this.run(a,JSON.stringify(before))).finally(()=>{this.jobs.delete(a.id);this.handles.delete(a.id);});
    this.jobs.set(a.id,job);void job.catch(()=>{});
    return this.view(a);
  }
  private async run(a:Attempt,before:string|undefined){
    const engine=this.configs.connections.engine;
    let ref:string|undefined,committed=false,handle:DeepSeekAccountAuthorization|undefined,reason:Attempt['reason'];
    const check=()=>{
      if(this.closed||this.owned(a.ownerId,a.id).state!=='starting'||this.time()>=Date.parse(a.expiresAt))throw Error('申请已关闭');
      try{if(JSON.stringify(this.configs.validate(a.ownerId,a.target,a,'deepseek-account'))!==before)throw Error('原连接已改变');}
      catch(e){reason='configuration-changed';throw e;}
    };
    try{
      check();
      if(engine.simulated&&!this.services.start)throw Error('模拟环境禁止启动真实账号授权');
      const directory=join(engine.root,'dsh-authorization');
      await mkdir(directory,{mode:0o700,recursive:true});
      if(await realpath(directory)!==directory)throw Error('授权目录不是规范的独立目录');
      check();
      handle=await (this.services.start??(async options=>{const prepared=await prepareDeepSeekAccountAuthorization(options);check();return prepared.start();}))({
        privateRoot:directory,timeoutMs:lifetime,expectedAccountId:a.expectedAccountId});
      this.handles.set(a.id,handle);
      try{check();}catch(e){await handle.cancel();throw e;}
      const grant=await handle.result;
      if(!this.closed)this.store.put(kind,{...this.owned(a.ownerId,a.id),mayBeRunning:false});
      check();
      if(a.expectedAccountId!==undefined&&a.expectedAccountId!==grant.accountId){reason='account-mismatch';throw Error('账号不匹配');}
      try{ref=await (this.services.save??saveDeepSeekAccountSecret)(engine.root,grant,{ownerId:a.ownerId,connectionId:a.connectionId});}
      catch(e){reason='storage-unavailable';throw e;}
      check();
      this.store.put(kind,{...a,state:'authorized',accountId:grant.accountId,credentialId:ref,mayBeRunning:false});committed=true;
    }catch(error){
      if(!this.closed){
        let latest=this.owned(a.ownerId,a.id);
        if((error as {dshAuthorizationClosed?:boolean})?.dshAuthorizationClosed===true){
          latest={...latest,mayBeRunning:false};
          if((error as {code?:string}).code==='DSH_ACCOUNT_MISMATCH')reason='account-mismatch';
        }
        if(latest.state==='starting')this.store.put(kind,{...latest,state:handle&&latest.mayBeRunning?'unknown':'failed',mayBeRunning:!!handle&&latest.mayBeRunning,reason});
      }
    }finally{
      if(ref&&!committed)await (this.services.discard??discardDeepSeekAccountSecret)(engine.root,ref);
    }
  }
  async cancel(actor:string,ref:string){
    this.owned(actor,ref);
    const pending=this.cancellations.get(ref);if(pending)return pending;
    const job=this.cancelOnce(actor,ref).finally(()=>this.cancellations.delete(ref));
    this.cancellations.set(ref,job);return job;
  }
  private async cancelOnce(actor:string,ref:string){
    const a=this.owned(actor,ref);
    if(a.state==='saved')throw conflict('此申请已经保存；请在原连接管理权限，不能撤销成未保存');
    this.store.put(kind,{...a,state:'cancelled'});
    // This revokes local consumption immediately. It never logs out the user's
    // desktop account and never claims an unobserved process has stopped.
    const results=await Promise.allSettled([
      this.handles.get(ref)?.cancel().then(()=>{if(!this.closed)this.store.put(kind,{...this.owned(actor,ref),mayBeRunning:false});}),
      a.credentialId?(this.services.discard??discardDeepSeekAccountSecret)(this.configs.connections.engine.root,a.credentialId).then(()=>{
        if(!this.closed)this.store.put(kind,{...this.owned(actor,ref),credentialId:undefined});
      }):undefined,
    ]);
    if(results.some(r=>r.status==='rejected'))throw conflict('申请已撤销保存资格，但清理结果待核实；原连接保留');
    return this.status(actor,ref);
  }
  async save(actor:string,raw:unknown,target?:string){
    if(this.closed)throw conflict('服务正在关闭，未保存新配置');
    const d=deepSeekAccountConnectionInput.parse(raw);
    return this.configs.saveAccount(actor,d,target,()=>{
      const before=this.configs.validate(actor,target,d,'deepseek-account');
      if(!d.authorizationId){
        if(!before?.deepseek||!before.deepseekAccount||before.deepseekAccount.connectionId!==before.id)
          throw conflict('此原连接尚未绑定独立账号，请先完成官方授权；不读取桌面凭据');
        return{...before.deepseekAccount,credentialId:before.deepseek.credentialId,commit:()=>{}};
      }
      const a=this.owned(actor,d.authorizationId);
      const validate=()=>{
        const current=this.owned(actor,a.id);
        if(current.state!=='authorized'||!a.credentialId||!a.accountId||current.credentialId!==a.credentialId||
          this.time()>=Date.parse(a.expiresAt)||a.target!==target||
          a.expectedConfigVersion!==d.expectedConfigVersion||a.expectedRevision!==d.expectedRevision||
          before?.deepseekAccount&&before.deepseekAccount.accountId!==a.accountId)
          throw conflict('授权已改变、过期或不属于这个原连接；未保存');
      };
      validate();
      return{credentialId:a.credentialId!,accountId:a.accountId!,connectionId:a.connectionId,
        commit:()=>{validate();this.store.put(kind,{...a,state:'saved',credentialId:undefined});}};
    });
  }
  async close(){
    this.closed=true;
    for(const a of this.store.all<Attempt>(kind))if(this.jobs.has(a.id)&&a.state==='starting')this.store.put(kind,{...a,state:'unknown'});
    await Promise.allSettled([...this.handles.values()].map(h=>h.cancel()));
  }
}
