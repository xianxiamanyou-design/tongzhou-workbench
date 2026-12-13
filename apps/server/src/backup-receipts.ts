import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,dirname,isAbsolute,resolve,sep} from 'node:path';
import type {FastifyRequest} from 'fastify';
import {z} from 'zod';
import {privateDirectory,readJson,publish,receiptKey,verifyBackupReceipt,type BackupRestorationReceipt} from '../../../scripts/cloud-backup-confirmation.mjs';
import {listRegisteredBackupMetadata,confirmRegisteredBackupCopy,inspectBackupCandidatePolicy,type BackupCandidatePolicy} from '../../../scripts/cloud-backup-policy.mjs';

export type BackupScope='backup:read'|'backup:confirm';
export interface BackupReceiptTarget {
  ownerId:string;jobId:string;itemId:string;cipherSha256:string;recipientSpkiSha256:string;descriptorSha256:string;backupManifestSha256:string;plaintextSha256:string;
}
export interface BackupReceiptConfiguration {root:string;signerPublicKey:string;signerSpkiSha256:string;recipientSpkiSha256:string}
export interface BackupReceiptStatus {
  configured:true;items:{itemId:string;jobId:string;bytes:number;confirmation:'pending'|'confirmed';generatedAt:string|null;receivedAt:string|null;restoredAt:string|null}[];
  counts:{generated:number;received:number;restored:number;confirmed:number};bytes:{total:number|null;pending:number|null;confirmed:number|null};
  last:{generatedAt:string|null;receivedAt:string|null;restoredAt:string|null};
}
export interface BackupReceiptAccess {
  // Existing authenticated session + explicit fine-grained capability. It must
  // not manufacture an administrator session or infer scope from a header.
  authorize:(request:FastifyRequest,scope:BackupScope)=>{userId:string;csrf:string}|Promise<{userId:string;csrf:string}>;
  hosts:ReadonlySet<string>;origins:ReadonlySet<string>;
}
const denied=()=>Object.assign(Error('备份记录不存在或没有对应权限'),{statusCode:404});
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const targetSchema=z.object({ownerId:z.string().min(1).max(200),jobId:z.guid(),itemId:sha,cipherSha256:sha,recipientSpkiSha256:sha,descriptorSha256:sha,backupManifestSha256:sha,plaintextSha256:sha}).strict();
type Stored={format:'tongzhou-backup-server-confirmation-v1';ownerId:string;itemId:string;confirmedAt:string;receipt:BackupRestorationReceipt};
/** Dedicated append-only receipt root, separate from backup/SSH trees. The
 * source callback must load the actual published descriptor from trusted local
 * configuration. Browser bodies never supply owner, paths, keys or job data. */
