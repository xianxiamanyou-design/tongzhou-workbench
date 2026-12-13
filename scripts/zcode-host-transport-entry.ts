// Bundled against the pinned official Host client; never executed from a project.
// @ts-expect-error build-time alias to the verified official client checkout
import { connectViaWebSocket } from '@relay/zcode-official-client';
import WS from 'ws';
import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { restrictZCodeHostService } from '../apps/worker/src/zcode-host-guard.js';
import { isZCodeProviderRejection, zcodeProviderRejection } from '../apps/worker/src/zcode-host-errors.js';

const methods = new Set(['createSession','setModel','setThoughtLevel','readSession','sendPrompt','disposeWorkspace','readSessionEvents']);
let socket: any;
const apiPromise = (async () => {
const tokenPath = join(process.cwd(),'host-access-token');
const st = await lstat(tokenPath);
if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 || (st.mode & 0o077) || st.uid !== process.getuid?.()) process.exit(1);
const token = (await readFile(tokenPath,'utf8')).trim();
if (!token || /[\r\n]/.test(token)) process.exit(1);
class LocalSocket extends WS {
  constructor(url: string) {
    if (url !== 'ws://127.0.0.1:4329/ws') throw Error('Invalid destination');
    super(url,{headers:{Cookie:`zcode_lite_token=${encodeURIComponent(token)}`},maxPayload:2097152});
    socket = this;
  }
}
Object.assign(globalThis,{WebSocket:LocalSocket});
const timer = setTimeout(()=>process.exit(1),10000);
const access = await connectViaWebSocket('ws://127.0.0.1:4329/ws',{onClose:()=>process.exit(1)});
clearTimeout(timer);
return restrictZCodeHostService(access.zcodeAgentService) as any;
})();
apiPromise.catch(()=>process.exit(1));
const seen = new Set<number>();
process.on('disconnect',()=>{socket?.close();process.exit(0);});
process.on('message',async (message: any)=>{
  if (!message || !Number.isSafeInteger(message.id) || message.id < 1 || seen.has(message.id) ||
      !methods.has(message.method) || Buffer.byteLength(JSON.stringify(message)) > 2097152 ||
      Object.keys(message).some(k=>!['id','method','params'].includes(k))) process.exit(1);
  seen.add(message.id);
  if(seen.size>12000) process.exit(1);
  try {
    const api = await apiPromise;
    const value=await api[message.method](message.params);
    const response={id:message.id,ok:true,value};
    if(Buffer.byteLength(JSON.stringify(response))>2097152) throw Error('oversize');
    process.send?.(response);
  } catch (error) {
    process.send?.({id:message.id,ok:false,
      ...(isZCodeProviderRejection(message.method,error) ? {rejection:zcodeProviderRejection} : {})});
  }
});
