import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from './store.js';
import { agentWorkPolicyShape, validateAgentWorkPolicy, type AgentGateway } from './agent-gateway.js';
import { AGENT_GATEWAY_SCOPES } from '../../../packages/contracts/src/agent-gateway.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('hex');
const fail = (error = 'invalid_request') => { throw Object.assign(Error(error), { statusCode: 400, oauthError: error }); };
const scopes = z.array(z.enum(AGENT_GATEWAY_SCOPES)).min(1).max(4);
const parseScopes = (value: string) => scopes.parse([...new Set(value.split(' ').filter(Boolean))]);
const expiry = (at: number, duration: number) => new Date(at + duration).toISOString();
type Client = {id:string;clientName:string;redirectUris:string[];createdAt:string;expiresAt:string;connections?:{ownerId:string;connectionId:string}[]};
type RequestRecord = {id:string;clientId:string;redirectUri:string;state?:string;challenge:string;resource:string;scopes:string[];expiresAt:string;used?:boolean};
type Code = {id:string;clientId:string;redirectUri:string;challenge:string;resource:string;connectionId:string;scopes:string[];expiresAt:string;authorizationRevision?:number};
type Token = {id:string;clientId:string;connectionId:string;resource:string;scopes:string[];expiresAt:string;familyId:string;familyExpiresAt:string;authorizationRevision?:number};

/** Public clients use authorization code + S256 PKCE. Project selection and
 * approval remain in the platform's authenticated, CSRF-protected UI. */
