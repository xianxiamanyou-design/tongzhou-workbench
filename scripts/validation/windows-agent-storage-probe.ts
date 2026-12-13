/** Explicit, zero-model Windows check of the actual downloadable client.
 * Uses only synthetic identities and a loopback HTTP fixture. Never installs
 * an Agent, touches vendor settings, retries a task or kills a child process.
 * Bundle this reviewed entry beside the fixed client.mjs and manifest.json. */
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {openSync,closeSync,writeFileSync,readFileSync,mkdirSync,existsSync,fsyncSync,readdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {auditWindowsDevicePrivateStorageAsync,windowsUserDataFoldersAsync} from '../../packages/local-files/src/windows-private-storage.mjs';

const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function assert(condition:unknown,reason:string):asserts condition{if(!condition)throw Error(reason);}
type Closed={pid:number|null;closed:boolean;code:number|null;signal:NodeJS.Signals|null};
const children:Closed[]=[];
function child(args:string[]){
 const child=spawn(process.execPath,args,{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],
  env:{...process.env,PSModulePath:'E:\\SYNTHETIC-PS7-MODULE-PATH',WinPSModulePath:'E:\\SYNTHETIC-SAVED-PS7'}});
 const record:Closed={pid:child.pid??null,closed:false,code:null,signal:null};children.push(record);
 let processError=false;
 child.on('error',()=>{processError=true;});
 const closed=new Promise<Closed>(resolve=>child.once('close',(code,signal)=>{Object.assign(record,{closed:true,code,signal});resolve(record);}));
 return {child,closed,record,failed:()=>processError};
}
async function runClient(clientPath:string,input:unknown){
 const run=child([clientPath]);let out='',err='',overflow=false;
 run.child.stdout.setEncoding('utf8');run.child.stderr.setEncoding('utf8');
 run.child.stdout.on('data',chunk=>{if(Buffer.byteLength(out)+Buffer.byteLength(chunk)>1024*1024){overflow=true;out='';}else if(!overflow)out+=chunk;});
 run.child.stderr.on('data',chunk=>{if(Buffer.byteLength(err)+Buffer.byteLength(chunk)>32768){overflow=true;err='';}else if(!overflow)err+=chunk;});
 run.child.stdin.on('error',()=>{});run.child.stdin.end(JSON.stringify(input));
 const closed=await run.closed;assert(!run.failed()&&!overflow&&closed.signal===null,'client-process-unverified');
 return {closed,out,err};
}
async function mcpRead(clientPath:string,identityPath:string,clientId:string){
 const run=child([clientPath,'--mcp',identityPath]);let buffer='',bytes=0,broken=false;
 run.child.stdout.setEncoding('utf8');
 const replies=new Map<number,unknown>(),waiters=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>();
 const rejectAll=()=>{broken=true;for(const waiter of waiters.values())waiter.reject(Error('mcp-read-unverified'));waiters.clear();};
 run.child.stderr.on('data',()=>{});run.child.stdin.on('error',rejectAll);run.child.stdout.on('error',rejectAll);
 run.child.stdout.on('data',chunk=>{
  bytes+=Buffer.byteLength(chunk);if(bytes>1024*1024){rejectAll();return;}
  buffer+=chunk;let at:number;
  while((at=buffer.indexOf('\n'))>=0){
   const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line.trim())continue;
   try{const response=JSON.parse(line);if(typeof response.id==='number'){const waiter=waiters.get(response.id);if(waiter){waiters.delete(response.id);response.error?waiter.reject(Error('mcp-response-error')):waiter.resolve(response.result);}else replies.set(response.id,response);}}
   catch{rejectAll();}
  }
 });
 void run.closed.then(rejectAll);
 const request=(id:number,method:string,params:unknown)=>{
  if(broken)return Promise.reject(Error('mcp-read-unverified'));
  const promise=new Promise<any>((resolve,reject)=>waiters.set(id,{resolve,reject}));
  const prior:any=replies.get(id);if(prior){replies.delete(id);const waiter=waiters.get(id)!;waiters.delete(id);prior.error?waiter.reject(Error('mcp-response-error')):waiter.resolve(prior.result);}
  run.child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');return promise;
 };
 try{
  const initialized=await request(1,'initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'tongzhou-synthetic-windows-storage-check',version:'1.0.0'},capabilities:{}});
  assert(typeof initialized.protocolVersion==='string'&&initialized.serverInfo?.name==='tongzhou-collaboration','mcp-initialize-unverified');
  run.child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const list=await request(2,'tools/list',{}),names=new Set<string>(list.tools?.map((tool:any)=>tool.name));
  const required=['tongzhou_identity','tongzhou_projects','tongzhou_read_project','tongzhou_read_version','tongzhou_read_continuations','tongzhou_tasks','tongzhou_task','tongzhou_claim_task','tongzhou_progress','tongzhou_submit_result'];
  assert(Array.isArray(list.tools)&&list.tools.length===10&&names.size===10&&required.every(name=>names.has(name)),'mcp-tools-unverified');
  const result=await request(3,'tools/call',{name:'tongzhou_identity',arguments:{}});
  assert(!result.isError&&JSON.parse(result.content?.[0]?.text??'null')?.connection?.id===clientId,'mcp-identity-unverified');
  return {tools:names.size,readOnlyCalls:1};
 }finally{
  run.child.stdin.end();const closed=await run.closed;
  assert(closed.code===0&&closed.signal===null&&!run.failed(),'mcp-close-unverified');
 }
}