export class BackupReceipts {
  private queue:Promise<unknown>=Promise.resolve();
  constructor(readonly configuration:BackupReceiptConfiguration,readonly target:(itemId:string)=>Promise<BackupReceiptTarget|undefined>,readonly persistConfirmation?:(receipt:BackupRestorationReceipt)=>Promise<unknown>,private statusSource?:(actor:string)=>Promise<BackupReceiptStatus>) {
    sha.parse(configuration.recipientSpkiSha256);sha.parse(configuration.signerSpkiSha256);receiptKey(configuration.signerPublicKey,configuration.signerSpkiSha256);
  }
  async init(){await privateDirectory(this.configuration.root);return this;}
  async status(actor:string):Promise<BackupReceiptStatus>{if(this.statusSource)return this.statusSource(actor);const rows=await this.list(actor);return {configured:true,items:[],counts:{generated:0,received:rows.length,restored:rows.length,confirmed:rows.length},bytes:{total:null,pending:null,confirmed:null},last:{generatedAt:null,receivedAt:null,restoredAt:null}};}
  async signedActor(itemId:string,body:unknown):Promise<string>{
    sha.parse(itemId);let receipt:BackupRestorationReceipt;try{receipt=verifyBackupReceipt(body,this.configuration.signerPublicKey,this.configuration.signerSpkiSha256);}catch{throw Object.assign(Error('备份恢复签名回执无效'),{statusCode:400});}
    const raw=await this.target(itemId);if(!raw)throw denied();const target=targetSchema.parse(raw),p=receipt.payload;
    if(target.itemId!==itemId||p.itemId!==itemId||p.recipientSpkiSha256!==this.configuration.recipientSpkiSha256||(['jobId','cipherSha256','recipientSpkiSha256','descriptorSha256','backupManifestSha256','plaintextSha256'] as const).some(k=>p[k]!==target[k]))throw Object.assign(Error('回执与该备份作业或密文不一致'),{statusCode:409});
    return target.ownerId;
  }
  /** Machine confirmation only: no cookie-derived login, bearer fallback or
   * caller-supplied owner. Body is available only after Fastify parsing. */
  authorizeSignedConfirm=async(request:FastifyRequest)=>{
    if(request.method!=='POST'||['cookie','origin','sec-fetch-site'].some(key=>Object.hasOwn(request.headers,key)))throw Object.assign(Error('机器回执接口不接受浏览器身份'),{statusCode:403});
    const itemId=z.object({itemId:sha}).strict().parse(request.params).itemId;
    return {userId:await this.signedActor(itemId,request.body),csrf:''};
  };
  private async read(itemId:string):Promise<Stored|undefined>{try{const r=(await readJson(join(this.configuration.root,'confirmed-'+itemId+'.json'))).value as Stored;if(r.format!=='tongzhou-backup-server-confirmation-v1'||r.itemId!==itemId)throw Error('确认记录损坏');verifyBackupReceipt(r.receipt,this.configuration.signerPublicKey,this.configuration.signerSpkiSha256);return r;}catch(e:any){if(e.code==='ENOENT')return undefined;throw e;}}
  async list(actor:string){await this.init();const names=await fs.readdir(this.configuration.root);if(names.length>10000||names.some(n=>!/^confirmed-[a-f0-9]{64}\.json$/.test(n)))throw Error('确认目录需要检查');const result=[];for(const name of names){const r=await this.read(name.slice(10,-5));if(r?.ownerId===actor)result.push({itemId:r.itemId,jobId:r.receipt.payload.jobId,cipherSha256:r.receipt.payload.cipherSha256,confirmedAt:r.confirmedAt,confirmation:'confirmed-independent',receiptId:r.receipt.receiptId});}return result;}
  async confirm(actor:string,itemId:string,body:unknown){sha.parse(itemId);const operation=async()=>{
    await this.init();let receipt:BackupRestorationReceipt;try{receipt=verifyBackupReceipt(body,this.configuration.signerPublicKey,this.configuration.signerSpkiSha256);}catch{throw Object.assign(Error('备份恢复签名回执无效'),{statusCode:400});}
    const raw=await this.target(itemId);if(!raw)throw denied();const target=targetSchema.parse(raw),p=receipt.payload;if(target.ownerId!==actor)throw denied();
    if(target.itemId!==itemId||p.itemId!==itemId||p.recipientSpkiSha256!==this.configuration.recipientSpkiSha256||(['jobId','cipherSha256','recipientSpkiSha256','descriptorSha256','backupManifestSha256','plaintextSha256'] as const).some(k=>p[k]!==target[k]))throw Object.assign(Error('回执与该备份作业或密文不一致'),{statusCode:409});
    const prior=await this.read(itemId);if(prior){if(prior.ownerId!==actor||(['jobId','cipherSha256','recipientSpkiSha256','descriptorSha256'] as const).some(k=>prior.receipt.payload[k]!==p[k]))throw Object.assign(Error('该备份已有不同确认记录'),{statusCode:409});await this.persistConfirmation?.(prior.receipt);return {...prior,reused:true};}
    const record:Stored={format:'tongzhou-backup-server-confirmation-v1',ownerId:actor,itemId,confirmedAt:new Date().toISOString(),receipt};
    try{await publish(join(this.configuration.root,'confirmed-'+itemId+'.json'),record);}catch(e:any){if(e.code==='EEXIST'){const raced=await this.read(itemId);if(raced?.ownerId===actor&&raced.receipt.receiptId===receipt.receiptId){await this.persistConfirmation?.(raced.receipt);return {...raced,reused:true};}}throw e;}
    // Run only after the independent server receipt is durable. A failed policy
    // update remains retryable through the same immutable signed confirmation.
    await this.persistConfirmation?.(receipt);
    return {...record,reused:false};
  };const result=this.queue.then(operation);this.queue=result.catch(()=>{});return result;
  }
}