export class AgentOAuth {
  readonly resource: string;
  constructor(readonly store: Store, readonly gateway: AgentGateway, readonly origin: string, readonly clock = Date.now) {
    this.resource = `${origin}/api/mcp`;
  }
  metadata() { return { issuer:this.origin, authorization_endpoint:`${this.origin}/oauth/authorize`, token_endpoint:`${this.origin}/oauth/token`, registration_endpoint:`${this.origin}/oauth/register`, revocation_endpoint:`${this.origin}/oauth/revoke`, response_types_supported:['code'], grant_types_supported:['authorization_code','refresh_token'], token_endpoint_auth_methods_supported:['none'], code_challenge_methods_supported:['S256'], scopes_supported:AGENT_GATEWAY_SCOPES }; }
  protectedResource() { return { resource:this.resource, authorization_servers:[this.origin], scopes_supported:AGENT_GATEWAY_SCOPES, bearer_methods_supported:['header'] }; }
  private get<T extends {expiresAt:string}>(kind:string,id:string):T {
    const r = this.store.all<T & {id:string}>(kind).find(r=>r.id===id);
    if (!r || Date.parse(r.expiresAt)<=this.clock()) return fail('invalid_grant');
    return r;
  }
  private trim(kind:string, max=500) {
    for (const r of this.store.all<{id:string;expiresAt:string}>(kind)) if (Date.parse(r.expiresAt)<=this.clock()) this.store.delete(kind,r.id);
    if (this.store.all(kind).length>=max) fail('temporarily_unavailable');
  }
  private boundPrincipal(record:{connectionId:string;authorizationRevision?:number}) {
    const principal=this.gateway.principalForConnection(record.connectionId),revision=record.authorizationRevision??0;
    if(!Number.isSafeInteger(revision)||revision<0||this.gateway.identity(principal).connection.authorizationRevision!==revision)fail('invalid_grant');
    // Keep the binding through later async MCP tool execution, not only HTTP authentication.
    return {...principal,authorizationRevision:revision};
  }
  register(raw:unknown) {
    const input=z.object({client_name:z.string().trim().min(1).max(100).default('MCP 客户端'),redirect_uris:z.array(z.string().max(2048)).min(1).max(8),grant_types:z.array(z.enum(['authorization_code','refresh_token'])).optional(),response_types:z.array(z.literal('code')).optional(),token_endpoint_auth_method:z.literal('none').optional()}).passthrough().parse(raw);
    for (const uri of input.redirect_uris) {
      let u:URL;try{u=new URL(uri);}catch{return fail('invalid_redirect_uri');}
      if(u.username||u.password||u.hash||!(u.protocol==='https:'||(u.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(u.hostname)))) fail('invalid_redirect_uri');
    }
    this.trim('agent_oauth_client');
    const client:Client={id:randomUUID(),clientName:input.client_name,redirectUris:[...new Set(input.redirect_uris)],createdAt:new Date(this.clock()).toISOString(),expiresAt:expiry(this.clock(),90*86400_000)};
    this.store.put('agent_oauth_client',client);
    return {client_id:client.id,client_name:client.clientName,redirect_uris:client.redirectUris,token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']};
  }
  authorize(raw:unknown) {
    const q=z.object({client_id:z.guid(),redirect_uri:z.string().max(2048),response_type:z.literal('code'),code_challenge:z.string().regex(/^[A-Za-z0-9_-]{43}$/),code_challenge_method:z.literal('S256'),resource:z.string().url(),scope:z.string().max(200),state:z.string().max(1024).optional()}).strict().parse(raw);
    const client=this.get<Client>('agent_oauth_client',q.client_id);
    if(!client.redirectUris.includes(q.redirect_uri)) fail('invalid_redirect_uri');
    if(q.resource!==this.resource) fail('invalid_target');
    const requested=parseScopes(q.scope);this.trim('agent_oauth_request');
    const r:RequestRecord={id:randomUUID(),clientId:client.id,redirectUri:q.redirect_uri,state:q.state,challenge:q.code_challenge,resource:q.resource,scopes:requested,expiresAt:expiry(this.clock(),15*60_000)};
    this.store.put('agent_oauth_request',r);
    return `${this.origin}/agent?oauth_request=${r.id}`;
  }
  request(id:string) {
    const r=this.get<RequestRecord>('agent_oauth_request',z.guid().parse(id));if(r.used)fail('invalid_grant');
    const client=this.get<Client>('agent_oauth_client',r.clientId);
    return {clientName:client.clientName,redirectOrigin:new URL(r.redirectUri).origin,requestedScopes:r.scopes,expiresAt:r.expiresAt};
  }
  decide(actor:string,id:string,raw:unknown,approve:boolean) {
    return this.store.transaction(()=>{
      const r=this.get<RequestRecord>('agent_oauth_request',z.guid().parse(id));if(r.used)fail('invalid_grant');
      const client=this.get<Client>('agent_oauth_client',r.clientId), url=new URL(r.redirectUri);
      if(r.state!==undefined)url.searchParams.set('state',r.state);
      if(approve) {
        const input=z.object({projectIds:z.array(z.string()).max(100),scopes,...agentWorkPolicyShape}).strict().superRefine(validateAgentWorkPolicy).parse(raw);
        if(input.scopes.some(s=>!r.scopes.includes(s)))fail('invalid_scope');
        const same=(a:string[],b:string[])=>JSON.stringify([...new Set(a)].sort())===JSON.stringify([...new Set(b)].sort());
        let connectionId=client.connections?.filter(c=>c.ownerId===actor).find(c=>{
          try {const p=this.gateway.principalForConnection(c.connectionId),identity=this.gateway.identity(p);return p.ownerId===actor&&same(identity.connection.projectIds,input.projectIds)&&same(identity.connection.scopes,input.scopes)&&(identity.connection.projectScope??'selected')===(input.projectScope??'selected')&&(identity.connection.dataAccess??'project')===(input.dataAccess??'project')&&(input.projectScope==='all-accessible'||same(identity.projects.map(project=>project.id),input.projectIds))&&(input.dataAccess==='task'||input.scopes.every(scope=>scope==='project.read')||identity.projects.every(project=>project.canWrite));}
          catch{return false;}
        })?.connectionId;
        if(!connectionId) {
          const enrollment=this.gateway.prepare(actor,{name:client.clientName,agentLabel:client.clientName,...input});
          const result=this.gateway.claim({enrollmentId:enrollment.enrollmentId,token:enrollment.token,clientId:randomUUID(),clientSecret:secret(),platform:'other'});
          connectionId=result.connection.id;
          const connections=[...(client.connections??[]),{ownerId:actor,connectionId}];
          if(connections.length>100)fail('temporarily_unavailable');
          this.store.put('agent_oauth_client',{...client,connections,expiresAt:'9999-12-31T23:59:59.999Z'});
        }
        const code=secret();this.trim('agent_oauth_code');
        const revision=this.gateway.identity(this.gateway.principalForConnection(connectionId)).connection.authorizationRevision??0;
        this.store.put<Code>('agent_oauth_code',{id:digest(code),clientId:client.id,redirectUri:r.redirectUri,challenge:r.challenge,resource:r.resource,scopes:input.scopes,connectionId,authorizationRevision:revision,expiresAt:expiry(this.clock(),5*60_000)});
        url.searchParams.set('code',code);
      } else url.searchParams.set('error','access_denied');
      this.store.put('agent_oauth_request',{...r,used:true});
      return {redirectUrl:url.href};
    });
  }
  token(raw:unknown) {
    const q=z.object({grant_type:z.enum(['authorization_code','refresh_token']),client_id:z.guid(),resource:z.string().url(),code:z.string().max(256).optional(),redirect_uri:z.string().max(2048).optional(),code_verifier:z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).optional(),refresh_token:z.string().max(256).optional()}).strict().parse(raw);
    this.get<Client>('agent_oauth_client',q.client_id);
    if(q.resource!==this.resource)fail('invalid_target');
    if(q.grant_type==='refresh_token'&&q.refresh_token) {
      const used=this.store.all<Token>('agent_oauth_used_refresh').find(t=>t.id===digest(q.refresh_token!)&&t.clientId===q.client_id);
      if(used) {
        for(const kind of ['agent_oauth_access','agent_oauth_refresh'])for(const t of this.store.all<Token>(kind))if(t.familyId===used.familyId)this.store.delete(kind,t.id);
        return fail('invalid_grant');
      }
    }
    return this.store.transaction(()=>{
      let record:Pick<Token,'clientId'|'connectionId'|'resource'|'scopes'|'familyId'|'familyExpiresAt'|'authorizationRevision'>;
      if(q.grant_type==='authorization_code') {
        if(!q.code||!q.code_verifier||!q.redirect_uri) return fail();
        const c=this.get<Code>('agent_oauth_code',digest(q.code));
        if(c.clientId!==q.client_id||c.redirectUri!==q.redirect_uri||c.resource!==q.resource||createHash('sha256').update(q.code_verifier).digest('base64url')!==c.challenge)fail('invalid_grant');
        this.boundPrincipal(c);
        this.store.delete('agent_oauth_code',c.id);
        record={clientId:c.clientId,connectionId:c.connectionId,resource:c.resource,scopes:c.scopes,authorizationRevision:c.authorizationRevision??0,familyId:randomUUID(),familyExpiresAt:expiry(this.clock(),30*86400_000)};
      } else {
        if(!q.refresh_token)return fail();
        const r=this.get<Token>('agent_oauth_refresh',digest(q.refresh_token));
        if(r.clientId!==q.client_id||r.resource!==q.resource)fail('invalid_grant');
        this.boundPrincipal(r);
        this.trim('agent_oauth_used_refresh',10000);
        this.store.delete('agent_oauth_refresh',r.id);
        this.store.put('agent_oauth_used_refresh',r);record=r;
      }
      const access=secret(),refresh=secret();
      this.trim('agent_oauth_access',5000);this.trim('agent_oauth_refresh',5000);
      this.store.put<Token>('agent_oauth_access',{...record,id:digest(access),expiresAt:expiry(this.clock(),3600_000)});
      this.store.put<Token>('agent_oauth_refresh',{...record,id:digest(refresh),expiresAt:record.familyExpiresAt});
      return {access_token:access,token_type:'Bearer',expires_in:3600,refresh_token:refresh,scope:record.scopes.join(' ')};
    });
  }
  authenticate(bearer:string) {
    const r=this.get<Token>('agent_oauth_access',digest(bearer));
    if(r.resource!==this.resource)fail('invalid_target');
    this.get<Client>('agent_oauth_client',r.clientId);
    return this.boundPrincipal(r);
  }
  revoke(raw:unknown) {
    const q=z.object({token:z.string().max(256),client_id:z.guid(),token_type_hint:z.enum(['access_token','refresh_token']).optional()}).strict().parse(raw);
    const r=[...this.store.all<Token>('agent_oauth_access'),...this.store.all<Token>('agent_oauth_refresh')].find(t=>t.id===digest(q.token)&&t.clientId===q.client_id);
    if(r)for(const kind of ['agent_oauth_access','agent_oauth_refresh'])for(const t of this.store.all<Token>(kind))if(t.familyId===r.familyId)this.store.delete(kind,t.id);
    return {};
  }
}
