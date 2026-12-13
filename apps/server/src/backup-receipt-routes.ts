import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {BackupReceipts,BackupReceiptAccess} from './backup-receipts.js';

const sha=z.string().regex(/^[a-f0-9]{64}$/);

/** Independent authenticated HTTP endpoint; deliberately never registered on
 * the read-only SSH reader and never grants deletion or lifecycle permissions. */
export async function registerBackupReceiptRoutes(app:FastifyInstance,receipts:BackupReceipts,access:BackupReceiptAccess){
  await app.register(async scoped=>{
    const identities=new WeakMap<FastifyRequest,{userId:string;csrf:string}>();
    scoped.setErrorHandler((error,_request,reply)=>{const declared=(error as any)?.statusCode;const status=error instanceof z.ZodError?400:typeof declared==='number'&&declared>=400&&declared<=599?declared:500;reply.code(status).send({error:status>=500?'备份确认服务暂不可用':'备份确认请求被拒绝，请检查登录、权限和准确回执'});});
    scoped.addHook('onRequest',async(req,reply)=>{
      reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff');
      if(!access.hosts.has(req.headers.host??'')||req.headers['sec-fetch-site']==='cross-site'||req.headers.origin&&!access.origins.has(req.headers.origin))return reply.code(403).send({error:'来源不被允许'});
    });
    scoped.addHook('preHandler',async(req,reply)=>{
      const identity=await access.authorize(req,req.method==='GET'?'backup:read':'backup:confirm');
      if(!identity?.userId)return reply.code(401).send({error:'请先登录'});
      const machine=req.method==='POST'&&!['cookie','origin','sec-fetch-site'].some(key=>Object.hasOwn(req.headers,key));
      if(machine){const signed=await receipts.authorizeSignedConfirm(req);if(signed.userId!==identity.userId)return reply.code(403).send({error:'签名身份不一致'});}
      else if(req.method!=='GET'&&req.headers['x-relay-csrf']!==identity.csrf)return reply.code(403).send({error:'请刷新后重试'});
      identities.set(req,identity);
    });
    scoped.get('/api/backups/confirmations',req=>receipts.list(identities.get(req)!.userId));
    scoped.post('/api/backups/:itemId/confirm',{bodyLimit:8192,config:{agentMachine:true}},req=>receipts.confirm(identities.get(req)!.userId,z.object({itemId:sha}).strict().parse(req.params).itemId,req.body));
  });
}
