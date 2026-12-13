import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolveZCodeTransportDeployment} from '../apps/worker/src/zcode-deployment.js';
const root=resolve(import.meta.dirname,'..'),data=join(root,'.local');
const {directory}=await resolveZCodeTransportDeployment(root,data);
const require=createRequire(join(directory,'packages/server/package.json'));
const {build}=require('esbuild');
const entry=join(root,'scripts/zcode-usage-entry.ts'),outfile=join(data,'zcode-usage-client.mjs');
await build({entryPoints:[entry],outfile,bundle:true,platform:'node',target:'node24',format:'esm',
 banner:{js:'import { createRequire } from "node:module"; const require=createRequire(import.meta.url);'},
 alias:{'@relay/zcode-official-client':join(directory,'packages/client/src/websocket.ts'),ws:require.resolve('ws')}});
const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
await writeFile(join(data,'zcode-usage-client.json'),JSON.stringify({hash:hash(await readFile(outfile)),sourceHash:hash(await readFile(entry))}),{mode:0o600});
console.log('只读额度客户端构建完成；未调用模型');
