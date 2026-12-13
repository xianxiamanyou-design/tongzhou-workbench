import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { agentPolicyDependencies, agentPolicyDependenciesSync, agentPolicySource, AGENT_POLICY_CONTRACT } from '../apps/worker/src/agent-policy-dependencies.js';

const folders: string[] = [];
afterEach(async () => { for (const path of folders.splice(0)) await rm(path, {recursive:true,force:true}); });
const appSource = `import { Social } from './social.js';
import { socialRoutes } from './social-routes.js';
import { authorize } from './work-access.js';
export async function createApp(engine:any,auth:any,app:any,userId:any,identity:any,limits:any) {
 const social = new Social(engine.store, auth, engine.bus, limits);
 socialRoutes(app, social, userId, req => identity(req)?.user.id);
 app.addHook('onRequest', async req => { if (!auth.csrfValid(req)) throw Error('CSRF'); });
 app.post('/api/run', req => { authorize(req); return engine.start(req); });
}`;
async function fixture() {
  const root = await mkdtemp(join(tmpdir(),'tongzhou-policy-fixture-')); folders.push(root);
  const put = async (path:string,text:string) => {
    await mkdir(dirname(join(root,path)),{recursive:true,mode:0o700}); await writeFile(join(root,path),text,{mode:0o600});
  };
  const files = ['apps/server/src/app.ts','apps/server/src/engine.ts','apps/server/src/collab.ts',
    'apps/server/src/files.ts','apps/server/src/work-access.ts','apps/server/src/runtime-integration.ts',
    'apps/server/src/runtime-releases.ts','apps/server/src/runtime-acceptance.ts','apps/worker/src/runtime-identity.ts',
    'apps/worker/src/agent-policy-dependencies.ts','apps/worker/src/connectors.ts','apps/worker/src/codex-path.ts',
    'apps/worker/src/hermes_bridge.py','apps/worker/src/hermes_models.py','apps/worker/src/hermes_outcome.py',
    'apps/worker/src/qoder-runtime.ts','apps/worker/src/qoder-process.ts','apps/worker/src/qoder-proof.ts',
    'scripts/qoder-offline-inspection.ts','scripts/qoder-bundle-audit.ts','apps/worker/src/zcode-driver.ts',
    'apps/worker/src/zcode-deployment.ts','scripts/zcode-host-transport-entry.ts','scripts/build-zcode-transport.ts'];
  for (const path of files) await put(path,'export const fixtureOnly = true;');
  await put('apps/server/src/app.ts',appSource);
  await put('apps/server/src/work-access.ts',`import { z } from 'zod'; export function authorize(req:any) { return z.string().parse(req.userId); }`);
  await put('apps/server/src/files.ts',`export function tool(input:any) { if (input.action !== 'read') throw Error('blocked'); }`);
  await put('apps/server/src/social.ts','throw Error("THIS FILE MUST NOT EXECUTE");');
  await put('apps/server/src/social-routes.ts','throw Error("THIS FILE MUST NOT EXECUTE");');
  await put('apps/web/src/appearance.ts','export const theme = "blue";');
  const lock = {lockfileVersion:3,packages:{
    'node_modules/tsx':{version:'4.20.0',integrity:'fixture-tsx'},
    'node_modules/typescript':{version:'5.9.0',integrity:'fixture-typescript'},
    'node_modules/zod':{version:'3.25.0',integrity:'fixture-zod',dependencies:{'fixture-child':'1.0.0'}},
    'node_modules/fixture-child':{version:'1.0.0',integrity:'fixture-child'},
    'node_modules/unused-ui':{version:'1.0.0',integrity:'fixture-ui'},
  }};
  await put('package-lock.json',JSON.stringify(lock));
  await put('tsconfig.json',JSON.stringify({compilerOptions:{target:'ES2022',module:'ESNext'}}));
  return {root,put,lock,inspect:(agent:'codex'|'hermes'|'qoder-cn'|'zcode'='codex')=>agentPolicyDependencies(root,agent)};
}

