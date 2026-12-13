import { expect, it } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { QoderRuntime } from "../apps/worker/src/qoder-runtime.js";
import {
  UncertainRunError,
  type RuntimeContext,
} from "../apps/worker/src/connectors.js";
import { qoderSessionCatalog } from "../apps/worker/src/qoder-policy.js";

async function fixture(
  mode: string,
  kind: RuntimeContext["taskKind"] = "discussion",
) {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-runtime-"));
  const log = join(root, "calls.jsonl"),
    events: { kind: string; text: string }[] = [],
    tools: unknown[] = [];
  const sessions: unknown[] = [];
  const runtime = new QoderRuntime(root, async () => ({
    binary: process.execPath,
    args: [resolve("tests/fixtures/qoder-acp.mjs")],
    env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } : {}),
      FIXTURE_MODE: mode, FIXTURE_LOG: log },
  }));
  const ctx: RuntimeContext = {
    cwd: root,
    taskKind: kind,
    role: kind === "discussion" ? "answer" : "develop",
    model: "qfmodel",
    input: "Non-sensitive fixture",
    tool: async (value) => {
      tools.push(value);
      return { saved: true };
    },
    event: (kind, text) => events.push({ kind, text }),
    session: (...args) => { sessions.push(args); },
  };
  return { runtime, ctx, tools, events, sessions, log };
}
it("ACP generation reports session configuration separately, ignores other-session events, and provides no discussion tools", async () => {
  const f = await fixture("answer");
  expect(await f.runtime.start(f.ctx)).toEqual({
    output: "Qoder 问答验收完成",
    stopped: false,
  });
  expect(f.sessions).toEqual([["fixture-session"]]); // Not an actual model report.
  expect(f.events).toContainEqual({ kind: "effective_model", text: "qfmodel" });
  expect(f.events).toContainEqual({ kind: "effective_effort", text: "low" });
  expect(JSON.stringify(f.events)).not.toContain("must not leak");
  expect(f.tools).toHaveLength(0);
  expect(await readFile(f.log, "utf8")).toContain('"tools":0');
});
it.each(["mismatch", "effort-mismatch"])(
  "%s prevents sending any prompt",
  async (mode) => {
    const f = await fixture(mode);
    f.ctx.effort = "low";
    await expect(f.runtime.start(f.ctx)).rejects.toThrow(/模型|强度/);
    expect(await readFile(f.log, "utf8")).not.toContain("session/prompt");
  },
);
it.each(['accepted', 'rejected', 'cancelled'] as const)('ACP %s session identity ACK gates the first prompt', async outcome => {
  const f = await fixture('answer');
  let entered!:()=>void, release!:()=>void, reject!:(error:Error)=>void;
  const began=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>((yes,no)=>{release=yes;reject=no;});
  const cause=Error('synthetic session persistence refused');
  f.ctx.session=async()=>{entered();await gate;};
  const running=f.runtime.start(f.ctx).catch(error=>error);
  try{
    await began;expect(await readFile(f.log,'utf8')).not.toContain('session/prompt');
    if(outcome==='rejected')reject(cause);
    else {if(outcome==='cancelled')await f.runtime.cancel();release();}
    const result=await running,traffic=await readFile(f.log,'utf8');
    if(outcome==='accepted'){expect(result).toMatchObject({stopped:false});expect(traffic.match(/session\/prompt/g)).toHaveLength(1);}
    else {if(outcome==='rejected')expect(result).toBe(cause);else expect(result).toMatchObject({stopped:true});expect(traffic).not.toContain('session/prompt');}
  }finally{release();await running;f.runtime.close();}
});
it("unsupported reasoning settings do not silently fall back", async () => {
  const f = await fixture("answer");
  f.ctx.effort = "ultra";
  await expect(f.runtime.start(f.ctx)).rejects.toThrow("未确认支持");
  expect(await readFile(f.log, "utf8")).not.toContain("session/prompt");
});
it("the stdio MCP child reaches the bound tool through its private socket", async () => {
  const f = await fixture("tool", "document");
  expect((await f.runtime.start(f.ctx)).output).toBe("tool saved");
  expect(f.tools).toEqual([
    { action: "write", path: "document.md", content: "# Fixture\n" },
  ]);
});
it("disconnect after sending prompt leaves the run uncertain, never retries", async () => {
  const f = await fixture("disconnect");
  await expect(f.runtime.start(f.ctx)).rejects.toBeInstanceOf(
    UncertainRunError,
  );
  expect(
    (await readFile(f.log, "utf8")).match(/session\/prompt/g),
  ).toHaveLength(1);
});
it.each(["cancel-ack", "cancel-silent"])(
  "%s distinguishes cancellation response from process exit",
  async (mode) => {
    const f = await fixture(mode);
    const running = f.runtime.start(f.ctx).catch((e) => e);
    await expect
      .poll(async () => {
        try {
          return (await readFile(f.log, "utf8")).includes("session/prompt");
        } catch {
          return false;
        }
      })
      .toBe(true);
    await f.runtime.cancel();
    const result = await running;
    if (mode === "cancel-ack") expect(result).toMatchObject({ stopped: true });
    else expect(result).toBeInstanceOf(UncertainRunError);
  },
);
it("catalog machine IDs and per-model efforts are validated, not invented from display names", () => {
  const session = {
    models: {
      currentModelId: "qfmodel",
      availableModels: [{ modelId: "qfmodel", name: "Qwen3.8-Flash" }],
    },
    configOptions: [
      {
        id: "reasoning_effort",
        type: "select",
        options: [{ value: "vendor-unknown" }],
        currentValue: "vendor-unknown",
      },
    ],
  };
  expect(qoderSessionCatalog(session)).toEqual({
    current: "qfmodel",
    models: [{ id: "qfmodel", name: "Qwen3.8-Flash" }],
  });
  expect(() =>
    qoderSessionCatalog({
      models: { ...session.models, currentModelId: "display name" },
    }),
  ).toThrow("无法核对");
});
