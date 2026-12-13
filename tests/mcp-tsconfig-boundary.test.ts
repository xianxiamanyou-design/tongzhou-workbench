import { expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { QoderRuntime } from '../apps/worker/src/qoder-runtime.js';
import { createZCodeToolSession } from '../apps/worker/src/zcode-tool-session.js';

const platformConfig = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const fixtureProgram = fileURLToPath(new URL('./fixtures/qoder-acp.mjs', import.meta.url));
type Descriptor = { command: string; args: string[]; env: { name: string; value: string }[] };
type Observation = { operation: string; path: string };
const osEnvironment = () => process.platform === 'win32'
  ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }
  : { PATH: '/usr/bin:/bin' };

async function syntheticCwd(mode: 'malformed' | 'foreign-extends') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relay-mcp-tsconfig-中文 space-')));
  const taskConfig = join(root, 'tsconfig.json'), foreignConfig = join(root, 'foreign-config.json');
  const log = join(root, 'fs-observations.jsonl'), observer = join(root, 'read-only-observer.cjs');
  await writeFile(foreignConfig, JSON.stringify({ compilerOptions: { target: 'ES5' } }));
  await writeFile(taskConfig, mode === 'malformed' ? '{ this is not JSON' : JSON.stringify({ extends: './foreign-config.json', compilerOptions: { baseUrl: '.' } }));
  // Observe only exact synthetic/config files. No file content, credentials,
  // broad directory listing, Agent process, or production preload option.
  await writeFile(observer, `const fs=require('node:fs'), p=require('node:path'), u=require('node:url');
const watched=new Set(${JSON.stringify([platformConfig, taskConfig, foreignConfig])});
const append=fs.appendFileSync.bind(fs), normalize=x=>x instanceof URL?u.fileURLToPath(x):typeof x==='string'?p.resolve(x):'';
for(const op of ['readFileSync','statSync','existsSync']){const original=fs[op];fs[op]=function(...args){const target=normalize(args[0]);if(watched.has(target))append(${JSON.stringify(log)},JSON.stringify({operation:op,path:target})+'\\n');return original.apply(this,args)}}
require('node:module').syncBuiltinESMExports();
`);
  return { root, taskConfig, foreignConfig, log, observer };
}
async function observations(log: string): Promise<Observation[]> {
  return (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}
function expectPlatformOnly(events: Observation[], taskConfig: string, foreignConfig: string) {
  expect(events).toContainEqual({ operation: 'readFileSync', path: platformConfig });
  expect(events.some(event => event.path === taskConfig || event.path === foreignConfig)).toBe(false);
}

async function runMcp(descriptor: Descriptor, cwd: string, observer: string, fixed = true) {
  const child = spawn(descriptor.command, ['--require', observer, ...descriptor.args], {
    cwd, env: { ...osEnvironment(), ...Object.fromEntries(descriptor.env.filter(item => fixed || item.name !== 'TSX_TSCONFIG_PATH').map(item => [item.name, item.value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  const reader = createInterface({ input: child.stdout });
  let sequence = 0;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  reader.on('line', line => {
    const message = JSON.parse(line), current = pending.get(message.id);
    if (current) { clearTimeout(current.timer); pending.delete(message.id); current.resolve(message); }
  });
  const ask = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('Synthetic MCP deadline')); }, 5000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    expect((await ask('initialize')).result.capabilities).toEqual({ tools: {} });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const result = await ask('tools/call', { name: 'workbench_tool', arguments: { action: 'read', path: 'document.md' } });
    expect(result.result.isError).not.toBe(true);
  } finally {
    child.stdin.end();
    // The synthetic bridge has no task/model. Only this exact test child is
    // stopped on a test failure, never an Agent or an unresolved business run.
    child.kill('SIGTERM'); await exited; reader.close();
    for (const current of pending.values()) clearTimeout(current.timer);
  }
  expect(stderr).not.toContain('TransformError');
}

it.each(['malformed', 'foreign-extends'] as const)('ZCode MCP uses its absolute platform config with %s task configuration', async mode => {
  const fixture = await syntheticCwd(mode);
  const session = await createZCodeToolSession(async () => ({ content: 'synthetic selected document' }));
  try {
    const descriptor = session.params.mcpServers[0];
    expect(descriptor.env.at(-1)).toEqual({ name: 'TSX_TSCONFIG_PATH', value: platformConfig });
    await runMcp(descriptor, fixture.root, fixture.observer);
    expectPlatformOnly(await observations(fixture.log), fixture.taskConfig, fixture.foreignConfig);
  } finally { await session.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

it.each(['malformed', 'foreign-extends'] as const)('Qoder synthetic ACP launches the real MCP bridge using platform config with %s task configuration', async mode => {
  const fixture = await syntheticCwd(mode), traffic = join(fixture.root, 'synthetic-acp.jsonl');
  const tools: unknown[] = [];
  const runtime = new QoderRuntime(fixture.root, async () => ({ binary: process.execPath, args: [fixtureProgram],
    env: { ...osEnvironment(), FIXTURE_MODE: 'tool', FIXTURE_LOG: traffic, FIXTURE_MCP_OBSERVER: fixture.observer,
      TSX_TSCONFIG_PATH: fixture.taskConfig } }));
  try {
    const result = await runtime.start({ cwd: fixture.root, taskKind: 'document', role: 'develop', model: 'qfmodel',
      input: 'Synthetic fixture only', event: () => {}, session: () => {}, tool: async value => { tools.push(value); return { saved: true }; } });
    expect(result).toEqual({ output: 'tool saved', stopped: false });
    expect(tools).toEqual([{ action: 'write', path: 'document.md', content: '# Fixture\n' }]);
    const create = (await readFile(traffic, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(item => item.method === 'session/new');
    expect(create.params.bridgeTsconfig).toBe(platformConfig);
    expect(create.params.bridgeEnvNames).toEqual(['RELAY_BRIDGE_SOCKET', 'RELAY_BRIDGE_TOKEN', 'TSX_TSCONFIG_PATH']);
    expectPlatformOnly(await observations(fixture.log), fixture.taskConfig, fixture.foreignConfig);
  } finally { runtime.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

it('the real Node/tsx negative control observes task config when the explicit platform binding is absent', async () => {
  const fixture = await syntheticCwd('malformed');
  const session = await createZCodeToolSession(async () => ({ content: 'synthetic' }));
  try {
    await runMcp(session.params.mcpServers[0], fixture.root, fixture.observer, false);
    expect(await observations(fixture.log)).toContainEqual({ operation: 'readFileSync', path: fixture.taskConfig });
  } finally { await session.close(); await rm(fixture.root, { recursive: true, force: true }); }
});
