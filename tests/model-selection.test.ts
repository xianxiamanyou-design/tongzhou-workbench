import { it, expect } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CodexRuntime,
  HermesRuntime,
  listModels,
  snapshotInstructionSources,
  verifyInstructionSources,
  type ProtocolRpcFactory,
} from "../apps/worker/src/connectors.js";
import { Rpc } from "../apps/worker/src/rpc.js";

// Exercise real stdio/RPC with an explicit trusted Node argv on every OS.
// These synthetic protocol fixtures do not claim native Agent acceptance.
const fixtureProtocol = (program: string): ProtocolRpcFactory =>
  (_args, cwd, env) => new Rpc(process.execPath, [program], cwd, env);

it("Codex 模型目录保留每个模型的思考强度，不把别的模型能力套用过来", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-effort-catalog-"));
  const command = join(root, "codex");
  const program = `#!${process.execPath}
import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
const result=m.method==='model/list'?{data:[{model:'gpt-6-luna',displayName:'GPT-6 Luna',supportedReasoningEfforts:[{reasoningEffort:'none'},{reasoningEffort:'high'}],defaultReasoningEffort:'high'},{model:'gpt-6-sol',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'ultra'}],defaultReasoningEffort:'low'}]}:{};
if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});`;
  await writeFile(command, program, { mode: 0o700 });
  const previous = process.env.RELAY_CODEX_BIN;
  process.env.RELAY_CODEX_BIN = command;
  try {
    const catalog = await listModels("codex", root, fixtureProtocol(command));
    expect(catalog.models[0].supportedReasoningEfforts).toEqual(["none", "high"]);
    expect(catalog.models[1].supportedReasoningEfforts).toEqual(["low", "ultra"]);
  } finally {
    if (previous === undefined) delete process.env.RELAY_CODEX_BIN;
    else process.env.RELAY_CODEX_BIN = previous;
  }
});

it("Hermes 会话思考强度不匹配时不发送正文", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-hermes-effort-"));
  const log = join(root, "methods.jsonl"), bin = join(root, "fake", "venv", "bin");
  await mkdir(bin, { recursive: true });
  const program = `#!${process.execPath}
import {createInterface} from 'node:readline'; import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);appendFileSync(${JSON.stringify(log)},JSON.stringify({method:m.method,params:m.params})+'\\n');
const result=m.method==='session/new'?{sessionId:'s',models:{currentModelId:'gpt-6-luna'}}:m.method==='_workbench/session_info'?{sessionId:'s',model:'gpt-6-luna',agentModel:'gpt-6-luna',reasoningConfig:{enabled:true,effort:'low'}}:{};
if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});`;
  await writeFile(join(bin, "python3"), program, { mode: 0o700 });
  await writeFile(join(bin, "hermes"), "synthetic locator");
  const previous = process.env.RELAY_HERMES_BIN;
  process.env.RELAY_HERMES_BIN = join(bin, "hermes");
  const launches: string[][] = [];
  const protocol = fixtureProtocol(join(bin, "python3"));
  const runtime = new HermesRuntime((args, cwd, env) => {
    launches.push([...args]);
    return protocol(args, cwd, env);
  });
  try {
    await expect(runtime.start({ cwd: root, model: "gpt-6-luna", effort: "high", input: "DO-NOT-SEND", role: "answer", event() {}, session() {}, tool: async () => ({}) })).rejects.toThrow("思考强度与选择不一致");
    const traffic = await readFile(log, "utf8");
    expect(traffic).not.toContain("DO-NOT-SEND");
    expect(traffic).not.toContain('"method":"session/prompt"');
    expect(launches).toEqual([["-B", expect.stringMatching(/hermes_bridge\.py$/)]]);
  } finally {
    runtime.close();
    if (previous === undefined) delete process.env.RELAY_HERMES_BIN;
    else process.env.RELAY_HERMES_BIN = previous;
  }
});

