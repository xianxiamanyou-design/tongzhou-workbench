import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {parse,stringify} from 'yaml';
import {prepareDeepSeekNativeLauncher} from '../apps/worker/src/deepseek-native-launcher.js';
import type {DeepSeekModelSelection} from '../apps/worker/src/deepseek-selected-provider.js';

const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
const roots:string[]=[];afterEach(async()=>{for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});});
const selection:DeepSeekModelSelection={provider:'deepseek-official',model:'selected-model',credentialId:'a98b052e-b1c6-44b9-9189-17b06d131b13',maxOutputTokens:4096,
 thinking:'disabled',reasoningEffort:'off',streamIdleTimeoutMs:20000};
async function fixture(mode='ok'){
 await mkdir(base,{recursive:true,mode:0o700});const root=await mkdtemp(join(base,'准备 中文 '));roots.push(root);
 const data=join(root,'private'),cwd=join(root,'work');for(const p of [data,cwd])await mkdir(p,{mode:0o700});
 const installation={application:'/Applications/DeepSeek Harness.app',executable:'/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  archive:'/Applications/DeepSeek Harness.app/Contents/Resources/app.asar',version:'0.2.1-rc.2',platform:'darwin',arch:'arm64',archiveHash:'a'.repeat(64),executableHash:'b'.repeat(64),
  runtimeRoot:'/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai',fingerprint:'c'.repeat(64),checkedAt:new Date().toISOString(),
  publisher:{publisher:'deepseek',teamIdentifier:'NAN929V4UM',appIdentifier:'com.deepseek.dsh',signatureReceipt:'d'.repeat(64)},scope:'installation-only',authenticated:false,taskVerified:false};
 const inspect=vi.fn(async()=>({...installation}));
 const credential=vi.fn(async()=>({id:selection.credentialId,provider:selection.provider,secret:'synthetic-only'}));
 const exec=vi.fn(async(_file:string,_args:string[],opts:any)=>{
  if(mode==='dump-error')throw Error('vendor private diagnostic');
  const dsh=join(opts.env.DSH_HOME,'profiles'),profile=(await readdir(dsh))[0],file=join(dsh,profile,'cordis.patch.yml');
  const entries=parse(await readFile(file,'utf8'))[0].insert;
  if(mode==='extra-plugin')entries.push({id:'shell',name:'unapproved-shell'});
  if(mode==='config-mutated')await writeFile(file,'tampered');
  if(mode==='replaced-installation')installation.fingerprint='e'.repeat(64);
  if(mode==='replaced-work') {await rename(cwd,cwd+'-old');await mkdir(cwd,{mode:0o700});}
  return{stdout:stringify(entries),stderr:''};
 });
 // Deliberately no process: tests exercise prepare gates only. Real launch is
 // verified separately using the installed host and a fake selected credential.
 const start=vi.fn<(...args:any[])=>ReturnType<typeof spawn>>(()=>{throw Error('TEST_LAUNCH_BOUNDARY');});
 const launcher=await prepareDeepSeekNativeLauncher({privateRoot:data,selection,resolveCredential:credential},
  {inspectInstallation:inspect as any,execFile:exec as any,spawn:start as any});
 const request={cwd,binding:launcher.binding,bridge:{path:join(root,'test.sock'),token:'a'.repeat(64)}};
 return{root,data,cwd,launcher,request,inspect,exec,credential,start};
}
it('prepare has no process, credential read, environment discovery or file generation',async()=>{
 const f=await fixture();expect(f.inspect).toHaveBeenCalledOnce();expect(f.credential).not.toHaveBeenCalled();expect(f.exec).not.toHaveBeenCalled();
 expect(f.start).not.toHaveBeenCalled();expect(await readdir(f.data)).toEqual([]);
});
it('validates the exact effective profile before resolving one selected credential and refuses relaunch',async()=>{
 const f=await fixture();await expect(f.launcher.connect(f.request)).rejects.toThrow('TEST_LAUNCH_BOUNDARY');
 expect(f.exec).toHaveBeenCalledOnce();expect(f.credential).toHaveBeenCalledExactlyOnceWith(selection.credentialId);expect(f.start).toHaveBeenCalledOnce();
 const [_file,args,options]=f.start.mock.calls[0] as unknown as [string,string[],any];
 expect(args.join(' ')).not.toContain('synthetic-only');expect(JSON.stringify(options.env)).not.toContain('synthetic-only');
 expect(Object.keys(options.env).sort()).toEqual(['DSH_HOME','DSH_TELEMETRY_DISABLED','ELECTRON_RUN_AS_NODE','HOME','NODE_NO_WARNINGS','PATH']);
 await expect(f.launcher.connect(f.request)).rejects.toThrow('不自动重复');expect(f.start).toHaveBeenCalledOnce();
});
it.each(['dump-error','extra-plugin','config-mutated','replaced-installation','replaced-work'])('fails %s before credential access or task startup',async mode=>{
 const f=await fixture(mode);await expect(f.launcher.connect(f.request)).rejects.toThrow();expect(f.credential).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
});
it.each(['wrong-id','wrong-provider','empty-secret'])('rejects %s after profile check without starting',async mode=>{
 const f=await fixture();f.credential.mockResolvedValue({id:mode==='wrong-id'?'another':selection.credentialId,provider:mode==='wrong-provider'?'deepseek-account':selection.provider,
  secret:mode==='empty-secret'?'':'synthetic-only'});await expect(f.launcher.connect(f.request)).rejects.toThrow();expect(f.start).not.toHaveBeenCalled();
});
it.each(['binding','overlap'])('rejects %s before configuration composition or secrets',async mode=>{
 const f=await fixture(),request={...f.request,...mode==='binding'?{binding:{...f.request.binding,model:'other'}}:{cwd:f.data}};
 await expect(f.launcher.connect(request)).rejects.toThrow();expect(f.exec).not.toHaveBeenCalled();expect(f.credential).not.toHaveBeenCalled();
});
it('rechecks the work identity after the credential callback without launching a replaced directory',async()=>{
 const f=await fixture();f.credential.mockImplementation(async()=>{
  await rename(f.cwd,f.cwd+'-old');await mkdir(f.cwd,{mode:0o700});
  return{id:selection.credentialId,provider:selection.provider,secret:'synthetic-only'};
 });
 await expect(f.launcher.connect(f.request)).rejects.toThrow('发生变化');expect(f.start).not.toHaveBeenCalled();
});
it('observes an executable spawn failure without an uncaught error or relaunch',async()=>{
 const f=await fixture();f.start.mockImplementation(()=>spawn(join(f.root,'nonexistent'),[],{stdio:['pipe','pipe','pipe','ipc','pipe']}));
 await expect(f.launcher.connect(f.request)).rejects.toThrow('进程未能启动');
 expect(f.start).toHaveBeenCalledOnce();await expect(f.launcher.connect(f.request)).rejects.toThrow('不自动重复');
});
it('closes an owned child missing IPC but does not invent a clean host receipt',async()=>{
 const f=await fixture();let child:ReturnType<typeof spawn>|undefined;
 f.start.mockImplementation(()=>child=spawn(process.execPath,['-e',"process.stdin.resume();process.stdin.once('end',()=>process.exit(0))"],{stdio:['pipe','pipe','pipe','ignore','pipe']}));
 await expect(f.launcher.connect(f.request)).rejects.toThrow('没有完整宿主退出证据');
 expect(child?.exitCode).toBe(0);expect(f.start).toHaveBeenCalledOnce();
});
