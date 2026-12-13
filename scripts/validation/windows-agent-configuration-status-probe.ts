/** Zero-model Windows regression for the actual downloadable client. This
 * deliberately fails before vendor configuration writes: only synthetic Codex
 * TOML and a missing synthetic directory are used. No installed Agent, real
 * credentials, task endpoint, native file-write dispatch or automatic retry. */
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {closeSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {auditWindowsDevicePrivateStorageAsync,windowsUserDataFoldersAsync} from '../../packages/local-files/src/windows-private-storage.mjs';

const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
function assert(value:unknown,reason:string):asserts value {if(!value)throw Error(reason);}
type Closed={pid:number|null;closed:boolean;code:number|null;signal:NodeJS.Signals|null};
const children:Closed[]=[];
async function runClient(clientPath:string,input:unknown,fixtureHome:string,configHome:string){
 const env:NodeJS.ProcessEnv={HOME:fixtureHome,USERPROFILE:fixtureHome,CODEX_HOME:configHome,
  PSModulePath:'E:\\SYNTHETIC-PS7-MODULE-PATH',WinPSModulePath:'E:\\SYNTHETIC-SAVED-PS7'};
 for(const key of ['SYSTEMROOT','WINDIR','TEMP','TMP']){
  const entry=Object.entries(process.env).find(([name])=>name.toUpperCase()===key);if(entry)env[key]=entry[1];
 }
 const child=spawn(process.execPath,[clientPath],{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],env});
 const record:Closed={pid:child.pid??null,closed:false,code:null,signal:null};children.push(record);
 let failed=false,overflow=false,out='',err='';
 child.on('error',()=>{failed=true;});
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',chunk=>{if(Buffer.byteLength(out)+Buffer.byteLength(chunk)>1024*1024){overflow=true;out='';}else if(!overflow)out+=chunk;});
 child.stderr.on('data',chunk=>{if(Buffer.byteLength(err)+Buffer.byteLength(chunk)>32768){overflow=true;err='';}else if(!overflow)err+=chunk;});
 const closed=new Promise<Closed>(resolve=>child.once('close',(code,signal)=>{Object.assign(record,{closed:true,code,signal});resolve(record);}));
 child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(input));
 await closed;assert(!failed&&!overflow&&record.code===0&&record.signal===null&&err.trim()==='','client-not-successfully-closed');
 try{return JSON.parse(out);}catch{throw Error('client-response-invalid');}
}

