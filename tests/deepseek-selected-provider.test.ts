import {afterEach,expect,it} from 'vitest';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import type {Writable} from 'node:stream';
import {deepSeekSelectedProviderSource,deepSeekModelSelectionSchema,deepSeekSelectionFingerprint,encodeDeepSeekSelectedCredential,
 type DeepSeekModelSelection} from '../apps/worker/src/deepseek-selected-provider.js';

const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
const roots:string[]=[];afterEach(async()=>{for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});});
const selection:DeepSeekModelSelection={provider:'deepseek-official',model:'selected-model',credentialId:'a98b052e-b1c6-44b9-9189-17b06d131b13',
 maxOutputTokens:4096,thinking:'disabled',reasoningEffort:'off',streamIdleTimeoutMs:20000};
const secret='synthetic-not-a-vendor-credential';
async function run(provider:DeepSeekModelSelection['provider'],scenario='valid'){
 await mkdir(base,{recursive:true,mode:0o700});const root=await mkdtemp(join(base,'模型 中文 空格 '));roots.push(root);
 const selected={...selection,provider};
 const vendor=join(root,provider==='deepseek-account'?'dsh-llm-deepseek-account':'dsh-llm-deepseek-api-key','lib/index.js');
 await mkdir(dirname(vendor),{recursive:true,mode:0o700});
 await writeFile(join(root,'package.json'),'\u007b"type":"module"}',{mode:0o600});
 await writeFile(vendor,`
export const Config={'~standard':{validate(raw){
 if(${JSON.stringify(scenario)}==='vendor-config-error')return{issues:[{message:'PRIVATE_VENDOR_SECRET'}]};
 return{value:{...raw,...raw.apiKeyEnv?{apiKeyEnv:{get:()=>raw.apiKeyEnv}}:{}}};
}}};
export function apply(ctx,config){
 ctx.captured={...config,...config.apiKeyEnv?{apiKeyEnv:config.apiKeyEnv.get()}:{}};
 if(${JSON.stringify(scenario)}==='vendor-error')throw Error('PRIVATE_VENDOR_SECRET');
}`,{mode:0o600});
 const plugin=join(root,'provider.mjs');await writeFile(plugin,deepSeekSelectedProviderSource(root,selected),{mode:0o600});
 const harness=join(root,'inspect.mjs');await writeFile(harness,`
import {apply} from ${JSON.stringify(pathToFileURL(plugin).href)};
const services=new Map(),dispose=[],scenario=${JSON.stringify(scenario)};
if(scenario==='existing-service')services.set('credentials',{});
const ctx={get:k=>services.get(k),provide:(k,v)=>services.set(k,v),effect:fn=>dispose.push(fn()),captured:null};
try{await apply(ctx);
 let good,wrong,afterReject;
 if(${JSON.stringify(provider)}==='deepseek-account'){
  const account=services.get('deepseekAccount');good=(await account.resolveToken('https://api.deepseek.com/anthropic'))===${JSON.stringify(secret)};
  wrong=await Promise.all(['https://other.invalid/models','http://api.deepseek.com/models','https://api.deepseek.com.evil.invalid/models','https://evil@api.deepseek.com/models','https://api.deepseek.com/models?token=x','https://api.deepseek.com/other'].map(v=>account.resolveToken(v)));
  await account.rejectToken('not-the-selected-token');if(!(await account.resolveToken('https://api.deepseek.com/models')))throw Error('other token revoked owner');
  await account.rejectToken(${JSON.stringify(secret)});afterReject=await account.resolveToken('https://api.deepseek.com/models');
 }else{
  const credentials=services.get('credentials');good=(await credentials.resolve('TONGZHOU_SELECTED_DEEPSEEK_KEY'))?.value===${JSON.stringify(secret)};
  wrong=await Promise.all(['DEEPSEEK_API_KEY','OTHER_ACCOUNT_KEY'].map(v=>credentials.resolve(v)));
 }
 let duplicateRejected=false;try{await apply(ctx);}catch{duplicateRejected=true;}
 for(const fn of dispose)fn();
 const afterDispose=services.get('credentials')?await services.get('credentials').resolve('TONGZHOU_SELECTED_DEEPSEEK_KEY'):await services.get('deepseekAccount').resolveToken('https://api.deepseek.com/models');
 console.log(JSON.stringify({ok:true,good,wrong,afterReject,afterDispose,duplicateRejected,config:ctx.captured,model:services.get('tongzhouControlledModel')}));
}catch(e){console.log(JSON.stringify({ok:false,error:e.message,hasModel:services.has('tongzhouControlledModel')}));}
`,{mode:0o600});
 let payload=encodeDeepSeekSelectedCredential(selected,secret);
 if(scenario==='wrong-selection')payload=encodeDeepSeekSelectedCredential({...selected,model:'other'},secret);
 if(scenario==='malformed')payload=Buffer.from('{');
 if(scenario==='extra-field')payload=Buffer.from(JSON.stringify({...JSON.parse(payload.toString()),extra:'unsafe'}));
 if(scenario==='oversized')payload=Buffer.alloc(17000,97);
 const child=spawn(process.execPath,[harness],{env:{PATH:'/usr/bin:/bin',DEEPSEEK_API_KEY:'unrelated-ambient-key'},stdio:['ignore','pipe','pipe','ignore','pipe']});
 let stdout='',stderr='';child.stdout!.on('data',b=>stdout+=b);child.stderr!.on('data',b=>stderr+=b);
 const pipe=child.stdio[4] as Writable;pipe.on('error',()=>{payload.fill(0);});pipe.end(payload,()=>payload.fill(0));
 const exit=await new Promise<number|null>((yes,no)=>{child.once('error',no);child.once('close',yes);});
 expect(exit).toBe(0);expect(stdout+stderr).not.toContain('PRIVATE_VENDOR_SECRET');expect(stdout+stderr).not.toContain(secret);
 expect(stdout+stderr).not.toContain('unrelated-ambient-key');expect(stderr).toBe('');return JSON.parse(stdout);
}
it.each(['deepseek-official','deepseek-account'] as const)('composes only the selected %s credential, fixed official destination and no retries',async provider=>{
 const r=await run(provider);expect(r.ok).toBe(true);expect(r.good).toBe(true);expect(r.wrong.every((x:unknown)=>x===null)).toBe(true);
 expect(r.afterReject).toBeUndefined();expect(r.afterDispose).toBeUndefined();expect(r.duplicateRejected).toBe(true);
 expect(r.config).toMatchObject({baseURL:'https://api.deepseek.com/anthropic',maxTokens:4096,thinking:'disabled',reasoningEffort:'off',retryPolicy:{mode:'normal',maxRetries:0}});
 expect(r.model).toMatchObject({provider,model:selection.model,authentication:'unknown',taskVerified:false,automaticRetries:0});
 if(provider==='deepseek-official')expect(r.config.models).toEqual([{id:selection.model,inputModalities:['text'],maxTokens:4096}]);
});
it.each(['wrong-selection','malformed','extra-field','oversized','vendor-error','vendor-config-error','existing-service'])('rejects %s without publishing readiness or leaking credentials',async scenario=>{
 const r=await run('deepseek-official',scenario);expect(r).toMatchObject({ok:false,hasModel:false});expect(r.error).toContain('不切换账号');
});
it.each(['provider','model','credentialId','maxOutputTokens','thinking','reasoningEffort','streamIdleTimeoutMs','extra'])('rejects unsupported selection field %s',key=>{
 expect(()=>deepSeekModelSelectionSchema.parse({...selection,[key]:key==='maxOutputTokens'?8193:key==='streamIdleTimeoutMs'?0:'bad value'})).toThrow();
});
it('freezes selection identity and does not embed credentials into generated code',()=>{
 expect(deepSeekSelectionFingerprint({...selection})).toBe(deepSeekSelectionFingerprint(selection));
 expect(deepSeekSelectionFingerprint({...selection,model:'other'})).not.toBe(deepSeekSelectionFingerprint(selection));
 expect(deepSeekSelectedProviderSource('/Applications/DSH 中文/runtime',selection)).not.toContain(secret);
 expect(()=>deepSeekSelectedProviderSource('relative',selection)).toThrow();
 for(const v of ['', 'secret with space','x\nkey','x'.repeat(8193)])expect(()=>encodeDeepSeekSelectedCredential(selection,v)).toThrow();
});