it.each(["codex", "hermes"])("%s 模型不匹配时不发送任务正文", async (agent) => {
  const root = await mkdtemp(join(tmpdir(), "relay-model-protocol-"));
  const log = join(root, "methods.jsonl"),
    bin = join(root, "fake", "venv", "bin");
  await mkdir(bin, { recursive: true });
  const program = `#!${process.execPath}
import {createInterface} from 'node:readline'; import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);appendFileSync(${JSON.stringify(log)},JSON.stringify({method:m.method,params:m.params})+'\\n');
const result = m.method==='account/read'?{account:{type:'chatgpt'}}:m.method==='config/read'?{config:{model:'requested-model',features:{shell_tool:false}}}:m.method==='thread/start'?{thread:{id:'synthetic'},model:'different-model'}:m.method==='session/new'?{sessionId:'synthetic',models:{currentModelId:'different-model'}}:m.method==='_workbench/session_info'?{sessionId:'synthetic',model:'different-model',agentModel:'different-model'}:{};
if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});
`;
  const command = agent === "codex" ? join(bin, "codex") : join(bin, "python3");
  await writeFile(command, program, { mode: 0o700 });
  await writeFile(join(bin, "hermes"), "synthetic locator");
  const key = agent === "codex" ? "RELAY_CODEX_BIN" : "RELAY_HERMES_BIN",
    previous = process.env[key];
  process.env[key] = agent === "codex" ? command : join(bin, "hermes");
  const runtime = agent === "codex" ? new CodexRuntime(fixtureProtocol(command)) : new HermesRuntime(fixtureProtocol(command));
  try {
    await expect(
      runtime.start({
        cwd: root,
        model: "requested-model",
        input: "NEVER-SEND-THIS",
        role: "develop",
        event() {},
        session() {},
        tool: async () => {
          throw Error("unexpected");
        },
      }),
    ).rejects.toThrow("不一致");
    const traffic = await readFile(log, "utf8");
    expect(traffic).not.toContain("NEVER-SEND-THIS");
    expect(traffic).not.toContain('"method":"turn/start"');
    expect(traffic).not.toContain('"method":"session/prompt"');
    if (agent === "codex")
      expect(traffic).toContain('"model":"requested-model"');
  } finally {
    runtime.close();
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

it("Codex 继承说明文件变化时在发送任务正文前失败", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-instruction-protocol-"));
  const log = join(root, "methods.jsonl");
  const source = join(root, "AGENTS.md");
  const command = join(root, "codex");
  await writeFile(source, "checked instructions", "utf8");
  const snapshots = await snapshotInstructionSources([source]);
  await expect(verifyInstructionSources([source], snapshots)).resolves.toEqual(
    snapshots,
  );
  const program = `#!${process.execPath}
import {createInterface} from 'node:readline'; import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);appendFileSync(${JSON.stringify(log)},JSON.stringify({method:m.method,params:m.params})+'\\n');
const result = m.method==='account/read'?{account:{type:'chatgpt'}}:m.method==='config/read'?{config:{model:'requested-model',features:{shell_tool:false}}}:m.method==='thread/start'?{thread:{id:'synthetic'},model:'requested-model',instructionSources:[${JSON.stringify(source)}]}:{};
if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});
`;
  await writeFile(command, program, { mode: 0o700 });
  await writeFile(source, "changed instructions", "utf8");
  const previous = process.env.RELAY_CODEX_BIN;
  process.env.RELAY_CODEX_BIN = command;
  const runtime = new CodexRuntime(fixtureProtocol(command));
  try {
    await expect(
      runtime.start({
        cwd: root,
        model: "requested-model",
        input: "NEVER-SEND-THIS",
        role: "develop",
        inheritedInstructionSnapshots: snapshots,
        event() {},
        session() {},
        tool: async () => {
          throw Error("unexpected");
        },
      }),
    ).rejects.toThrow("说明文件与最近连接检查不一致");
    const traffic = await readFile(log, "utf8");
    expect(traffic).not.toContain("NEVER-SEND-THIS");
    expect(traffic).not.toContain('"method":"turn/start"');
  } finally {
    runtime.close();
    if (previous === undefined) delete process.env.RELAY_CODEX_BIN;
    else process.env.RELAY_CODEX_BIN = previous;
  }
});

it("Hermes 续接通过平台专用状态核对模型后才发送任务正文", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-hermes-resume-"));
  const log = join(root, "methods.jsonl"),
    bin = join(root, "fake", "venv", "bin");
  await mkdir(bin, { recursive: true });
  const program = `#!${process.execPath}
import {createInterface} from 'node:readline'; import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);appendFileSync(${JSON.stringify(log)},JSON.stringify({method:m.method,params:m.params})+'\\n'); if(m.method==='session/load')process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'REPLAYED-OLD'}}}})+'\\n'); if(m.method==='session/prompt')process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'NEW-TURN'}}}})+'\\n');
const result=m.method==='initialize'?{protocolVersion:1}:m.method==='session/load'?{}:m.method==='_workbench/session_info'?{sessionId:'existing-session',model:'requested-model',agentModel:'requested-model'}:m.method==='session/prompt'?{stopReason:'end_turn'}:{};
if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});
`;
  const python = join(bin, "python3");
  await writeFile(python, program, { mode: 0o700 });
  await writeFile(join(bin, "hermes"), "synthetic locator");
  const previous = process.env.RELAY_HERMES_BIN;
  process.env.RELAY_HERMES_BIN = join(bin, "hermes");
  const runtime = new HermesRuntime(fixtureProtocol(join(bin, "python3")));
  const events: string[] = [];
  try {
    await expect(
      runtime.start({
        cwd: root,
        model: "requested-model",
        input: "SEND-AFTER-CHECK",
        role: "revise",
        resume: {
          sessionId: "existing-session",
          sessionStorePath: join(root, "state.db"),
        },
        sessionStorePath: join(root, "state.db"),
        event(_kind, text) {
          events.push(text);
        },
        session() {},
        tool: async () => {
          throw Error("unexpected");
        },
      }),
    ).resolves.toEqual({ output: "NEW-TURN", stopped: false });
    const traffic = await readFile(log, "utf8");
    expect(traffic).toContain('"method":"session/load"');
    expect(traffic).toContain('"method":"_workbench/session_info"');
    expect(traffic).toContain("SEND-AFTER-CHECK");
    expect(events).toContain("NEW-TURN");
    expect(events).not.toContain("REPLAYED-OLD");
  } finally {
    runtime.close();
    if (previous === undefined) delete process.env.RELAY_HERMES_BIN;
    else process.env.RELAY_HERMES_BIN = previous;
  }
});
