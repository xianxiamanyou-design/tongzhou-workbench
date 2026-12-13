// Read-only official Host service. No sessions, prompts, purchases or quota resets.
// @ts-expect-error verified build alias
import {connectViaWebSocket} from '@relay/zcode-official-client';
import WS from 'ws';
import {readFile,lstat} from 'node:fs/promises';
const timer=setTimeout(()=>{process.stderr.write('usage_timeout');process.exit(1);},25000);
try {
 const st=await lstat('host-access-token');
 if(!st.isFile()||st.isSymbolicLink()||st.size>1024||(st.mode&0o077)||st.uid!==process.getuid?.())throw Error();
 const token=(await readFile('host-access-token','utf8')).trim();
 if(!token||/[\r\n]/.test(token))throw Error();
 let socket:any;
 Object.assign(globalThis,{WebSocket:class extends WS{constructor(url:string){
  if(url!=='ws://127.0.0.1:4329/ws')throw Error();
  super(url,{headers:{Cookie:`zcode_lite_token=${encodeURIComponent(token)}`},maxPayload:1048576});socket=this;
 }}});
 const access=await connectViaWebSocket('ws://127.0.0.1:4329/ws');
 if(process.argv[2]==='--refresh-catalog'){
  await access.providerSettingsService.refresh('relay-cold-start');
  process.stdout.write(JSON.stringify({refreshed:true}));socket?.close();clearTimeout(timer);process.exit(0);
 }
 const r=await access.usageStatsService.getEntitlementSnapshot({preferredProviderId:'account:zai-start-plan',accountAccess:{type:'zhipu-account',family:'zai',planKind:'start-plan'},requirePreferredProvider:true,allowEnvApiKey:false,includeSubscription:true});
 // No account identity, masked phone/email, tokens or session records cross this process.
 const result={authenticated:r.authenticated,unavailableReason:r.unavailableReason,startPlanExpired:r.startPlanExpired,
  provider:r.provider?.id,quota:r.quota,subscriptions:r.subscription?.details?.map((p:any)=>({name:p.productName,expiresAt:p.expireTime}))};
 const text=JSON.stringify(result);if(Buffer.byteLength(text)>65536)throw Error();
 process.stdout.write(text);socket?.close();clearTimeout(timer);process.exit(0);
}catch{clearTimeout(timer);process.stderr.write('usage_request_failed');process.exit(1);}
