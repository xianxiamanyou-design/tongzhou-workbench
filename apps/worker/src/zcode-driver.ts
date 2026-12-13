import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp,realpath,rmdir } from 'node:fs/promises';
import { checkedZCodeBinary } from './zcode-binary.js';
import { ensureZCodeHost } from './zcode-host-lifecycle.js';
import { tmpdir } from 'node:os';
import type { AgentInfo,ModelOption,ReasoningEffort } from '../../../packages/contracts/src/index.js';
import { resolveZCodeTransportDeployment } from './zcode-deployment.js';
import { openZCodeTransport } from './zcode-transport.js';
import { ZCodeManagedRuntime } from './zcode-managed-runtime.js';
import { createZCodeSessionRestrictions } from './zcode-policy.js';
import { UncertainRunError } from './connectors.js';
import { ZCodeProviderNotReadyError } from './zcode-host-errors.js';

export const zcodeProvider='account:zai-start-plan';
export function zcodeCheckFailure(created: boolean, error: unknown): unknown {
  return !created && !(error instanceof ZCodeProviderNotReadyError)
    ? new UncertainRunError('ZCode 空会话建立状态未知，需检查本机 Host') : error;
}
const sourceRoot=fileURLToPath(new URL('../../../',import.meta.url));
export async function connectZCodeHost(root:string) {
  const d=await resolveZCodeTransportDeployment(sourceRoot,root);
  await checkedZCodeBinary(d.directory);
  await ensureZCodeHost(d.directory);
  return openZCodeTransport(join(d.directory,'relay-host-client.mjs'),d.directory);
}
/** Empty session only; no prompt, native tools, extensions, or global model changes. */
export async function checkZCodeHost(root:string) {
  const d=await resolveZCodeTransportDeployment(sourceRoot,root);
  const channel=await connectZCodeHost(root);
  const workspace=await realpath(await mkdtemp(join(tmpdir(),'relay-zcode-check-')));
  let created=false;
  try {
    const snapshot=await channel.api.createSession({workspacePath:workspace,...createZCodeSessionRestrictions()});
    if(!snapshot?.session?.sessionId) throw new UncertainRunError('ZCode 空会话未返回标识');
    created=true;
    const supported=new Set(['none','minimal','low','medium','high','xhigh','max','ultra']);
    const models:ModelOption[]=(snapshot.settings?.model?.available??[])
      .filter((m:any)=>m.ref?.providerId===zcodeProvider && typeof m.ref?.modelId==='string')
      .map((m:any)=>({id:m.ref.modelId,name:m.name??m.ref.modelId,
        supportedReasoningEfforts:(m.reasoning?.levels??[]).map((l:any)=>l.value).filter((v:string)=>supported.has(v)),
        ...(supported.has(m.reasoning?.defaultLevel)?{defaultReasoningEffort:m.reasoning.defaultLevel as ReasoningEffort}:{}),
      }));
    if(!models.length) throw Error('独立 Host 未返回 Start Plan 模型目录；请检查登录或权益');
    const info:AgentInfo={id:'zcode',name:'ZCode',version:`host:${d.fingerprint}`,model:models[0].id,
      provider:'ZCode 独立 Host · Start Plan',available:true,protocol:true,
      quotaGroup:'zcode-start-plan',checkedAt:new Date().toISOString(),
      detail:'独立空会话与实际模型目录通过；真实任务验收另行记录',
      capabilities:{tools:true,cancel:false,reconcile:false}};
    return {info,models,modelSource:'ZCode 独立 Host 实际会话模型目录',fingerprint:d.fingerprint};
  } catch(error) {
    throw zcodeCheckFailure(created,error);
  } finally {
    try {if(created) await channel.api.disposeWorkspace({workspacePath:workspace});}
    finally {await channel.close();await rmdir(workspace).catch(()=>{});}
  }
}
export const zcodeRuntime=(root:string,expected?:string)=>new ZCodeManagedRuntime(async()=>{
  const d=await resolveZCodeTransportDeployment(sourceRoot,root);
  if(!expected||d.fingerprint!==expected) throw Error('ZCode 配置已经变化，未发送正文');
  return connectZCodeHost(root);
},zcodeProvider);
