import {isAbsolute, join, normalize} from 'node:path';
import {pathToFileURL} from 'node:url';

/** Independent official account authorization. This host has no task/model
 * plugins and no desktop credential provider. Only its two in-memory records
 * exist; the owner completes the vendor's own browser approval. */
export function deepSeekAccountAuthorizationHostSource(runtimeRoot: string, timeoutMs: number) {
  if (!isAbsolute(runtimeRoot) || normalize(runtimeRoot) !== runtimeRoot || runtimeRoot.length > 4096 ||
    /[\u0000-\u001f\u007f]/.test(runtimeRoot) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000)
    throw Error('DSH账号授权宿主配置无效');
  const url = (name: string) => JSON.stringify(pathToFileURL(join(runtimeRoot, name, 'lib/index.js')).href);
  return `import {Context} from ${url('cordis')};\n` +
    `import {CredentialProvider} from ${url('dsh-credentials')};\n` +
    `import {AuthorizationService} from ${url('dsh-authorization')};\n` +
    `import {PlatformAccount} from ${url('dsh-deepseek-account-platform')};\n` +
    `const timeoutMs=${timeoutMs};\n` + String.raw`
import {createServer} from 'node:http';
const KEY='deepseek-account-platform/default', DEVICE='deepseek-account-platform/device';
const issuer='https://platform.deepseek.com';
if(typeof process.send!=='function')throw Error('Missing private authorization channel');
const ctx=new Context(), records=new Map(), fibers=[];
let server, callback, account, running, listening, booting, closing, cancelled=false, started=false, grantSent=false;
const watchAbort=new AbortController();
const send=value=>new Promise((yes,no)=>{
 if(!process.connected){no(Error('channel closed'));return;}
 process.send(value,error=>error?no(Error('channel closed')):yes());
});
const safeUrl=value=>{
 const u=new URL(value);
 if(u.origin!==issuer||u.pathname!=='/dsh/authorize'||u.username||u.password||u.hash||value.length>8192)
  throw Error('Invalid authorization destination');
 return u.href;
};
class MemoryCredentials extends CredentialProvider {
 async readRecord(key){if(key!==KEY&&key!==DEVICE)throw Error('Unrelated credential denied');return records.get(key);}
 async describeRecord(key){const r=await this.readRecord(key);return{configured:!!r,writable:true,...r?{kind:r.kind}:{}};}
 async modifyRecord(key,mutate){
  const old=await this.readRecord(key), next=await mutate(old);
  if(next!==undefined){
   if(cancelled)throw Error('Authorization cancelled');
   if(next.kind!=='grant')throw Error('Invalid record');
   if(key===KEY&&(next.payload?.version!==1||next.payload?.issuer!==issuer||
    typeof next.payload?.token!=='string'||!/^[\x21-\x7e]{1,8192}$/.test(next.payload.token)))throw Error('Invalid grant');
   if(key===DEVICE&&(typeof next.payload?.id!=='string'||!/^[0-9a-f-]{36}$/.test(next.payload.id)))throw Error('Invalid device');
   records.set(key,structuredClone(next));this.notifyRecordUpdated(key);
  }
  return records.get(key);
 }
 async deleteRecord(key){await this.readRecord(key);records.delete(key);this.notifyRecordUpdated(key);}
 async resolve(){throw Error('Environment and API key lookup denied');}
 async listRecords(){throw Error('Credential enumeration denied');}
}
const finish=()=>closing??=(async()=>{
 cancelled=true;watchAbort.abort();clearTimeout(deadline);
 let clean=true;
 try{await listening;await booting;}catch{clean=false;}
 account??=ctx.get('deepseekAccount');
 try{const id=(await account?.getState())?.attempt?.id;if(id)await account.cancelSignIn(id);}catch{clean=false;}
 for(const fiber of fibers.reverse())try{await fiber.dispose();}catch{clean=false;}
 if(server?.listening)await new Promise(resolve=>{server.close(error=>{if(error)clean=false;resolve();});server.closeAllConnections();});
 records.clear();
 try{await send({kind:'closed',clean});}catch{}
 if(!clean)process.exitCode=1;
 if(process.connected)process.disconnect();
})();
const fail=async()=>{try{await send({kind:'failed'});}catch{}await finish();};
// A disconnected UI/parent or deadline never starts a replacement attempt.
const deadline=setTimeout(()=>void fail(),timeoutMs+10000);
process.once('disconnect',()=>void finish());
process.once('SIGTERM',()=>void finish());
async function start(){
 server=createServer((req,res)=>{
  const address=server.address();
  // Callback endpoint is loopback only, method/path/state are also checked by
  // the official provider. Do not log request URLs, codes or responses.
  if(!address||typeof address==='string'||req.headers.host!=='127.0.0.1:'+address.port||
   req.socket.remoteAddress!=='127.0.0.1'||!req.url||req.url.length>16384||req.method!=='GET'||
   !req.url.startsWith('/oauth/callback?')||!callback||cancelled){res.writeHead(404,{'cache-control':'no-store'}).end();return;}
  res.setHeader('referrer-policy','no-referrer');callback(req,res);
 });
 server.requestTimeout=10000;server.headersTimeout=10000;server.keepAliveTimeout=1000;
 listening=new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});await listening;
 if(cancelled)return;
 const address=server.address();if(!address||typeof address==='string')throw Error('No callback listener');
 ctx.provide('webServer',{register(route){
  if(callback||route.kind!=='exact'||route.path!=='/oauth/callback')throw Error('Unexpected callback route');
  callback=route.handler;return()=>{callback=undefined;};
 }});
 const load=async(plugin,config)=>{const fiber=ctx.plugin(plugin,config);fibers.push(fiber);await fiber;};
 booting=(async()=>{
 await load(MemoryCredentials);if(cancelled)return;
 await load(AuthorizationService);if(cancelled)return;
 await load(PlatformAccount,{platformOrigin:issuer,inferenceOrigin:'https://api.deepseek.com',desktopPlatform:null,
  allowLoopbackHttp:false,rewriteBrowserOrigin:false,requestHeaders:{},accountRequestHeaders:{},
  requestTimeoutMs:10000,balanceTimeoutMs:10000,logoutMaxRetries:0,logoutRetryDelayMs:1000,attemptTimeoutMs:timeoutMs});
 })();await booting;account=ctx.get('deepseekAccount');if(!account||cancelled)throw Error('Account host unavailable');
 const client={version:'tongzhou-account-candidate-1',locale:'zh-CN',timezoneOffsetSeconds:0};
 await account.startSignIn(client,'http://127.0.0.1:'+address.port,'web');
 for await(const state of account.watch(watchAbort.signal)){
  if(cancelled)break;
  const phase=state.attempt?.phase;
  if(phase==='waiting-browser')await send({kind:'waiting-browser',authorizeUrl:safeUrl(state.attempt.authorizeUrl)});
  else if(phase==='failed'||phase==='expired'||phase==='cancelled'){await fail();return;}
  else if(phase==='succeeded'){
   // Success is credential storage in this private host, not a usable model or
   // subscription. Bind identity using the provider's account profile only.
   const profile=await account.getProfile(client), grant=records.get(KEY)?.payload;
   if(cancelled)return;
   const accountId=profile?.status==='ready'?profile.value?.id:undefined;
   if(typeof accountId!=='string'||accountId.length<1||accountId.length>256||/[\x00-\x20\x7f]/.test(accountId)||
    !grant||grant.issuer!==issuer||grantSent)throw Error('Account identity unavailable');
   grantSent=true;
   await send({kind:'authorized',issuer,accountId,token:grant.token});
   // The parent records the grant only after a clean exit, never from a page
   // callback or an ACP authentication claim. Wait for the official callback
   // and flow to finish before disposing its server.
   const id=(await account.getState())?.attempt?.id;if(id)await account.cancelSignIn(id);
   await finish();return;
  }
 }
}
process.on('message',m=>{
 if(!m||typeof m!=='object'||Array.isArray(m)||Object.keys(m).join()!=='kind')return;
 if(m.kind==='cancel'){void finish();return;}
 if(m.kind==='start'&&!started&&!cancelled){started=true;running=start().catch(()=>fail());}
});
await send({kind:'ready'});
`;
}
