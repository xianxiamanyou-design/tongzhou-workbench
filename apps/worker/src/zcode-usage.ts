import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import {resolveZCodeTransportDeployment} from './zcode-deployment.js';
import {ensureZCodeHost} from './zcode-host-lifecycle.js';
const n=z.number().finite().nonnegative();
const response=z.object({authenticated:z.boolean(),provider:z.literal('account:zai-start-plan'),unavailableReason:z.string().optional(),startPlanExpired:z.boolean().optional(),
 quota:z.object({level:z.string().nullable(),limits:z.array(z.object({type:z.string(),meter:z.string().optional(),unitType:z.string().optional(),remaining:n.optional(),number:n.optional(),usage:n.optional(),nextResetTime:n.optional(),periodEnd:n.optional(),usageDetails:z.array(z.object({modelCode:z.string(),displayName:z.string().optional(),usage:n}))})).max(100)}).nullable(),
 subscriptions:z.array(z.object({name:z.string().max(160),expiresAt:z.string().nullable()})).optional()});
export function zcodeUsage(raw:unknown){
 const r=response.parse(raw);
 if(!r.authenticated||r.unavailableReason||r.startPlanExpired)throw Error('ZCode 账号权益暂不可核实');
 const buckets=(r.quota?.limits??[]).filter(x=>x.remaining!==undefined).map(x=>({
  label:x.usageDetails.map(m=>m.displayName??m.modelCode).join(' / ').slice(0,160)||x.meter||x.type,
  remaining:x.remaining, total:x.number,unit:x.unitType??'官方额度单位未提供',
  resetsAt:(x.nextResetTime??x.periodEnd)?new Date((x.nextResetTime??x.periodEnd)!).toISOString():undefined,
 }));
 if(!buckets.length)throw Error('ZCode 未返回可用额度桶');
 return {source:'ZCode Host usageStats/getEntitlementSnapshot · Start Plan',
  status:'unknown' as const, // bucket exhaustion may be model-specific; do not block every model.
  plan:r.subscriptions?.map(p=>p.name).join(' / ')||r.quota?.level||undefined,
  expiresAt:r.subscriptions?.length===1&&r.subscriptions[0].expiresAt?new Date(r.subscriptions[0].expiresAt).toISOString():undefined,
  buckets,detail:'官方 Start Plan 额度，按模型分别显示；不是 Codex 订阅或本平台消耗。整体可用性以实际任务返回为准。'};
}
async function queryHost(root:string,args:string[]=[]){
 const project=resolve(import.meta.dirname,'../../..');
 const {directory}=await resolveZCodeTransportDeployment(project,root);
 const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
 for(const file of ['zcode-usage-client.json','zcode-usage-client.mjs']){
  const st=await lstat(join(root,file));if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o022)||st.uid!==process.getuid?.())throw Error('额度客户端权限无效');
 }
 const manifest=JSON.parse(await readFile(join(root,'zcode-usage-client.json'),'utf8'));
 if(hash(await readFile(join(root,'zcode-usage-client.mjs')))!==manifest.hash||hash(await readFile(join(project,'scripts/zcode-usage-entry.ts')))!==manifest.sourceHash)throw Error('额度客户端需重新构建');
 await ensureZCodeHost(directory);
 const {stdout}=await promisify(execFile)(process.execPath,[join(root,'zcode-usage-client.mjs'),...args],{cwd:directory,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},timeout:30000,maxBuffer:65536});
 return JSON.parse(stdout);
}
export async function readZCodeUsage(root:string){return zcodeUsage(await queryHost(root));}
let recovering:Promise<void>|undefined;
export function refreshZCodeCatalog(root:string){return recovering??=(async()=>{const result=await queryHost(root,['--refresh-catalog']);if(result.refreshed!==true)throw Error('模型目录恢复未确认');})().finally(()=>{recovering=undefined;});}