async function independentBackupRouteFixture(){
  const f=await fixture(),source=await readFile(new URL('../apps/server/src/app.ts',import.meta.url),'utf8'),
    file=ts.createSourceFile('app.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS),
    createApp=file.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='createApp');
  if(!createApp||!ts.isFunctionDeclaration(createApp)||!createApp.body)throw Error('Missing actual createApp');
  const registration=createApp.body.statements.find(node=>ts.isIfStatement(node)&&node.expression.getText(file)==='services.backups');
  const status=createApp.body.statements.find(node=>ts.isExpressionStatement(node)&&ts.isCallExpression(node.expression)&&
    ts.isPropertyAccessExpression(node.expression.expression)&&node.expression.expression.expression.getText(file)==='app'&&
    node.expression.expression.name.text==='get'&&ts.isStringLiteral(node.expression.arguments[0])&&node.expression.arguments[0].text==='/api/backups/status');
  if(!registration||!status)throw Error('Actual backup registration/status changed; review the projection');
  const statements=[registration.getText(file),status.getText(file)],body=appSource.replace('limits:any)','limits:any,services:any,hosts:any,origins:any)'),
    app=`import {registerBackupReceiptRoutes} from './backup-receipt-routes.js';\n`+body.slice(0,body.lastIndexOf('}'))+statements.join('\n')+'\n}';
  await f.put('apps/server/src/app.ts',app);
  const routes=await readFile(new URL('../apps/server/src/backup-receipt-routes.ts',import.meta.url),'utf8');
  await f.put('apps/server/src/backup-receipt-routes.ts',routes);
  await f.put('apps/server/src/backup-receipts.ts',`import {backupOnly} from './backup-maintenance.js'; export const registerBackupReceiptRoutes=backupOnly; export const backupTool=backupOnly;`);
  await f.put('apps/server/src/backup-maintenance.js','export const backupOnly = () => false;');
  return {...f,app,statements,routes};
}

it('physically separates backup maintenance while binding the actual HTTP routes in all four Agent closures',async()=>{
  const f=await independentBackupRouteFixture(),agents=['codex','hermes','qoder-cn','zcode'] as const,before=new Map();
  for(const agent of agents){const p=await f.inspect(agent);before.set(agent,p);expect(agentPolicyDependenciesSync(f.root,agent)).toEqual(p);const paths=p.files.map(([path])=>path);expect(paths).toContain('apps/server/src/backup-receipt-routes.ts');expect(paths).not.toContain('apps/server/src/backup-receipts.ts');}
  await f.put('apps/server/src/backup-maintenance.js','throw Error("THIS BACKUP MODULE MUST NOT EXECUTE"); export const backupOnly = () => "new maintenance";');
  await f.put('apps/server/src/backup-receipts.ts',`import {backupOnly} from './backup-maintenance.js'; export const registerBackupReceiptRoutes=backupOnly; export const backupTool=backupOnly; export const newOfflinePreflight=()=>true;`);
  for(const agent of agents)expect((await f.inspect(agent)).policyHash).toBe(before.get(agent).policyHash);
  const projected=agentPolicySource('apps/server/src/app.ts',f.app);
  expect(projected.imports).toContain('./backup-receipt-routes.js');expect(projected.imports).not.toContain('./backup-receipts.js');expect(projected.text).toContain('csrfValid');expect(projected.text).toContain('authorize');
  expect(agentPolicySource('apps/server/src/backup-receipt-routes.ts',f.routes).imports).toEqual(['zod']);
});

