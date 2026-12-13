import { readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { deploymentSchema, fingerprintDeployment, zcodeExecutionSources } from '../apps/worker/src/zcode-deployment.js';
import { agentPolicyDependencies } from '../apps/worker/src/agent-policy-dependencies.js';

// Host administrator maintenance only. No endpoint accepts these parameters.
const root=resolve(import.meta.dirname,'..');
const name=process.argv[2];
if(!name || !/^zcode-host-[A-Za-z0-9-]+$/.test(name)) throw Error('提供已检查的独立 Host 目录名');
const prefix=`.local/${name}`;
const worker=(await readdir(join(root,'apps/worker/src'))).filter(n=>n!=='zcode-usage.ts' && /^(?:zcode-[a-z-]+|connectors|tool-bridge|mcp-stdio)\.ts$/.test(n)).map(n=>`apps/worker/src/${n}`);
const dist=(await readdir(join(root,prefix,'packages/server/dist'))).filter(n=>n.endsWith('.js')).map(n=>`${prefix}/packages/server/dist/${n}`);
const policy=await agentPolicyDependencies(root,'zcode');
const manifest=deploymentSchema.parse({version:2,policyContract:policy.contract,policyHash:policy.policyHash,hostDirectory:name,files:[`${prefix}/start-host.mjs`,`${prefix}/relay-host-client.mjs`,`${prefix}/runtime/zcode.cjs`,`${prefix}/runtime/zcode-builtin.json`,'scripts/zcode-host-transport-entry.ts','apps/worker/src/native-proof-compatibility.ts',...zcodeExecutionSources,...dist,...worker,'packages/contracts/src/index.ts'].map(path=>({path,hash:'0'.repeat(64)}))});
const result=await fingerprintDeployment(root,manifest);
await writeFile(join(root,'.local/zcode-host-deployment.json'),JSON.stringify({...manifest,files:result.entries},null,2),{flag:'wx',mode:0o600});
console.log(JSON.stringify({registered:true,files:result.entries.length,fingerprint:result.fingerprint,executable:false}));
