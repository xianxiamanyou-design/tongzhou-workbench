import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AgentGateway } from './agent-gateway.js';
import { AgentOAuth } from './agent-oauth.js';
import { agentMcp } from './agent-mcp.js';
import { agentClientSource, agentEnrollmentPrompt, agentGuide, agentSkill,agentRepairPrompt } from './agent-guide.js';
import { AGENT_CONFIGURATION_TARGETS } from '../../../packages/contracts/src/agent-gateway.js';
import { BoundedRateLimiter, validateServiceRequest, type ServiceProfile } from './service-profile.js';
import type { Engine } from './engine.js';
import type { Collab } from './collab.js';

declare module 'fastify' { interface FastifyContextConfig { agentMachine?:true } }
const machine={config:{agentMachine:true as const}};
const bearer=(req:FastifyRequest)=>{const value=req.headers.authorization;if(typeof value!=='string'||!/^Bearer [a-f0-9]{64}$/.test(value))throw Object.assign(Error('需要有效的Agent连接授权'),{statusCode:401});return value.slice(7);};

export function registerAgentGatewayRoutes(app:FastifyInstance,engine:Engine,collab:Collab,actor:(req:FastifyRequest)=>string,profile:ServiceProfile,port:number) {
  const origin=profile.publicOrigin??`http://127.0.0.1:${port}`;
  const gateway=new AgentGateway(engine,collab), oauth=new AgentOAuth(engine.store,gateway,origin), limiter=new BoundedRateLimiter();
  const limit=(req:FastifyRequest,kind:string,max=120)=>{if(!limiter.take(`${kind}:${validateServiceRequest(profile,req)}`,max,60_000))throw Object.assign(Error('请求过多，请稍后重试'),{statusCode:429});};
  app.addHook('onRequest',async req=>{if(req.routeOptions.config.agentMachine)limit(req,'agent',120);if(req.routeOptions.url?.startsWith('/oauth/'))limit(req,'oauth',40);});
  const principal=(req:FastifyRequest)=>gateway.authenticate(bearer(req));
  app.get('/api/agent-access/overview',async req=>({...gateway.overview(actor(req)),serviceOrigin:origin}));
  app.post('/api/agent-access/enrollments',async req=>{
    const owner=actor(req),e=gateway.prepare(owner,req.body),input=req.body as {name:string;agentLabel:string;configurationTarget?:string};
    // Two products may share the default connection nickname. Only the same
    // product AND nickname identify a resumable local collaboration profile.
    const clientLabel=createHash('sha256').update(JSON.stringify([owner,input.agentLabel.trim(),input.name.trim()])).digest('hex');
    return {...e,prompt:agentEnrollmentPrompt(origin,e,clientLabel,input.configurationTarget),urls:{skill:`${origin}/agent/skill.md`,guide:`${origin}/api/agent/v1/guide`,mcp:`${origin}/api/mcp`}};
  });
  app.post<{Params:{id:string}}>('/api/agent-access/connections/:id/revoke',async req=>gateway.revoke(actor(req),req.params.id));
  app.post<{Params:{id:string}}>('/api/agent-access/connections/:id/authorization',async(req,reply)=>{
    try{return gateway.authorizeConnection(actor(req),req.params.id,req.body);}
    catch(error){const e=error as {statusCode?:number;diagnosticCode?:string;message:string};if(e.statusCode===409&&/^TZ_AGENT_AUTHORIZATION_[A-Z_]+$/.test(e.diagnosticCode??''))return reply.code(409).send({error:e.message,diagnosticCode:e.diagnosticCode});throw error;}
  });
  app.post<{Params:{id:string}}>('/api/agent-access/connections/:id/repair-guide',async req=>{
    const owner=actor(req),connection=gateway.overview(owner).connections.find(c=>c.id===req.params.id&&c.state==='active');
    if(!connection)throw Object.assign(Error('原连接不存在或已撤销'),{statusCode:404});
    const input=z.object({target:z.enum(AGENT_CONFIGURATION_TARGETS)}).strict().parse(req.body);
    return {prompt:agentRepairPrompt(origin,connection,input.target),connectionId:connection.id};
  });
  app.post('/api/agent-access/jobs',async req=>gateway.assign(actor(req),req.body));
  app.post<{Params:{id:string}}>('/api/agent-access/jobs/:id/resolve',async req=>gateway.resolveJob(actor(req),req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/agent-access/proposals/:id/import',async req=>gateway.acceptProposal(actor(req),req.params.id));
  app.get<{Params:{id:string}}>('/api/agent-access/oauth/:id',async req=>{actor(req);return oauth.request(req.params.id);});
  for(const action of ['approve','deny'] as const)app.post<{Params:{id:string}}>(`/api/agent-access/oauth/:id/${action}`,async req=>oauth.decide(actor(req),req.params.id,req.body,action==='approve'));
  app.get('/agent/skill.md',async(_req,reply)=>reply.type('text/markdown; charset=utf-8').send(agentSkill(origin)));
  app.get('/agent/client.mjs',async(_req,reply)=>reply.type('text/javascript; charset=utf-8').send(agentClientSource()));
  app.get('/api/agent/v1/guide',machine,async()=>agentGuide(origin));
  app.post('/api/agent/v1/enrollments/claim',machine,async req=>{limit(req,'enrollment',15);return gateway.claim(req.body);});
  app.get('/api/agent/v1/identity',machine,async req=>gateway.identity(principal(req)));
  app.get('/api/agent/v1/capabilities',machine,async req=>gateway.identity(principal(req)));
  app.post('/api/agent/v1/configuration',machine,async req=>gateway.reportConfiguration(principal(req),req.body));
  app.get('/api/agent/v1/projects',machine,async req=>gateway.projects(principal(req)));
  app.get<{Params:{id:string}}>('/api/agent/v1/projects/:id',machine,async req=>gateway.readProject(principal(req),req.params.id));
  app.get<{Params:{taskId:string;versionId:string}}>('/api/agent/v1/versions/:taskId/:versionId',machine,async req=>gateway.readVersion(principal(req),req.params.taskId,req.params.versionId));
  app.get('/api/agent/v1/tasks',machine,async req=>gateway.jobs(principal(req)));
  app.get<{Params:{id:string};Querystring:{after?:string}}>('/api/agent/v1/document-tasks/:id/continuations',machine,async req=>
    gateway.continuations(principal(req),req.params.id,req.query.after===undefined?0:Number(req.query.after)));
  app.get<{Params:{id:string}}>('/api/agent/v1/tasks/:id',machine,async req=>gateway.job(principal(req),req.params.id));
  app.post<{Params:{id:string}}>('/api/agent/v1/tasks/:id/context',machine,async req=>gateway.readContext(principal(req),req.params.id,z.object({leaseId:z.guid()}).strict().parse(req.body).leaseId));
  for(const [action,method] of [['claim','claimJob'],['progress','progress'],['submit','submit'],['complete-reading','completeReading']] as const)
    app.post<{Params:{id:string}}>(`/api/agent/v1/tasks/:id/${action}`,machine,async req=>gateway[method](principal(req),req.params.id,req.body));
  for(const path of ['/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/api/mcp'])app.get(path,async()=>oauth.protectedResource());
  app.get('/.well-known/oauth-authorization-server',async()=>oauth.metadata());
  const oauthCall=(reply:any,fn:()=>unknown)=>{try{return fn();}catch(e){const error=e as any;reply.code(error.statusCode===429?429:400);return {error:error.oauthError??'invalid_request'};}};
  app.post('/oauth/register',async(req,reply)=>oauthCall(reply,()=>oauth.register(req.body)));
  app.get('/oauth/authorize',async(req,reply)=>{const result=oauthCall(reply,()=>oauth.authorize(req.query));return typeof result==='string'?reply.redirect(result):result;});
  // Encapsulated parser: browser APIs continue to require their existing JSON contract.
  app.register(async scope=>{
    scope.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string',bodyLimit:8192},(_req,body,done)=>{
      const params=new URLSearchParams(String(body)),record:Record<string,string>={};
      for(const [key,value] of params){if(Object.hasOwn(record,key))return done(Error('重复OAuth参数'));record[key]=value;}done(null,record);
    });
    scope.post('/oauth/token',async(req,reply)=>oauthCall(reply,()=>oauth.token(req.body)));
    scope.post('/oauth/revoke',async(req,reply)=>oauthCall(reply,()=>oauth.revoke(req.body)));
  });
  app.route({method:['GET','POST','DELETE'],url:'/api/mcp',...machine,handler:async(req,reply)=>{
    let p;try{p=oauth.authenticate(bearer(req));}catch{return reply.code(401).header('WWW-Authenticate',`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`).send({error:'需要通过同舟网页授权此MCP客户端'});}
    const headers=new Headers();for(const [key,value] of Object.entries(req.headers))if(typeof value==='string')headers.set(key,value);
    const response=await agentMcp(gateway,p,new Request(`${origin}/api/mcp`,{method:req.method,headers}),req.body);
    for(const [key,value] of Object.entries(response.headers))reply.header(key,value);
    return reply.code(response.status).send(response.body);
  }});
  return {gateway,oauth};
}