it.each(['callback-identity','callback-csrf','route-argument','status-handler','new-registration','side-effect-import','changed-import'] as const)('binds backup %s changes without any backup projection exemption',async issue=>{
  const f=await independentBackupRouteFixture(),before=await f.inspect();let changed=f.app;
  if(issue==='callback-identity')changed=changed.replace('userId:current.user.id','userId:"different-user"');
  if(issue==='callback-csrf')changed=changed.replace('!auth.csrfValid(current.record','auth.csrfValid(current.record');
  if(issue==='route-argument')changed=changed.replace('registerBackupReceiptRoutes(app,services.backups,','registerBackupReceiptRoutes(app,services.other,');
  if(issue==='status-handler')changed=changed.replace('services.backups.status(userId(req))','services.backups.status("different-user")');
  if(issue==='new-registration')changed=changed.replace('const social =',`app.post('/api/new-backup',req=>registerBackupReceiptRoutes(app,services.backups,req));\n const social =`);
  if(issue==='side-effect-import')changed=`import './backup-receipts.js';\n`+changed;
  if(issue==='changed-import'){await f.put('apps/server/src/backup-other.js',`export {registerBackupReceiptRoutes} from './backup-receipts.js';`);changed=changed.replace("from './backup-receipt-routes.js'","from './backup-other.js'");}
  expect(changed).not.toBe(f.app);await f.put('apps/server/src/app.ts',changed);
  const actual=await f.inspect();expect(actual.policyHash).not.toBe(before.policyHash);
  expect(actual.files.map(([path])=>path)).toContain(['side-effect-import','changed-import'].includes(issue)?'apps/server/src/backup-receipts.ts':'apps/server/src/backup-receipt-routes.ts');
  expect(agentPolicyDependenciesSync(f.root,'codex')).toEqual(actual);
});

it('retains shared identity/request checks and unknown side effects next to independent backup routes',async()=>{
  const f=await independentBackupRouteFixture(),before=(await f.inspect()).policyHash;
  for(const changed of [
    f.app.replace('auth.csrfValid(req)','auth.csrfValid(req,"changed-hook")'),
    f.app.replace('const social =',`identity = () => ({user:{id:'different'}}); const social =`),
    f.app.replace('const social =',`app.addHook('onRequest',req=>engine.start(req)); const social =`),
    f.app.replace('const social =',`services.backups.startAgent = engine.start; const social =`),
  ]){expect(changed).not.toBe(f.app);await f.put('apps/server/src/app.ts',changed);expect((await f.inspect()).policyHash).not.toBe(before);}
});

it.each(['request-hook','csrf','machine-identity','extra-registration','side-effect'] as const)('binds an internal backup route %s change to the real policy',async issue=>{
  const f=await independentBackupRouteFixture(),before=await f.inspect();let changed=f.routes;
  if(issue==='request-hook')changed=changed.replace('!access.hosts.has(','access.hosts.has(');
  if(issue==='csrf')changed=changed.replace("req.headers['x-relay-csrf']!==identity.csrf","req.headers['x-relay-csrf']===identity.csrf");
  if(issue==='machine-identity')changed=changed.replace('signed.userId!==identity.userId','signed.userId===identity.userId');
  if(issue==='extra-registration')changed=changed.replace("scoped.get('/api/backups/confirmations'",`scoped.post('/api/unreviewed-agent',req=>(receipts as any).startAgent(req));\n    scoped.get('/api/backups/confirmations'`);
  if(issue==='side-effect')changed=changed.replace("scoped.addHook('onRequest'",`scoped.addHook('preHandler',req=>(receipts as any).grant(req));\n    scoped.addHook('onRequest'`);
  expect(changed).not.toBe(f.routes);await f.put('apps/server/src/backup-receipt-routes.ts',changed);
  const actual=await f.inspect();expect(actual.policyHash).not.toBe(before.policyHash);expect(actual.files.map(([path])=>path)).toContain('apps/server/src/backup-receipt-routes.ts');expect(agentPolicyDependenciesSync(f.root,'codex')).toEqual(actual);
});

it('the current four product Agent closures include backup routes but exclude the backup implementation',async()=>{
  const root=fileURLToPath(new URL('../',import.meta.url)),source=await readFile(join(root,'apps/server/src/app.ts'),'utf8'),projected=agentPolicySource('apps/server/src/app.ts',source);
  expect(projected.imports).toContain('./backup-receipt-routes.js');expect(projected.imports).not.toContain('./backup-receipts.js');expect(projected.text).toContain('auth.csrfValid');expect(projected.text).toContain('identity(req)');expect(projected.text).toContain('onRequest');
  for(const agent of ['codex','hermes','qoder-cn','zcode'] as const){
    const p=await agentPolicyDependencies(root,agent),paths=p.files.map(([path])=>path);
    expect(paths.filter(path=>path==='apps/server/src/backup-receipts.ts'||path.startsWith('scripts/cloud-backup-'))).toEqual([]);
    for(const path of ['apps/server/src/app.ts','apps/server/src/backup-receipt-routes.ts','apps/server/src/work-access.ts','apps/worker/src/agent-policy-dependencies.ts'])expect(paths).toContain(path);
  }
},30000);

