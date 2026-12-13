import { createRequire } from 'node:module';
import { resolve,join } from 'node:path';
import { lstat } from 'node:fs/promises';
const root=resolve(import.meta.dirname,'..');
const name=process.argv[2];
if(!name||!/^zcode-host-[A-Za-z0-9-]+$/.test(name)) throw Error('需要已核验的独立 Host 名称');
const host=join(root,'.local',name);
if((await lstat(host)).isSymbolicLink()) throw Error('拒绝符号链接');
const require=createRequire(join(host,'packages/server/package.json'));
const {build}=require('esbuild');
await build({entryPoints:[join(root,'scripts/zcode-host-transport-entry.ts')],
  outfile:join(host,'relay-host-client.mjs'),bundle:true,platform:'node',target:'node24',format:'esm',
  banner:{js:'import { createRequire as relayCreateRequire } from "node:module"; const require = relayCreateRequire(import.meta.url);'},
  alias:{'@relay/zcode-official-client':join(host,'packages/client/src/websocket.ts'),ws:require.resolve('ws')},
});
console.log('已构建独立 Host 通信子进程；未发送模型正文。');