async function main(){
 assert(process.platform==='win32'&&process.arch==='x64'&&process.versions.node==='24.16.0','fixed-windows-runtime-required');
 const medium=dirname(fileURLToPath(import.meta.url)),manifest=JSON.parse(readFileSync(join(medium,'manifest.json'),'utf8'));
 assert(manifest.format==='tongzhou-windows-agent-storage-probe'&&/^tz-c61-agent-storage-20261019-\d{2}$/.test(manifest.batch),'probe-manifest-invalid');
 const clientPath=join(medium,'client.mjs'),clientBytes=readFileSync(clientPath);
 assert(sha(clientBytes)===manifest.client.sha256&&clientBytes.length===manifest.client.bytes,'downloadable-client-changed');
 const folders=await windowsUserDataFoldersAsync(),root=join(folders.local,manifest.batch);
 assert(!existsSync(root),'probe-already-exists-no-replay');
 await auditWindowsDevicePrivateStorageAsync(root,'ensure-directory');
 const lock=openSync(join(root,'probe.lock'),'wx');
 writeFileSync(lock,JSON.stringify({pid:process.pid,batch:manifest.batch}));fsyncSync(lock);
 let phase='private-root',server:ReturnType<typeof createServer>|undefined;
 const cases:Array<{name:string;state:'passed'}>=[];
 let identityReads=0,unexpectedRequests=0;
 const progress=(next:string)=>{phase=next;const value={phase,batch:manifest.batch,modelCalls:0};writeFileSync(join(root,'progress.safe.json'),JSON.stringify(value));console.log(JSON.stringify(value));};
 try{
  cases.push({name:'actual-system-known-folders',state:'passed'});progress('prepare-synthetic-identity');
  const enrollmentId=randomUUID(),clientId=randomUUID(),secret='a'.repeat(64),label='SYNTHETIC-WINDOWS-STORAGE';
  const identity={features:{taskContinuity:1},connection:{id:clientId,ownerId:'SYNTHETIC-OWNER',projectIds:['SYNTHETIC-PROJECT'],scopes:['projects:read']},backgroundExecution:false};
  server=createServer((req,res)=>{
   if(req.method!=='GET'||req.url!=='/api/agent/v1/identity'||req.headers.authorization!==`Bearer ${secret}`){unexpectedRequests++;res.writeHead(403);res.end('{}');return;}
   identityReads++;res.setHeader('content-type','application/json');res.end(JSON.stringify(identity));
  });
  await new Promise<void>((resolve,reject)=>{server!.once('error',reject);server!.listen(0,'127.0.0.1',resolve);});
  const address=server.address();assert(address&&typeof address!=='string','loopback-fixture-unavailable');
  const origin=`http://127.0.0.1:${address.port}`,storageRoot=join(root,"身份 中文 '空格"),namespace=join(storageRoot,sha(origin).slice(0,20));
  await auditWindowsDevicePrivateStorageAsync(storageRoot,'ensure-directory');await auditWindowsDevicePrivateStorageAsync(namespace,'ensure-directory');
  const identityPath=join(namespace,enrollmentId+'.json'),record={protocolVersion:'1',origin,enrollmentId,clientLabel:label,clientId,clientSecret:secret};
  const saved=JSON.stringify(record);writeFileSync(identityPath,saved,{flag:'wx'});
  for(const action of ['status','connect']){
   progress(action==='status'?'read-existing-identity':'reopen-same-identity');
   const result=await runClient(clientPath,{action,origin,enrollmentId,storageRoot});
   assert(result.closed.code===0&&result.err.trim()==='','client-identity-read-failed');
   const reported=JSON.parse(result.out);assert(reported.status==='connected'&&reported.identity.connection.id===clientId&&reported.modelCalls===0&&reported.backgroundExecution===false,'client-identity-result-unverified');
   assert(!result.out.includes(secret)&&readFileSync(identityPath,'utf8')===saved&&readdirSync(namespace).filter(name=>name.endsWith('.json')).length===1,'identity-replaced-or-exposed');
  }
  cases.push({name:'existing-identity-repeat-and-reopen',state:'passed'});
  progress('read-only-mcp');const mcp=await mcpRead(clientPath,identityPath,clientId);
  cases.push({name:'actual-bundled-mcp-ten-tools-and-identity',state:'passed'});
  progress('reject-unprotected-storage');const unprotected=join(root,'继承权限目录');mkdirSync(unprotected);
  assert(!(await auditWindowsDevicePrivateStorageAsync(unprotected,'audit-directory')).protected,'synthetic-unprotected-directory-not-created');
  const beforeRequests=identityReads,result=await runClient(clientPath,{action:'connect',origin,enrollmentId:randomUUID(),storageRoot:unprotected,token:'b'.repeat(64)});
  assert(result.closed.code===1&&result.out.trim()===''&&!result.err.includes(secret),'unprotected-client-not-rejected');
  assert(JSON.parse(result.err).diagnosticCode==='TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'&&identityReads===beforeRequests&&readdirSync(unprotected).length===0,'unprotected-storage-reached-registration');
  cases.push({name:'unprotected-storage-rejected-before-registration',state:'passed'});
  assert(unexpectedRequests===0&&identityReads===4&&children.every(child=>child.closed&&child.code!==null&&child.signal===null),'process-or-request-summary-unverified');
  const final={state:'passed',batch:manifest.batch,node:process.version,sourceCommit:manifest.sourceCommit,client:manifest.client,cases,mcp,identityReads,unexpectedRequests,children,modelCalls:0,backgroundExecution:false,productWindowsWritebackEnabled:false,actualVendorAgentTask:false};
  writeFileSync(join(root,'result.safe.json'),JSON.stringify(final,null,2));console.log(JSON.stringify(final));
 }catch(error){
  const failed={state:'failed',phase,batch:manifest.batch,reason:error instanceof Error&&/^[a-z0-9-]+$/.test(error.message)?error.message:'probe-result-unverified',children,cases,identityReads,unexpectedRequests,modelCalls:0,productWindowsWritebackEnabled:false};
  writeFileSync(join(root,'result.safe.json'),JSON.stringify(failed,null,2));console.log(JSON.stringify(failed));process.exitCode=1;
 }finally{
  closeSync(lock);
  if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));
 }
}
main().catch(()=>{console.error(JSON.stringify({state:'blocked',reason:'probe-preflight-unverified',modelCalls:0,productWindowsWritebackEnabled:false}));process.exitCode=1;});
