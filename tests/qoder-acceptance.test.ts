import { createMockHostEngine } from './mock-host-engine.js';
import { expect, it, vi } from "vitest";
import { expectPlatformCodeTest, hasPlatformCodeSandbox } from './platform-code-test.js';
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine, startSchema } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { QoderAcceptance } from "../apps/server/src/qoder-acceptance.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { id, Store } from "../apps/server/src/store.js";
import {
  qoderBinaryHash,
  qoderRelease,
} from "../apps/worker/src/qoder-process.js";
import {
  qoderAdapterVersion,
  qoderPolicyVersion,
} from "../apps/worker/src/qoder-policy.js";
import type {
  AgentProductStatus,
  Run,
  QoderAcceptance as Suite,
} from "../packages/contracts/src/index.js";
import { backup, restore } from "../scripts/backup.js";
import { Comparisons } from "../apps/server/src/comparisons.js";
import { checkTodoContract } from "../apps/server/src/qoder-functional-check.js";
import { example, fileHash, hash, saveSnapshot, collect } from "../apps/server/src/files.js";
import {
  qoderSafetyReady,
  qoderFingerprint,
} from "../apps/server/src/qoder-access.js";

const report: AgentProductStatus = {
  id: "qoder-cn",
  name: "Qoder CN",
  installed: true,
  authenticated: true,
  version: qoderRelease,
  binaryFingerprint: qoderBinaryHash,
  adapterVersion: qoderAdapterVersion,
  toolPolicyVersion: qoderPolicyVersion,
  protocolChecked: true,
  modelCatalogChecked: true,
  models: ["Qwen3.8-Flash"],
  sessionModel: "qfmodel",
  modelOptions: [{ id: "qfmodel", name: "Qwen3.8-Flash" }],
  executable: false,
  realTaskVerified: false,
  isolation: {
    requested: [],
    runtime: "verified",
    detail: "Synthetic test fixture only",
  },
  simulated: true,
  checkedAt: new Date().toISOString(),
  detail: "Synthetic fixture",
  nextStep: "Test only",
};
it('ZCode formal acceptance uses its own connection, model and immutable suite; previews never execute',async()=>{
  const f=await fixture({answer:'ZCode 问答验收完成'});
  try {
    const fingerprint='b'.repeat(64);
    f.engine.store.put('product_inspection',{...report,id:'zcode',adapterVersion:'managed-host-v1',toolPolicyVersion:'isolated-host-v1',binaryFingerprint:fingerprint});
    f.engine.store.put('agent_connection',{id:'agent-connection-zcode',agent:'zcode',ownerId:f.owner,deviceId:'local-mac',
      quotaGroup:'zcode-start-plan',createdAt:new Date().toISOString(),state:'enabled',health:'ready',releaseState:'verification_only',
      verificationFingerprint:fingerprint,defaultModel:'GLM-5.3-Flash',models:[{id:'GLM-5.3-Flash',name:'GLM',supportedReasoningEfforts:['low']}],projectIds:[]});
    const acceptance=new QoderAcceptance(f.connections,'zcode');
    expect(()=>acceptance.status('another-user')).toThrow('本机');
    const r=acceptance.prepare(f.owner,{step:'answer'});
    expect(r.agent).toBe('zcode'); expect(r.data.model).toBe('GLM-5.3-Flash');
    expect(acceptance.prepare(f.owner,{step:'answer'}).id).toBe(r.id);
    expect(f.engine.store.all('run')).toHaveLength(0);
    expect(f.engine.store.all('zcode_acceptance')).toHaveLength(1);
    expect(f.engine.store.all('qoder_acceptance')).toHaveLength(0);
    await f.run(r);
    expect(acceptance.status(f.owner).steps[0].passed).toBe(true);
    expect(acceptance.status(f.owner).canRelease).toBe(false);
    const doc=acceptance.prepare(f.owner,{step:'document'});await f.run(doc);
    expect(acceptance.status(f.owner).steps[1].passed).toBe(true);
    expect(()=>acceptance.release(f.owner)).toThrow('验收');
    expect(f.connections.list(f.owner,'todo-example').some(c=>c.agent==='zcode')).toBe(false);
    const task=f.engine.createTask({title:'unauthorized',goal:'no',criteria:'no',developer:'zcode',reviewer:'codex'});
    expect(()=>f.engine.preview(task.id,startSchema.parse({role:'develop',requestId:id()}))).toThrow('私有样本');
  } finally {await f.engine.shutdown();}
});
it("a runtime verified bit alone cannot enable real access; offline proof is not real task acceptance", () => {
  const real = { ...report, simulated: false };
  expect(qoderSafetyReady(real, false)).toBe(false);
  const evidenced = {
    ...real,
    isolation: {
      ...real.isolation!,
      evidence: {
        kind: "local-offline-policy" as const,
        digest: "a".repeat(64),
        checkedAt: new Date().toISOString(),
      },
    },
  };
  expect(qoderSafetyReady(evidenced, false)).toBe(true);
  expect(evidenced.executable).toBe(false);
  expect(evidenced.realTaskVerified).toBe(false);
  expect(qoderFingerprint(evidenced)).not.toBe(qoderFingerprint(real));
  expect(qoderSafetyReady(evidenced, true)).toBe(false);
});
async function fixture(control = {answer:"Qoder 问答验收完成"}) {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-acceptance-"));
  const engine = createMockHostEngine(root, () => {
      const mock = new MockRuntime(),
        start = mock.start.bind(mock);
      mock.start = async (ctx) => {
        ctx.event("effective_model", ctx.model ?? "");
        if (ctx.taskKind === "discussion") {
          ctx.session("SIMULATED-QODER");
          ctx.event("text", control.answer);
          return { output: control.answer, stopped: false };
        }
        return start(ctx);
      };
      return mock;
    });
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(
    auth.prepareBootstrap()!,
    "owner",
    "test-password",
  );
  const collab = new Collab(engine, auth),
    connections = new Connections(engine, collab),
    acceptance = new QoderAcceptance(connections);
  connections.applyQoderCheck(report);
  const codex = await connections.check(
    "agent-connection-codex",
    owner.user.id,
  );
  engine.store.put("agent_connection", {
    ...codex,
    models: [...codex.models!, { id: "gpt-6-luna", name: "Test review model" }],
  });
  async function run(request: any) {
    const first = collab.confirmRequest(request.id, owner.user.id);
    expect(collab.confirmRequest(request.id, owner.user.id).id).toBe(first.id);
    await expect
      .poll(() => engine.store.get<Run>("run", first.id).state, {
        timeout: 10000,
      })
      .toBe("succeeded");
    await expect.poll(() => Boolean(engine.active)).toBe(false);
    return engine.store.get<Run>("run", first.id);
  }
  return {
    root,
    engine,
    auth,
    collab,
    connections,
    acceptance,
    owner: owner.user.id,
    run,
  };
}
for (const previouslyReleased of [false, true]) {
  it(`${previouslyReleased ? "restoring a released stable adapter keeps" : "first adapter release does not inherit"} existing project grants`, async () => {
    const f = await fixture();
    try {
      f.acceptance.prepare(f.owner, { step: "answer" });
      const suite = f.engine.store.all<Suite>("qoder_acceptance")[0];
      const releasedAt = "2026-09-30T10:00:00.000Z";
      if (previouslyReleased)
        f.engine.store.put("qoder_acceptance", { ...suite, releasedAt });
      const project = f.collab.createProject(f.owner, {
        name: "Existing authorized project", visibility: "shared",
      });
      const c = f.acceptance.connection()!;
      f.engine.store.put("agent_connection", { ...c, projectIds: [project.id] });
      // Isolate the grant transition. Other tests exercise real evidence gates;
      // this test does not create or relabel any model acceptance records.
      const status = f.acceptance.status(f.owner);
      const stub = vi.spyOn(f.acceptance, "status").mockReturnValue({ ...status, canRelease: true });
      try {
        expect(() => f.acceptance.release("another-user")).toThrow("本机");
        f.acceptance.release(f.owner);
      } finally { stub.mockRestore(); }
      const saved = f.acceptance.connection()!;
      expect(saved.projectIds).toEqual(previouslyReleased ? [project.id] : []);
      expect(saved.configVersion).toBe((c.configVersion ?? 1) + 1);
      if (previouslyReleased)
        expect(f.engine.store.get<Suite>("qoder_acceptance", suite.id).releasedAt).toBe(releasedAt);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally { await f.engine.shutdown(); }
  });
}
it("unknown isolation, spoofed validation markers and unverified direct API requests remain blocked", async () => {
  const f = await fixture();
  try {
    f.connections.applyQoderCheck({
      ...report,
      isolation: { ...report.isolation!, runtime: "unknown" },
    });
    expect(f.acceptance.status(f.owner)).toMatchObject({
      safetyReady: false,
      canRelease: false,
    });
    expect(() => f.acceptance.prepare(f.owner, { step: "answer" })).toThrow(
      "权限检查未通过",
    );
    expect(() => f.acceptance.status("other-owner")).toThrow("本机");
    const task = f.engine.createTask({
      title: "spoof",
      goal: "spoof",
      criteria: "test",
      developer: "qoder-cn",
      reviewer: "codex",
      validationStep: "code",
    });
    expect(task.validationStep).toBeUndefined();
    expect(() =>
      f.engine.preview(
        task.id,
        startSchema.parse({ role: "develop", requestId: id() }),
      ),
    ).toThrow();
    expect(f.engine.store.all("run")).toHaveLength(0);
    expect(
      f.connections
        .list(f.owner, "todo-example")
        .some((c) => c.agent === "qoder-cn"),
    ).toBe(false);
    await expect(
      f.connections.update("agent-connection-qoder-cn", f.owner, {
        releaseState: "ready",
      }),
    ).rejects.toThrow();
  } finally {
    await f.engine.shutdown();
  }
});

it("manual retry preserves failed attempts, is idempotent, rejects stale pages and never starts on preview", async () => {
  const control={answer:"Qoder 问答完成。"};
  const f=await fixture(control);
  try {
    const first=f.acceptance.prepare(f.owner,{step:"answer"});
    const firstRun=await f.run(first);
    const status=f.acceptance.status(f.owner);
    expect(status.steps[0]).toMatchObject({executionState:"succeeded",passed:false,canRetry:true});
    expect(status.steps[0].state).toContain("AI 已回答");
    const retry={step:"answer",previousAttemptId:status.steps[0].attemptId,clientRequestId:id()};
    expect(()=>f.acceptance.retry("other",retry)).toThrow("所有者");
    const request=f.acceptance.retry(f.owner,retry);
    expect(request.id).not.toBe(first.id);
    expect(request.taskId).not.toBe(first.taskId);
    expect(request.input).toBe(first.input);
    expect(f.acceptance.retry(f.owner,retry).id).toBe(request.id);
    expect(f.acceptance.prepare(f.owner,{step:"answer"}).id).toBe(request.id);
    expect(()=>f.acceptance.retry(f.owner,{...retry,clientRequestId:id()})).toThrow("旧页面");
    expect(f.engine.store.all("run")).toHaveLength(1);
    expect(f.engine.store.get<Run>("run",firstRun.id).output).toBe(control.answer);
    control.answer="Qoder 问答验收完成";
    await f.run(request);
    expect(f.acceptance.status(f.owner).steps[0].canRetry).toBe(false);
    expect(f.acceptance.status(f.owner).history[0].attempts).toHaveLength(2);
    expect(()=>f.acceptance.retry(f.owner,{step:"answer",previousAttemptId:f.acceptance.status(f.owner).steps[0].attemptId,clientRequestId:id()})).toThrow("明确结束且未通过");
    const document=f.acceptance.prepare(f.owner,{step:"document"});
    f.engine.store.put("execution_request",{...document,state:"expired"});
    const next=f.acceptance.retry(f.owner,{step:"document",previousAttemptId:f.acceptance.status(f.owner).steps[1].attemptId,clientRequestId:id()});
    expect(next.id).not.toBe(document.id);
    expect(f.acceptance.status(f.owner).steps[0].passed).toBe(true);
  } finally {await f.engine.shutdown();}
});

it("unknown execution blocks retries; v9 migration preserves old inputs and produces historical references", async () => {
  const f=await fixture({answer:"incorrect"});
  let closed=false;
  try {
    const request=f.acceptance.prepare(f.owner,{step:"answer"});
    const run=await f.run(request);
    f.engine.store.put("run",{...run,state:"unknown"});
    expect(f.acceptance.status(f.owner).steps[0].canRetry).toBe(false);
    expect(()=>f.acceptance.retry(f.owner,{step:"answer",previousAttemptId:f.acceptance.status(f.owner).steps[0].attemptId,clientRequestId:id()})).toThrow("明确结束");
    f.engine.store.put("run",run);
    const suite=f.acceptance.current()!;
    delete suite.steps.answer!.attemptId;
    f.engine.store.put("qoder_acceptance",suite);
    f.engine.store.db.exec("DELETE FROM objects WHERE kind='qoder_attempt'; PRAGMA user_version=9");
    const original=JSON.stringify(f.engine.store.get("execution_request",request.id));
    await f.engine.shutdown();closed=true;
    const upgraded=new Store(join(f.root,"data"));
    try {
      expect(upgraded.db.prepare("PRAGMA user_version").get()).toEqual({user_version:23});
      expect(JSON.stringify(upgraded.get("execution_request",request.id))).toBe(original);
      expect(upgraded.all("qoder_attempt")).toHaveLength(1);
      expect(upgraded.get<Suite>("qoder_acceptance",suite.id).steps.answer!.attemptId).toBeTruthy();
    } finally {upgraded.close();}
  } finally {if(!closed) await f.engine.shutdown();}
});

it("Agent-controlled passing tests cannot replace the platform contract, and disk tampering is detected", async () => {
  const f=await fixture();
  try {
    const files=example.map(v=>v.path.startsWith("tests/") ? {...v,content:"// deliberately empty tests",hash:hash("// deliberately empty tests")} : v);
    const version={id:id(),taskId:"fixture",files,hash:fileHash(files),diff:"fixture",summary:"fixture",createdAt:new Date().toISOString(),partial:false,
      test:{status:"passed" as const,source:"platform" as const,at:"",command:"fixture",cwd:"",exitCode:0,output:""}};
    await saveSnapshot(join(f.root,"artifacts"),version.id,files);
    const result=await checkTodoContract(f.root,version);
    expectPlatformCodeTest(result, 'failed', version.hash);
    await writeFile(join(f.root,"artifacts",version.id,"src/todo.mjs"),"export const bad=true;");
    await expect(checkTodoContract(f.root,version)).rejects.toThrow("固定源码文件已变化");
  } finally {await f.engine.shutdown();}
});
it("owner-confirmed synthetic steps preserve fixed code, stop unsupported verification, and never unlock real release", async () => {
  const f = await fixture();
  let closed = false;
  try {
    expect(() => f.acceptance.prepare(f.owner, { step: "document" })).toThrow(
      "前一步",
    );
    expect(f.engine.store.all("qoder_acceptance")).toHaveLength(0);
    let codeRun: Run | undefined;
    for (const step of ["answer", "document", "code", "review"] as const) {
      const before = f.engine.store.all("run").length;
      if (step === 'review' && !hasPlatformCodeSandbox) {
        expect(() => f.acceptance.prepare(f.owner, {step})).toThrow('前一步');
        expect(f.engine.store.all('run')).toHaveLength(before);
        expect(f.acceptance.status(f.owner).steps[3]).toMatchObject({passed: false, state: '未开始'});
        continue;
      }
      const request = f.acceptance.prepare(f.owner, { step });
      expect(f.acceptance.prepare(f.owner, { step }).id).toBe(request.id);
      expect(f.engine.store.all("run")).toHaveLength(before);
      const run = await f.run(request);
      if (step === "code") {
        codeRun = run;
        const version = f.engine.detail(run.taskId).versions.find(v => v.id === run.outputVersionId)!;
        expectPlatformCodeTest(version.test, 'passed', version.hash);
        expect(f.acceptance.status(f.owner).steps[2].passed).toBe(false);
        if (hasPlatformCodeSandbox) expect((await f.acceptance.verifyCode(f.owner)).passed).toBe(true);
        else {
          await expect(f.acceptance.verifyCode(f.owner)).rejects.toThrow('完整代码与项目测试证据');
          expect(f.acceptance.status(f.owner).steps[2]).toMatchObject({passed: false, canVerifyCode: false, executionState: 'succeeded', state: '代码差异或准确版本测试未通过'});
          expect(version.platformAcceptance).toBeUndefined();
        }
      }
      if (step === "review")
        expect(run.inputVersionId).toBe(codeRun!.outputVersionId);
      if (step !== 'code' || hasPlatformCodeSandbox)
        expect(f.acceptance.status(f.owner).steps.find((s) => s.step === step)).toMatchObject({ passed: true, state: "模拟通过（不计真实验收）" });
    }
    f.engine.adopt(codeRun!.taskId, codeRun!.outputVersionId!, f.owner, null);
    const exported = await f.engine.export(codeRun!.taskId);
    const version = f.engine.detail(codeRun!.taskId).versions.find(v => v.id === codeRun!.outputVersionId)!;
    expect(fileHash(await collect(exported.path, true))).toBe(version.hash);
    if (hasPlatformCodeSandbox) {
      const check = await f.acceptance.verifyExport(f.owner);
      expectPlatformCodeTest(check.test, 'passed', version.hash);
    } else {
      await expect(f.acceptance.verifyExport(f.owner)).rejects.toThrow('四步验收尚未完成');
      expect(f.engine.detail(codeRun!.taskId).reviews).toHaveLength(0);
      expect(version.platformAcceptance).toBeUndefined();
    }
    expect(f.acceptance.status(f.owner)).toMatchObject({
      exportChecked: hasPlatformCodeSandbox,
      canRelease: false,
    });
    expect(() => f.acceptance.release(f.owner)).toThrow("真实验收");
    expect(f.engine.store.all("run")).toHaveLength(hasPlatformCodeSandbox ? 4 : 3);
    expect(f.acceptance.connection()).toMatchObject({releaseState: 'verification_only', realTaskVerified: false});
    expect(
      await readFile(join(exported.path, "delivery/summary.md"), "utf8"),
    ).toContain("会话报告配置：qfmodel");
    await mkdir(join(f.root, "agent-profiles/qoder-cn"), { recursive: true });
    await writeFile(
      join(f.root, "agent-profiles/qoder-cn/auth.json"),
      "test-only-never-backup",
    );
    await mkdir(join(f.root, "proofs"), { mode: 0o700 });
    await writeFile(join(f.root, "proofs/qoder-offline-policy.json"), "test-only-must-recheck-on-restored-host");
    await f.engine.shutdown();
    closed = true;
    const target = join(f.root, "backup"),
      restored = join(f.root, "restored");
    await backup(f.root, target);
    await restore(target, restored);
    expect(await readFile(join(target, "manifest.json"), "utf8")).not.toContain(
      "agent-profiles",
    );
    expect(await readFile(join(target, "manifest.json"), "utf8")).not.toContain("proofs/");
    await expect(readFile(join(restored, "proofs/qoder-offline-policy.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const store = new Store(join(restored, "data"));
    try {
      expect(store.all<Suite>("qoder_acceptance")).toHaveLength(1);
      expect(
        store.get<any>("agent_connection", "agent-connection-qoder-cn"),
      ).toMatchObject({
        releaseState: "verification_only",
        health: "unchecked",
      });
      expect(
        store.get<any>("agent_connection", "agent-connection-qoder-cn")
          .verificationFingerprint,
      ).toBeUndefined();
      expect(store.all("product_inspection")).toHaveLength(0);
    } finally {
      store.close();
    }
  } finally {
    if (!closed) await f.engine.shutdown();
  }
}, 30000);
it("changed Qoder fingerprint expires only its requests and leaves original agents alone", async () => {
  const f = await fixture();
  try {
    const q = f.acceptance.prepare(f.owner, { step: "answer" });
    f.engine.store.put("execution_request", {
      id: "codex-unrelated",
      state: "pending",
      connectionId: "agent-connection-codex",
    });
    f.connections.applyQoderCheck({
      ...report,
      toolPolicyVersion: "new-policy-needs-proof",
    });
    expect(f.engine.store.get<any>("execution_request", q.id).state).toBe(
      "expired",
    );
    expect(
      f.engine.store.get<any>("execution_request", "codex-unrelated").state,
    ).toBe("pending");
    expect(() => f.collab.confirmRequest(q.id, f.owner)).toThrow("关闭");
    expect(f.engine.store.all("run")).toHaveLength(0);
  } finally {
    await f.engine.shutdown();
  }
});
it("the third synthetic connection reuses A/B, integration and code evidence without becoming a real connection", async () => {
  const f = await fixture();
  try {
    // Test-only DB fixture, impossible through the production update API.
    const q = f.acceptance.connection()!;
    f.engine.store.put("agent_connection", { ...q, releaseState: "ready" });
    const project = f.collab.createProject(f.owner, {
      name: "Qoder mock A/B",
      visibility: "private",
    });
    const comparisons = new Comparisons(f.engine, f.collab);
    const compared = await comparisons.create(project.id, f.owner, {
      requestId: id(),
      title: "A/B",
      goal: "filter",
      criteria: "test",
      kind: "code",
      a: { connectionId: q.id, model: "qfmodel" },
      b: { connectionId: "agent-connection-codex", model: "simulated-a" },
    });
    const runs: Run[] = [];
    for (const taskId of compared.branchIds)
      runs.push(
        await f.run(
          f.collab.createRequest(taskId, f.owner, {
            requestId: id(),
            role: "develop",
            allowTests: true,
          }),
        ),
      );
    expect(runs.map((r) => r.agent)).toEqual(["qoder-cn", "codex"]);
    expect(runs.every((r) => r.simulated)).toBe(true);
    expect(runs[0].quotaGroup).toBe("qoder-cn-account");
    const a = f.engine.detail(runs[0].taskId).versions[0],
      b = f.engine.detail(runs[1].taskId).versions[0];
    expect(a.test.codeHash).toBe(a.hash);
    expect(b.test.codeHash).toBe(b.hash);
    expect(a.id).not.toBe(b.id);
    const integrated = await comparisons.integrate(compared.id, f.owner, {
      requestId: id(),
      baselineVersionId: a.id,
      referenceVersionIds: [a.id, b.id],
      commentIds: [],
      instructions: "整合并验证",
      connection: { connectionId: q.id, model: "qfmodel" },
    });
    const merged = await f.run(
      f.collab.createRequest(integrated.id, f.owner, {
        requestId: id(),
        role: "develop",
        allowTests: true,
      }),
    );
    const version = f.engine.detail(merged.taskId).versions[0];
    expect(merged.taskId).not.toBe(a.taskId);
    expectPlatformCodeTest(version.test, 'passed', version.hash);
  } finally {
    await f.engine.shutdown();
  }
}, 30000);

it("inspection and execution records cannot silently overwrite each other on ID collision", async () => {
  const f = await fixture();
  try {
    expect(() =>
      f.engine.store.put("agent", { id: "qoder-cn", model: "wrong" }),
    ).toThrow("其他类型冲突");
    expect(f.acceptance.report()?.modelOptions?.[0].id).toBe("qfmodel");
    expect(f.acceptance.status(f.owner).safetyReady).toBe(true);
  } finally {
    await f.engine.shutdown();
  }
});
