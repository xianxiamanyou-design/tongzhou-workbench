import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {Store} from './store.js';
import {deviceClaimSchema,deviceHeartbeatSchema,type DeviceView} from '../../../packages/contracts/src/devices.js';
import {deviceConnectRequestSchema} from '../../../packages/contracts/src/connection-onboarding.js';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const equal=(a:string,b:string)=>a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const fail=(message:string,statusCode=403)=>Object.assign(Error(message),{statusCode});
const tokenSchema=z.string().regex(/^[a-f0-9]{64}$/);
type RegistrationIntent=z.infer<typeof deviceConnectRequestSchema>;
interface Pairing {id:string;ownerId:string;tokenHash:string;expiresAt:number;epoch:string;deviceId?:string;closed:boolean;registrationIntent?:RegistrationIntent}
interface Device {
 id:string;ownerId:string;tokenHash:string;name:string;platform:string;arch:string;clientVersion:string;
 state:'awaiting_approval'|'active'|'revoked';createdAt:number;expiresAt:number;
 pairingId:string;confirmationCode:string;lastSeenAt?:number;lastSequence:number;seenEpoch?:string;
}

/** Pairing domain only. No public network listener or task dispatch is enabled here. */
export class Devices {
 private readonly epoch=randomUUID();
 constructor(private store:Store,private clock:()=>number=Date.now,private onRevoked:()=>void=()=>{}){}
 private user(actor:string){
  let user:{disabledAt?:string};try{user=this.store.get('user',actor);}catch{throw fail('账号不可用');}
  if(user.disabledAt)throw fail('账号不可用');
 }
 private device(id:string){try{return this.store.get<Device>('execution_device',id);}catch{throw fail('设备不可用');}}
 private owned(id:string,actor:string){this.user(actor);const d=this.device(id);if(d.ownerId!==actor)throw fail('设备不可用');return d;}
 private pairingValid(p:Pairing){return !p.closed&&p.epoch===this.epoch&&p.expiresAt>this.clock();}
 private view(d:Device):DeviceView{
  const pair=this.store.get<Pairing>('device_pairing',d.pairingId);
  return {id:d.id,name:d.name,platform:d.platform,arch:d.arch,clientVersion:d.clientVersion,state:d.state,
   online:d.state==='active'&&d.expiresAt>this.clock()&&d.seenEpoch===this.epoch&&d.lastSeenAt!==undefined&&this.clock()-d.lastSeenAt<75_000,
   createdAt:new Date(d.createdAt).toISOString(),expiresAt:new Date(d.expiresAt).toISOString(),
   ...(d.lastSeenAt!==undefined?{lastSeenAt:new Date(d.lastSeenAt).toISOString()}:{}),
   canApprove:d.state==='awaiting_approval'&&this.pairingValid(pair),
   ...(d.state==='awaiting_approval'?{approvalExpiresAt:new Date(pair.expiresAt).toISOString()}:{}),
   ...(d.state==='awaiting_approval'&&this.pairingValid(pair)?{confirmationCode:d.confirmationCode}:{}),executionAuthorized:false};
 }
 list(actor:string){this.user(actor);return this.store.all<Device>('execution_device').filter(d=>d.ownerId===actor).map(d=>this.view(d));}
 begin(actor:string,intent?:RegistrationIntent){
  this.user(actor);
  const registrationIntent=intent===undefined?undefined:deviceConnectRequestSchema.parse(intent);
  return this.store.transaction(()=>{
   if(this.store.all<Device>('execution_device').filter(d=>d.ownerId===actor&&d.state==='active'&&d.expiresAt>this.clock()).length>=10)throw fail('最多配对10台设备',409);
   // A new attempt invalidates the previous pending ticket, not existing devices.
   for(const p of this.store.all<Pairing>('device_pairing').filter(p=>p.ownerId===actor&&!p.closed))this.store.put('device_pairing',{...p,closed:true});
   const token=randomBytes(32).toString('hex'),expiresAt=this.clock()+5*60_000;
   const pairing=this.store.put<Pairing>('device_pairing',{id:randomUUID(),ownerId:actor,tokenHash:hash(token),expiresAt,epoch:this.epoch,closed:false,...(registrationIntent?{registrationIntent}:{})});
   return {pairingId:pairing.id,pairingToken:token,expiresAt:new Date(expiresAt).toISOString()};
  });
 }
 claim(raw:unknown){
  const input=deviceClaimSchema.parse(raw);
  return this.store.transaction(()=>{
   const p=this.store.all<Pairing>('device_pairing').find(p=>equal(p.tokenHash,hash(input.pairingToken)));
   if(!p||!this.pairingValid(p))throw fail('配对凭证无效或过期');this.user(p.ownerId);
   if(p.registrationIntent&&p.registrationIntent.name!==input.name)throw fail('配对设备名称与连接票据不一致');
   if(p.deviceId){
    const existing=this.device(p.deviceId);
    if(!equal(existing.tokenHash,hash(input.deviceToken))||existing.state!=='awaiting_approval'||existing.name!==input.name||existing.platform!==input.platform||existing.arch!==input.arch||existing.clientVersion!==input.clientVersion)throw fail('配对凭证已使用');
    return {deviceId:existing.id,confirmationCode:existing.confirmationCode,state:existing.state};
   }
   if(this.store.all<Device>('execution_device').some(d=>equal(d.tokenHash,hash(input.deviceToken))))throw fail('请为新设备生成独立凭证');
   const d:Device={id:randomUUID(),ownerId:p.ownerId,tokenHash:hash(input.deviceToken),name:input.name,platform:input.platform,arch:input.arch,clientVersion:input.clientVersion,
    state:'awaiting_approval',createdAt:this.clock(),expiresAt:this.clock()+30*24*60*60_000,pairingId:p.id,confirmationCode:randomBytes(4).toString('hex').toUpperCase(),lastSequence:0};
   this.store.put('execution_device',d);this.store.put('device_pairing',{...p,deviceId:d.id});
   return {deviceId:d.id,confirmationCode:d.confirmationCode,state:d.state};
  });
 }
 assertRegistrationIntent(deviceId:string,agent:string,name:string){
  const d=this.device(deviceId),p=this.store.get<Pairing>('device_pairing',d.pairingId);
  if(p.registrationIntent&&(p.registrationIntent.agent!==agent||p.registrationIntent.name!==name))
   throw fail('配对连接意图与登记不一致，请重新添加连接');
  return !!p.registrationIntent;
 }
 approve(actor:string,id:string,code:unknown){
  const parsed=z.string().regex(/^[A-F0-9]{8}$/).parse(code);
  return this.store.transaction(()=>{
   const d=this.owned(id,actor),p=this.store.get<Pairing>('device_pairing',d.pairingId);
   if(!equal(d.confirmationCode,parsed))throw fail('设备核对码不一致');
   if(d.state==='active')return this.view(d);
   if(d.state!=='awaiting_approval'||!this.pairingValid(p))throw fail('配对已结束，请重新发起');
   this.store.put('device_pairing',{...p,closed:true});
   return this.view(this.store.put<Device>('execution_device',{...d,state:'active'}));
  });
 }
 authenticate(id:string,token:unknown){
  const parsed=tokenSchema.safeParse(token);if(!parsed.success)throw fail('设备认证失败',401);
  const d=this.device(id);this.user(d.ownerId);
  if(d.state!=='active'||d.expiresAt<=this.clock()||!equal(d.tokenHash,hash(parsed.data)))throw fail('设备认证失败',401);
  return {deviceId:d.id,ownerId:d.ownerId,lastSequence:d.lastSequence,expiresAt:new Date(d.expiresAt).toISOString(),executionAuthorized:false as const};
 }
 /** Read-only recovery hint for this exact token. Pending/revoked tokens are
  * still rejected by authenticate(), registration and task dispatch. */
 onboardingStatus(id:string,token:unknown){
  const parsed=tokenSchema.safeParse(token);if(!parsed.success)throw fail('设备认证失败',401);
  const d=this.device(id);
  if(!equal(d.tokenHash,hash(parsed.data)))throw fail('设备认证失败',401);
  this.user(d.ownerId);
  const pairing=this.store.get<Pairing>('device_pairing',d.pairingId);
  return {deviceId:d.id,state:d.state,canConfirm:d.state==='awaiting_approval'&&this.pairingValid(pairing),
   expiresAt:new Date(d.state==='awaiting_approval'?pairing.expiresAt:d.expiresAt).toISOString()};
 }
 heartbeat(id:string,token:unknown,raw:unknown){
  const {sequence}=deviceHeartbeatSchema.parse(raw);
  return this.store.transaction(()=>{
   this.authenticate(id,token);const d=this.device(id);
   // Replays cannot revive an offline device; reconnect obtains the last sequence.
   if(sequence<=d.lastSequence)throw fail('心跳序号过期',409);
   return this.view(this.store.put<Device>('execution_device',{...d,lastSequence:sequence,lastSeenAt:this.clock(),seenEpoch:this.epoch}));
  });
 }
 revoke(actor:string,id:string){
  const view=this.store.transaction(()=>{
   const d=this.owned(id,actor),p=this.store.get<Pairing>('device_pairing',d.pairingId);this.store.put('device_pairing',{...p,closed:true});
   for(const c of this.store.all<any>('agent_connection').filter(c=>c.deviceId===id&&c.deviceLocalConnectionId)){
    this.store.put('agent_connection',{...c,state:c.state==='archived'?'archived':'disabled',health:'unchecked',deviceGrant:undefined,configVersion:(c.configVersion??1)+1});
    for(const r of this.store.all<any>('execution_request').filter(r=>r.connectionId===c.id&&r.state==='pending'))this.store.put('execution_request',{...r,state:'cancelled',closeReason:'所属设备身份已撤销'});
   }
   return this.view(this.store.put<Device>('execution_device',{...d,state:'revoked',seenEpoch:undefined}));
  });this.onRevoked();return view;
 }
 cancelPairing(actor:string,id:string){
  this.user(actor);return this.store.transaction(()=>{const p=this.store.get<Pairing>('device_pairing',id);if(p.ownerId!==actor)throw fail('配对不可用');this.store.put('device_pairing',{...p,closed:true});});
 }
 /** Must be called by restore, never by normal server restart. */
 invalidateRestoredCredentials(){
  this.store.transaction(()=>{
   for(const p of this.store.all<Pairing>('device_pairing'))this.store.put('device_pairing',{...p,closed:true});
   for(const d of this.store.all<Device>('execution_device'))this.store.put('execution_device',{...d,state:'revoked',tokenHash:hash(randomBytes(32).toString('hex')),seenEpoch:undefined});
  });
 }
}
