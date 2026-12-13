import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexRuntime, HermesRuntime, type RuntimeContext } from '../apps/worker/src/connectors.js';
import { Rpc } from '../apps/worker/src/rpc.js';

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Real stdio framing, synthetic protocol only: no official CLI or model. */
async function fixture(agent: 'codex' | 'hermes') {
  const root = await mkdtemp(join(tmpdir(), 'relay-session-ack 中文 '));
  const log = join(root, 'methods.jsonl'), program = join(root, 'protocol.mjs');
  await writeFile(program, `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);appendFileSync(${JSON.stringify(log)},JSON.stringify({method:m.method,params:m.params})+'\\n');
 let result={};
 if(m.method==='config/read')result={config:{model:'fixture-model',features:{shell_tool:false}}};
 if(m.method==='account/read')result={account:{type:'chatgpt'}};
 if(m.method==='thread/start')result={thread:{id:'fixture-session'},model:'fixture-model',instructionSources:[]};
 if(m.method==='session/new')result={sessionId:'fixture-session',models:{currentModelId:'fixture-model'}};
 if(m.method==='_workbench/session_info')result={sessionId:'fixture-session',model:'fixture-model',agentModel:'fixture-model'};
 if(m.method==='turn/start')result={turn:{id:'fixture-turn'}};
 if(m.method==='session/prompt')result={stopReason:'end_turn'};
 if(m.id!==undefined)send({id:m.id,result});
 if(m.method==='turn/start')send({method:'turn/completed',params:{turn:{id:'fixture-turn',status:'completed'}}});
});
`, { mode: 0o600 });
  const runtime = agent === 'codex'
    ? new CodexRuntime((_args, cwd) => new Rpc(process.execPath, [program], cwd))
    : new HermesRuntime((_args, cwd) => new Rpc(process.execPath, [program], cwd));
  const gate = deferred(), entered = deferred(), identities: unknown[][] = [];
  const ctx: RuntimeContext = {
    cwd: root, model: 'fixture-model', input: 'SYNTHETIC-TASK-TEXT', role: 'develop', taskKind: 'document',
    tool: async () => { throw Error('unexpected tool'); }, event() {},
    session: async (...args) => { identities.push(args); if (identities.length === 1) { entered.resolve(); await gate.promise; } },
  };
  const traffic = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { runtime, ctx, gate, entered, identities, traffic, root,
    close: async () => {
      // Do not remove a protocol log while its dedicated child is still open.
      const child = runtime.rpc?.child;
      const closed = child && child.exitCode === null && child.signalCode === null
        ? new Promise<void>(resolve => child.once('exit', () => resolve())) : Promise.resolve();
      runtime.close(); await closed; await rm(root, { recursive: true, force: true });
    },
  };
}

it.each(['codex', 'hermes'] as const)('%s sends task text once only after the exact session identity ACK', async agent => {
  const f = await fixture(agent), running = f.runtime.start(f.ctx);
  try {
    await f.entered.promise;
    expect(f.identities[0]).toEqual(['fixture-session', undefined, 'fixture-model']);
    expect((await f.traffic()).filter(item => ['turn/start', 'session/prompt'].includes(item.method))).toEqual([]);
    f.gate.resolve(); expect(await running).toEqual({ output: '', stopped: false });
    const prompts = (await f.traffic()).filter(item => ['turn/start', 'session/prompt'].includes(item.method));
    expect(prompts).toHaveLength(1); expect(JSON.stringify(prompts)).toContain('SYNTHETIC-TASK-TEXT');
    if (agent === 'codex') expect(f.identities[1]).toEqual(['fixture-session', 'fixture-turn']);
  } finally { f.gate.resolve(); await running.catch(() => {}); await f.close(); }
});

it.each(['codex', 'hermes'] as const)('%s propagates a lost/rejected identity ACK without sending a task prompt', async agent => {
  const f = await fixture(agent), cause = Error('synthetic identity ACK lost');
  const running = f.runtime.start(f.ctx).catch(error => error);
  try {
    await f.entered.promise;
    expect((await f.traffic()).some(item => ['turn/start', 'session/prompt'].includes(item.method))).toBe(false);
    f.gate.reject(cause); expect(await running).toBe(cause);
    const traffic = await f.traffic();
    expect(traffic.some(item => ['turn/start', 'session/prompt'].includes(item.method))).toBe(false);
    expect(JSON.stringify(traffic)).not.toContain('SYNTHETIC-TASK-TEXT');
  } finally { f.gate.resolve(); await running; await f.close(); }
});

it.each(['codex', 'hermes'] as const)('%s cancellation while identity ACK is pending cannot start a later prompt', async agent => {
  const f = await fixture(agent), running = f.runtime.start(f.ctx);
  try {
    await f.entered.promise; await f.runtime.cancel(); f.gate.resolve();
    expect(await running).toEqual({ output: '', stopped: true });
    expect((await f.traffic()).some(item => ['turn/start', 'session/prompt'].includes(item.method))).toBe(false);
  } finally { f.gate.resolve(); await running.catch(() => {}); await f.close(); }
});