async function main(){
 assert(process.platform==='win32'&&process.arch==='x64'&&process.versions.node==='24.16.0','fixed-windows-runtime-required');
 const medium=dirname(fileURLToPath(import.meta.url)),manifest=JSON.parse(readFileSync(join(medium,'manifest.json'),'utf8'));
 assert(manifest.format==='tongzhou-windows-agent-configuration-status-probe'&&/^tz-c61-config-status-20261019-\d{2}$/.test(manifest.batch)&&/^[a-f0-9]{40}$/.test(manifest.sourceCommit),'probe-manifest-invalid');
 const clientPath=join(medium,'client.mjs'),bytes=readFileSync(clientPath);
 assert(bytes.length===manifest.client.bytes&&sha(bytes)===manifest.client.sha256,'actual-downloadable-client-changed');
 const folders=await windowsUserDataFoldersAsync(),root=join(folders.local,manifest.batch);
 assert(!existsSync(root),'existing-batch-no-replay');
 await auditWindowsDevicePrivateStorageAsync(root,'ensure-directory');
 const lock=openSync(join(root,'probe.lock'),'wx');writeFileSync(lock,JSON.stringify({pid:process.pid,batch:manifest.batch}));fsyncSync(lock);
 const cases:Array<{name:string;state:'passed';diagnosticCode:string}>=[];
 let phase='prepare',identityReads=0,configurationReports=0,unexpectedRequests=0;
 const identities=new Map<string,{id:string;diagnosticCode:string}>();
 const server=createServer((req,res)=>{
  const identity=identities.get(String(req.headers.authorization));
  const reject=()=>{unexpectedRequests++;res.writeHead(403);res.end('{}');};
  if(!identity){reject();return;}
  res.setHeader('content-type','application/json');
  if(req.method==='GET'&&req.url==='/api/agent/v1/identity'){
   identityReads++;res.end(JSON.stringify({connection:{id:identity.id,ownerId:'SYNTHETIC-OWNER',projectIds:['SYNTHETIC-PROJECT'],scopes:['projects:read']},backgroundExecution:false}));return;
  }
  if(req.method!=='POST'||req.url!=='/api/agent/v1/configuration'){reject();return;}
  let text='',oversized=false;req.setEncoding('utf8');
  req.on('data',chunk=>{if(Buffer.byteLength(text)+Buffer.byteLength(chunk)>4096){oversized=true;text='';}else if(!oversized)text+=chunk;});
  req.on('end',()=>{
   try{const body=JSON.parse(text);assert(!oversized&&Object.keys(body).sort().join(',')==='diagnosticCode,state,target'&&body.target==='codex'&&body.state==='blocked'&&body.diagnosticCode===identity.diagnosticCode,'configuration-report-invalid');}
   catch{reject();return;}
   configurationReports++;res.end('{}');
  });
 });
 const progress=(next:string)=>{phase=next;writeFileSync(join(root,'progress.safe.json'),JSON.stringify({phase,batch:manifest.batch,modelCalls:0}));console.log(JSON.stringify({phase,modelCalls:0}));};
 try{
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();assert(address&&typeof address!=='string','loopback-unavailable');
  const origin=`http://127.0.0.1:${address.port}`;
  for(const [index,failure] of ['syntax','missing-directory'].entries()){
   progress('prepare-'+failure);
   const home=join(root,'测试 '+failure),storageRoot=join(home,'身份 中文 空格'),namespace=join(storageRoot,sha(origin).slice(0,20));
   await auditWindowsDevicePrivateStorageAsync(home,'ensure-directory');
   await auditWindowsDevicePrivateStorageAsync(storageRoot,'ensure-directory');
   await auditWindowsDevicePrivateStorageAsync(namespace,'ensure-directory');
   const configHome=join(home,"配置 中文 '空格"),configPath=join(configHome,'config.toml'),original='model = "SYNTHETIC-KEEP"\r\n[broken\r\n';
   if(failure==='syntax'){mkdirSync(configHome);writeFileSync(configPath,original,{flag:'wx'});}
   const enrollmentId=randomUUID(),clientId=randomUUID(),clientSecret=String(index+1).repeat(64),identityPath=join(namespace,enrollmentId+'.json');
   const record=JSON.stringify({protocolVersion:'1',origin,enrollmentId,clientId,clientSecret,clientLabel:'SYNTHETIC-'+failure});writeFileSync(identityPath,record,{flag:'wx'});
   const diagnosticCode=failure==='syntax'?'TZ_CONFIG_SYNTAX':'TZ_CONFIG_NOT_INSTALLED';identities.set(`Bearer ${clientSecret}`,{id:clientId,diagnosticCode});
   const common={origin,enrollmentId,storageRoot};
   progress('first-configuration-'+failure);
   const first=await runClient(clientPath,{...common,action:'connect',configurationTarget:'codex'},home,configHome);
   const check=(value:any)=>{
    assert(value.status==='connected'&&value.configuration?.state==='blocked'&&value.configuration.target==='codex'&&value.configuration.diagnosticCode===diagnosticCode,'selected-agent-or-original-diagnostic-lost');
    assert(value.identity?.connection?.id===clientId&&value.enrollmentId===enrollmentId&&value.privateIdentityPath===identityPath&&value.modelCalls===0&&value.backgroundExecution===false&&!JSON.stringify(value).includes(clientSecret),'identity-changed-or-exposed');
    assert(readFileSync(identityPath,'utf8')===record&&readdirSync(namespace).filter(name=>name.endsWith('.json')).join(',')===enrollmentId+'.json','original-identity-not-preserved');
   };
   check(first);const journalRoot=join(namespace,enrollmentId+'-configuration'),targetPath=join(journalRoot,'target-codex.json'),target=readFileSync(targetPath,'utf8');
   assert(target===JSON.stringify({version:1,origin,enrollmentId,clientId,target:'codex'})&&!target.includes(clientSecret),'target-slot-invalid');
   progress('reopen-status-'+failure);
   check(await runClient(clientPath,{...common,action:'status'},home,configHome));
   assert(readdirSync(journalRoot).join(',')==='target-codex.json'&&readFileSync(targetPath,'utf8')===target,'status-created-or-replaced-configuration');
   if(failure==='syntax')assert(readFileSync(configPath,'utf8')===original&&readdirSync(configHome).join(',')==='config.toml','synthetic-vendor-file-changed');
   else assert(!existsSync(configHome),'missing-vendor-directory-created');
   assert(!existsSync(join(home,'.tongzhou-file-preservation')),'native-write-helper-started');
   cases.push({name:'first-'+failure+'-retains-same-agent-after-reopen',state:'passed',diagnosticCode});
  }
  assert(identityReads===4&&configurationReports===4&&unexpectedRequests===0&&children.length===4&&children.every(child=>child.closed&&child.code===0&&child.signal===null),'final-process-or-request-count-invalid');
  const final={state:'passed',batch:manifest.batch,node:process.version,sourceCommit:manifest.sourceCommit,client:manifest.client,cases,identityReads,configurationReports,unexpectedRequests,children,modelCalls:0,backgroundExecution:false,publicWindowsWritebackEnabled:false,actualVendorAgentTask:false};
  writeFileSync(join(root,'result.safe.json'),JSON.stringify(final,null,2));console.log(JSON.stringify(final));
 }catch(error){
  const reason=error instanceof Error&&/^[a-z0-9-]+$/.test(error.message)?error.message:'probe-result-unverified';
  const final={state:'failed',phase,reason,batch:manifest.batch,cases,identityReads,configurationReports,unexpectedRequests,children,modelCalls:0,publicWindowsWritebackEnabled:false};
  writeFileSync(join(root,'result.safe.json'),JSON.stringify(final,null,2));console.log(JSON.stringify(final));process.exitCode=1;
 }finally{
  closeSync(lock);await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
}
main().catch(()=>{console.error(JSON.stringify({state:'blocked',reason:'probe-preflight-unverified',modelCalls:0,publicWindowsWritebackEnabled:false}));process.exitCode=1;});
