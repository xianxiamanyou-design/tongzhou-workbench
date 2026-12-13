import { randomBytes, createHash } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { Auth } from './auth.js';
import { id, now } from './store.js';
import type { SocialLimits } from './social-limits.js';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export interface AccountInvitation { id: string; ownerId: string; label: string; tokenHash: string; createdAt: string; expiresAt: string; state: 'pending'|'used'|'revoked'; usedById?: string }
const denied = () => Object.assign(Error('邀请不存在、已失效或无权访问'), {statusCode:404});
export class AccountInvitations {
  constructor(public auth: Auth, public limits: SocialLimits) {}
  owner(actor: string) { if(actor !== 'local-owner' || !this.auth.users().some(u=>u.id===actor&&!u.disabledAt)) throw denied(); }
  list(actor: string) { this.owner(actor); return this.auth.store.all<AccountInvitation>('account_invitation').map(({tokenHash,...safe})=>safe); }
  create(actor: string, input: unknown) {
    this.owner(actor);
    const data=z.object({label:z.string().trim().max(60).default('朋友试用邀请')}).strict().parse(input);
    if(this.auth.users().length>=this.limits.maxAccounts)throw Object.assign(Error('内测账号已满，请先调整服务容量'),{statusCode:409});
    if(this.list(actor).filter(x=>x.state==='pending'&&Date.parse(x.expiresAt)>Date.now()).length>=20)throw Object.assign(Error('未使用邀请过多，请先撤销旧邀请'),{statusCode:409});
    const token=randomBytes(24).toString('hex');
    const record=this.auth.store.put<AccountInvitation>('account_invitation',{id:id(),ownerId:actor,label:data.label,tokenHash:digest(token),createdAt:now(),expiresAt:new Date(Date.now()+7*86400_000).toISOString(),state:'pending'});
    return {id:record.id,token,linkPath:`/#join/${token}`,expiresAt:record.expiresAt};
  }
  valid(token: string) {
    if(!/^[a-f0-9]{48}$/.test(token))throw denied();
    const invite=this.auth.store.all<AccountInvitation>('account_invitation').find(x=>x.tokenHash===digest(token));
    if(!invite||invite.state!=='pending'||Date.parse(invite.expiresAt)<=Date.now())throw denied();
    this.owner(invite.ownerId);return invite;
  }
  preview(token:string) { const invite=this.valid(token); return {label:invite.label,expiresAt:invite.expiresAt,capacityAvailable:this.auth.users().length<this.limits.maxAccounts,disclosure:'此邀请仅用于创建同舟账号，不会自动加入项目、成为好友或授权 AI。'}; }
  accept(input: unknown) {
    const data=z.object({token:z.string().length(48),username:z.string(),password:z.string()}).strict().parse(input);
    return this.auth.store.transaction(()=>{
      const invite=this.valid(data.token),user=this.auth.registerInvited(data.username,data.password);
      this.auth.store.put('account_invitation',{...invite,state:'used',usedById:user.id});
      return {user:this.auth.selfUser(user),...this.auth.createSession(user.id)};
    });
  }
  revoke(actor:string,key:string) { this.owner(actor);const value=this.auth.store.get<AccountInvitation>('account_invitation',key);if(value.ownerId!==actor)throw denied();if(value.state==='pending')this.auth.store.put('account_invitation',{...value,state:'revoked'});return {done:true}; }
}
export function registerAccountInvitationRoutes(app:FastifyInstance, invitations:AccountInvitations, access:{userId:(req:any)=>string;identity:(req:any)=>ReturnType<Auth['session']>;setSession:(reply:any,token:string)=>unknown}) {
  app.get('/api/social/limits',async()=>invitations.limits);
  app.get('/api/account-invitations',async req=>invitations.list(access.userId(req)));
  app.post('/api/account-invitations',async req=>invitations.create(access.userId(req),req.body));
  app.post('/api/account-invitations/:id/revoke',async req=>invitations.revoke(access.userId(req),(req.params as any).id));
  app.post('/api/account-invitations/preview',async req=>invitations.preview(z.object({token:z.string().length(48)}).strict().parse(req.body).token));
  app.post('/api/account-invitations/accept',async(req,reply)=>{
    if(access.identity(req))throw Object.assign(Error('你已经登录，请先退出再使用建号邀请'),{statusCode:409});
    const {token,...result}=invitations.accept(req.body);access.setSession(reply,token);return result;
  });
}