const absolutePath=z.string().max(4096).refine(p=>isAbsolute(p)&&resolve(p)===p&&!/[\\\x00-\x1f\x7f]/.test(p));
const positive=z.number().int().positive().safe();
const serviceConfigurationSchema=z.object({
  format:z.literal('tongzhou-backup-receipt-service-v1'),ownerId:z.string().min(1).max(200),receiptsRoot:absolutePath,
  policy:z.object({format:z.literal('tongzhou-backup-candidate-policy-v1'),role:z.literal('cloud'),copyRoot:absolutePath,registryRoot:absolutePath,
    capacityRoots:z.object({original:absolutePath,'working-backup':absolutePath,recovery:absolutePath,outbox:absolutePath,delivery:absolutePath}).strict(),
    maxSourceBytes:positive,maxCipherBytes:positive,maxStoredBytes:positive,minimumFreeBytes:positive,recipientSpkiSha256:sha,signerPublicKey:z.string().min(1).max(4096),signerSpkiSha256:sha,deletionEnabled:z.boolean(),
    cloudLifecycle:z.object({format:z.literal('tongzhou-cloud-backup-lifecycle-v1'),registryRoot:absolutePath,maxSourceBytes:positive,deletionEnabled:z.literal(true),pipelineRoot:absolutePath,pipelineConfigPath:absolutePath}).strict().optional(),
  }).strict().superRefine((p,ctx)=>{if(p.cloudLifecycle?(!p.deletionEnabled||p.cloudLifecycle.registryRoot!==p.registryRoot||p.cloudLifecycle.maxSourceBytes!==p.maxSourceBytes):p.deletionEnabled)ctx.addIssue({code:z.ZodIssueCode.custom,message:'备份清理必须通过明确且匹配的候选生命周期配置'});}),
}).strict();
const statKeys=['dev','ino','uid','gid','mode','nlink','size','mtimeNs','ctimeNs'] as const;
const unchanged=(a:any,b:any)=>statKeys.every(k=>a[k]===b[k]);
async function readServiceConfiguration(path:string){
  absolutePath.parse(path);const uid=BigInt(process.getuid!()),parents:{path:string;stat:any}[]=[];
  for(let p=dirname(path);;p=dirname(p)){const s=await fs.lstat(p,{bigint:true});if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==0n&&s.uid!==uid||Boolean(s.mode&0o022n)&&!(s.uid===0n&&Boolean(s.mode&0o1000n)))throw Error('备份配置目录不安全');if(p===dirname(path)&&(s.uid===uid?(s.mode&0o7777n)!==0o700n:![0o700n,0o750n].includes(s.mode&0o7777n)))throw Error('备份配置必须位于独立私有目录');parents.push({path:p,stat:s});if(dirname(p)===p)break;}
  const before=await fs.lstat(path,{bigint:true});if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.uid!==uid&&before.uid!==0n||before.size<=0n||before.size>65536n||(before.uid===uid?(before.mode&0o7777n)!==0o600n:![0o600n,0o640n].includes(before.mode&0o7777n)))throw Error('备份配置文件不安全');
  const h=await fs.open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes:Buffer;
  try{if(!unchanged(before,await h.stat({bigint:true})))throw Error('备份配置已变化');bytes=Buffer.alloc(Number(before.size));for(let n=0;n<bytes.length;){const r=await h.read(bytes,n,bytes.length-n,n);if(!r.bytesRead)throw Error('备份配置已变化');n+=r.bytesRead;}if(!unchanged(before,await h.stat({bigint:true}))||!unchanged(before,await fs.lstat(path,{bigint:true})))throw Error('备份配置已变化');}finally{await h.close();}
  for(const p of parents){const s=await fs.lstat(p.path,{bigint:true});if(!['dev','ino','uid','gid','mode'].every(k=>p.stat[k]===s[k as keyof typeof s]))throw Error('备份配置目录已变化');}
  return serviceConfigurationSchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}