it('preserves the old backup route export as the exact same implementation',async()=>{
  const current=await import('../apps/server/src/backup-receipt-routes.js'),legacy=await import('../apps/server/src/backup-receipts.js');
  expect(legacy.registerBackupReceiptRoutes).toBe(current.registerBackupReceiptRoutes);
});

it('uses the actual imported closure; social/UI and unused packages do not revoke a stable policy',async()=>{
  const f=await fixture(), before=await f.inspect();
  expect(agentPolicyDependenciesSync(f.root,'codex')).toEqual(before);
  expect(before.contract).toBe(AGENT_POLICY_CONTRACT);
  expect(before.files.map(([path])=>path)).not.toContain('apps/server/src/social.ts');
  expect(before.dependencies.map(([path])=>path)).toContain('node_modules/fixture-child');
  await f.put('apps/server/src/social.ts','export const newChatFeature = true;');
  await f.put('apps/web/src/appearance.ts','export const theme = "green";');
  f.lock.packages['node_modules/unused-ui'].version='2.0.0';await f.put('package-lock.json',JSON.stringify(f.lock));
  expect((await f.inspect()).policyHash).toBe(before.policyHash);
  f.lock.packages['node_modules/fixture-child'].version='2.0.0';await f.put('package-lock.json',JSON.stringify(f.lock));
  expect((await f.inspect()).policyHash).not.toBe(before.policyHash);
});

it('binds complete platform config semantics in async/sync policy while ignoring JSON formatting and object-key order', async () => {
  const f = await fixture();
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext' }, include: ['apps/**/*.ts'], exclude: ['temporary'] };
  await f.put('tsconfig.json', JSON.stringify(config));
  const before = await f.inspect();
  expect(before.files.filter(([path]) => path === 'tsconfig.json')).toHaveLength(1);
  expect(before.compilerOptions).toEqual(config.compilerOptions);
  await f.put('tsconfig.json', JSON.stringify({ exclude: config.exclude, include: config.include,
    compilerOptions: { module: 'ESNext', target: 'ES2022' } }, null, 4) + '\n');
  expect(await f.inspect()).toEqual(before);
  expect(agentPolicyDependenciesSync(f.root, 'codex')).toEqual(before);
  for (const changed of [{ ...config, include: ['apps/server/**/*.ts'] }, { ...config, exclude: ['other'] }]) {
    await f.put('tsconfig.json', JSON.stringify(changed));
    const actual = await f.inspect();
    expect(actual.policyHash).not.toBe(before.policyHash);
    expect(agentPolicyDependenciesSync(f.root, 'codex')).toEqual(actual);
  }
});

it.each([
  { extends: '../unbound.json' }, { extends: './local-but-unbound.json' }, { extends: [] },
  { references: [{ path: '../unbound' }] }, { references: [] },
  ...['baseUrl', 'paths', 'rootDirs', 'plugins'].map(key => ({ compilerOptions: { [key]: key === 'baseUrl' ? '.' : [] } })),
])('rejects unbound platform configuration sources instead of inheriting an earlier policy: %j', async addition => {
  const f = await fixture();
  const config = { compilerOptions: { target: 'ES2022', module: 'ESNext' }, ...addition };
  await f.put('tsconfig.json', JSON.stringify(config));
  await expect(f.inspect()).rejects.toThrow('平台执行配置须独立固定');
  expect(() => agentPolicyDependenciesSync(f.root, 'codex')).toThrow('平台执行配置须独立固定');
});