/** Optional main.ts entry point. This loads only an explicitly selected local
 * private configuration; it does not install a schedule, generate keys, expose
 * paths, modify the active cloud config, or add an SSH write permission. */
export async function loadBackupReceiptService(configPath:string):Promise<BackupReceipts>{
  if(process.platform==='win32'||typeof process.getuid!=='function'||!constants.O_NOFOLLOW)throw Error('备份确认候选需要POSIX私有目录');
  const c=await readServiceConfiguration(configPath),policy=c.policy as BackupCandidatePolicy;
  if(policy.cloudLifecycle)await inspectBackupCandidatePolicy(policy);
  const overlaps=(a:string,b:string)=>a===b||a.startsWith(b+sep)||b.startsWith(a+sep);
  if([policy.copyRoot,policy.registryRoot,...Object.values(policy.capacityRoots)].some(p=>overlaps(p,c.receiptsRoot)))throw Error('备份独立回执目录不能与备份内容重叠');
  const metadata=()=>listRegisteredBackupMetadata(policy);await metadata();
  const receipts=new BackupReceipts({root:c.receiptsRoot,signerPublicKey:policy.signerPublicKey,signerSpkiSha256:policy.signerSpkiSha256,recipientSpkiSha256:policy.recipientSpkiSha256},async itemId=>{
    const r=(await metadata()).find(r=>r.itemId===itemId);if(!r)return undefined;return {ownerId:c.ownerId,jobId:r.jobId,itemId:r.itemId,cipherSha256:r.cipherSha256,recipientSpkiSha256:r.recipientSpkiSha256,descriptorSha256:r.descriptorSha256,backupManifestSha256:r.backupManifestSha256,plaintextSha256:r.plaintextSha256};
  },receipt=>confirmRegisteredBackupCopy(policy,{receipt}),async actor=>{
    if(actor!==c.ownerId)throw denied();const rows=await metadata(),latest=(dates:(string|null)[])=>dates.filter((d):d is string=>Boolean(d)).sort().at(-1)??null;
    const items=rows.map(r=>({itemId:r.itemId,jobId:r.jobId,bytes:r.envelopeBytes,confirmation:r.receipt?'confirmed' as const:'pending' as const,generatedAt:r.generatedAt,receivedAt:r.receipt?.payload.receivedAt??null,restoredAt:r.receipt?.payload.verifiedAt??null}));
    return {configured:true,items:items.sort((a,b)=>b.generatedAt.localeCompare(a.generatedAt)).slice(0,100),counts:{generated:items.length,received:items.filter(r=>r.receivedAt).length,restored:items.filter(r=>r.restoredAt).length,confirmed:items.filter(r=>r.confirmation==='confirmed').length},bytes:{total:items.reduce((n,r)=>n+r.bytes,0),pending:items.filter(r=>r.confirmation==='pending').reduce((n,r)=>n+r.bytes,0),confirmed:items.filter(r=>r.confirmation==='confirmed').reduce((n,r)=>n+r.bytes,0)},last:{generatedAt:latest(items.map(r=>r.generatedAt)),receivedAt:latest(items.map(r=>r.receivedAt)),restoredAt:latest(items.map(r=>r.restoredAt))}};
  });return receipts.init();
}
export {registerBackupReceiptRoutes} from './backup-receipt-routes.js';