it('authorization, CSRF, controlled tools and unknown registrations always change the exact policy',async()=>{
  const f=await fixture(), before=(await f.inspect()).policyHash;
  await f.put('apps/server/src/work-access.ts',`import { z } from 'zod'; export function authorize(req:any) { return z.string().parse(req.ownerId); }`);
  expect((await f.inspect()).policyHash).not.toBe(before);
  await f.put('apps/server/src/work-access.ts',`import { z } from 'zod'; export function authorize(req:any) { return z.string().parse(req.userId); }`);
  await f.put('apps/server/src/app.ts',appSource.replace('auth.csrfValid(req)','auth.csrfValid(req, "new-policy")'));
  expect((await f.inspect()).policyHash).not.toBe(before);
  await f.put('apps/server/src/app.ts',appSource);
  await f.put('apps/server/src/files.ts',`export function tool(input:any) { if (input.action !== 'write') throw Error('blocked'); }`);
  expect((await f.inspect()).policyHash).not.toBe(before);
  await f.put('apps/server/src/files.ts',`export function tool(input:any) { if (input.action !== 'read') throw Error('blocked'); }`);
  await f.put('apps/server/src/app.ts',appSource.replace('socialRoutes(app, social, userId, req => identity(req)?.user.id);','socialRoutes(app, social, userId, req => "changed-authority");'));
  const changed=await f.inspect();expect(changed.policyHash).not.toBe(before);
  expect(changed.files.map(([path])=>path)).toContain('apps/server/src/social-routes.ts');
  await f.put('apps/server/src/app.ts',appSource + `\nexport { gateway } from './new-gateway.js';`);
  await expect(f.inspect()).rejects.toThrow();
  await f.put('apps/server/src/new-gateway.js','export const gateway = () => false;');
  expect((await f.inspect()).policyHash).not.toBe(before);
});

it('comments and erased display contracts are stable; unknown dynamic loading fails closed',async()=>{
  const f=await fixture(), before=(await f.inspect()).policyHash;
  const path='apps/worker/src/connectors.ts', original=await readFile(join(f.root,path),'utf8');
  await f.put(path,'// display-only notes\ninterface Display { title?: string; }\n'+original);
  expect((await f.inspect()).policyHash).toBe(before);
  await f.put(path,'export const load = (value:string) => import(value);');
  await expect(f.inspect()).rejects.toThrow('动态执行依赖');
  const projected=agentPolicySource('apps/server/src/app.ts',appSource);
  expect(projected.text).toContain('csrfValid');expect(projected.text).toContain('authorize');
  expect(projected.imports).not.toContain('./social.js');
  expect(agentPolicySource('apps/worker/src/fixture.ts',`export const toolEntry=new URL('./mcp-stdio.ts',import.meta.url);`).imports).toContain('./mcp-stdio.ts');
  expect(agentPolicySource('apps/worker/src/fixture.ts',`for(const path of ['./one.mjs','./two.mjs']) new URL(path,import.meta.url);`).imports).toEqual(['./one.mjs','./two.mjs']);
  expect(agentPolicySource('apps/worker/src/fixture.ts',`const files=['./one.mjs']; export function hashes(){for(const path of files) new URL(path,import.meta.url);}`).imports).toEqual(['./one.mjs']);
  for (const source of [
    `const files=['./one.mjs'];files.push(other);export function hashes(){for(const path of files) new URL(path,import.meta.url);}`,
    `for(const path of ['./one.mjs']){for(const path of other) new URL(path,import.meta.url);}`,
    `for(const path of ['./one.mjs']){try{}catch(path){new URL(path,import.meta.url);}}`,
  ]) expect(()=>agentPolicySource('apps/worker/src/fixture.ts',source)).toThrow('动态执行依赖');
  expect(()=>agentPolicySource('apps/worker/src/fixture.ts',`export function load(path:string) {return new URL(path,import.meta.url);}`)).toThrow('动态执行依赖');
});

it('covers the current product authorization, CSRF and controlled-tool checks, not only fixtures',async()=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  for (const [path,from,to] of [
    ['apps/server/src/app.ts','!auth.csrfValid(', 'auth.csrfValid('],
    ['apps/server/src/work-access.ts','!canWriteWork(store, projectId, actor)', 'canWriteWork(store, projectId, actor)'],
    ['apps/worker/src/tool-bridge.ts','!timingSafeEqual(supplied, Buffer.from(token))','timingSafeEqual(supplied, Buffer.from(token))'],
  ]) {
    const source=await readFile(join(root,path),'utf8');expect(source).toContain(from);
    expect(agentPolicySource(path,source.replaceAll(from,to)).text).not.toBe(agentPolicySource(path,source).text);
  }
});
