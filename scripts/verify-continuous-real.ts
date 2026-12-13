// Explicit opt-in acceptance of one plan + at most three bounded Goal steps.
// Only the shipped Todo sample and an authored, text-only project Skill are used.
import { open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Plans } from "../apps/server/src/plans.js";
import { Skills } from "../apps/server/src/skills.js";
import { Goals } from "../apps/server/src/goals.js";
import { Usage } from "../apps/server/src/usage.js";
import { id } from "../apps/server/src/store.js";
import {
  example,
  fileHash,
  collect,
  materialize,
  runTests,
} from "../apps/server/src/files.js";
import { checkTodoContract } from "../apps/server/src/qoder-functional-check.js";
import { mkdtemp } from "node:fs/promises";
import type {
  Run,
  ExecutionRequest,
  WorkGoal,
  PlanVersion,
  CodeVersion,
} from "../packages/contracts/src/index.js";

const root = resolve(".local"),
  actor = "local-owner";
const [action, key, versionId] = process.argv.slice(2);
if (
  ![
    "prepare",
    "plan",
    "prepare-goal",
    "goal",
    "resume-review",
    "delivery",
  ].includes(action ?? "")
)
  throw Error("Invalid acceptance action");
if (
  ["plan", "goal", "resume-review", "delivery"].includes(action) &&
  process.env.RELAY_REAL_CONTINUOUS !== "CURRENT_BATCH_APPROVED"
)
  throw Error("Requires explicit approval: plan plus at most three Goal steps");
const lockPath = join(root, "server.lock");
const lock = await open(lockPath, "wx", 0o600);
await lock.writeFile(JSON.stringify({ pid: process.pid }));
await lock.close();
let engine: Engine | undefined,
  usage: Usage | undefined,
  goals: Goals | undefined;
const print = (event: string, data: unknown) =>
  console.log(JSON.stringify({ event, data }));
try {
  engine = new Engine(root);
  if (
    engine.store
      .all<Run>("run")
      .some((r) =>
        [
          "queued",
          "running",
          "waiting_approval",
          "stopping",
          "unknown",
        ].includes(r.state),
      )
  )
    throw Error("Unresolved execution; no new calls");
  const collab = new Collab(engine, new Auth(engine.store)),
    plans = new Plans(collab),
    skills = new Skills(collab);
  goals = new Goals(collab);
  usage = new Usage(collab);
  const baseline = fileHash(example);
  if (action === "prepare") {
    if (
      engine.store
        .all<any>("task")
        .some((t) => t.title === "Plan Skill Goal 真实验收 v12")
    )
      throw Error("Acceptance task exists; inspect it rather than duplicate");
    const project = collab.createProject(actor, {
      name: "持续协作真实验收 v12",
      visibility: "private",
    });
    const skill = skills.import(
      actor,
      {
        name: "Todo 合约检查",
        category: "开发验收",
        sourceAgent: "平台合成非敏感样本",
        license: "项目自有文本",
        files: [
          {
            path: "SKILL.md",
            content:
              "# Todo 合约检查\n先用受控 read 工具读取本 Skill 的 references/contract.md；完整只读路径见请求末尾。\n开发与修订保持原有 API 行为，补测试和说明；审阅只读并指出有依据的问题。只使用平台提供的受控文件与测试工具，不新增权限、不改原示例。",
          },
          {
            path: "references/contract.md",
            content:
              '实现 listTodos(todos, status = "all")。支持 all、completed、pending；未传 status 与原有返回行为一致；非法状态抛错；空列表返回空列表；不修改输入或对象。保留 addTodo、completeTodo。补 tests/todo.test.mjs 与 README.md。测试只用平台受限测试工具。',
          },
        ],
      },
      project.id,
    );
    skills.publish(skill.id, actor);
    const task = engine.createTask(
      {
        title: "Plan Skill Goal 真实验收 v12",
        goal: '实现 listTodos(todos, status = "all")，支持 all、completed、pending；非法状态抛错；保留默认行为，不修改输入，补测试和说明。',
        criteria:
          "仅修改 Todo 独立副本；平台实际测试通过；指定另一 AI 只读审阅准确版本；不自动采纳。",
        kind: "code",
        developer: "qoder-cn",
        reviewer: "hermes",
        developerConnectionId: "agent-connection-qoder-cn",
        reviewerConnectionId: "agent-connection-hermes",
      },
      project.id,
      actor,
    );
    const r = collab.createRequest(task.id, actor, {
      requestId: id(),
      role: "plan",
      connectionId: "agent-connection-codex",
      model: "gpt-6-luna",
      useSkill: false,
      allowTests: false,
      skillVersionIds: [skill.id],
      feedback:
        "本次只生成简明可实施计划，不写代码、不运行测试。以上完成标准已确定，不扩展需求。后续指定 Qoder 开发、Hermes 只读审阅。",
    });
    print("preview", {
      taskId: task.id,
      projectId: project.id,
      skillVersionId: skill.id,
      skillHash: skill.hash,
      requestId: r.id,
      agent: r.agent,
      model: r.modelAtRequest,
      input: r.input,
    });
  } else if (action === "plan") {
    const r = engine.store.get<ExecutionRequest>("execution_request", key);
    if (
      r.state !== "pending" ||
      r.role !== "plan" ||
      r.modelAtRequest !== "gpt-6-luna"
    )
      throw Error("Expected one fresh fixed plan preview");
    print("confirmed-plan", {
      requestId: r.id,
      input: r.input,
      model: r.modelAtRequest,
    });
    const run = collab.confirmRequest(r.id, actor);
    print("started", { runId: run.id });
    await wait([run.id], () => Boolean(engine!.active));
    const final = engine.store.get<Run>("run", run.id);
    const plan = plans.list(r.taskId, actor).find((p) => p.runId === run.id);
    if (
      final.state !== "succeeded" ||
      final.simulated ||
      !plan ||
      final.actualModel !== "gpt-6-luna"
    )
      throw Error("Real plan failed or evidence incomplete");
    if (fileHash(await collect(join(root, "workspaces", run.id))) !== baseline)
      throw Error("Plan modified source");
    print("plan-result", {
      runId: run.id,
      planId: plan.id,
      hash: plan.hash,
      content: plan.content,
      skillVersionIds: r.data.skillVersionIds,
    });
  } else if (action === "prepare-goal") {
    const plan = engine.store.get<PlanVersion>("plan_version", versionId);
    if (plan.taskId !== key || !plan.runId)
      throw Error("Expected the reviewed AI plan from this task");
    const run = engine.store.get<Run>("run", plan.runId);
    if (run.state !== "succeeded" || run.simulated || run.role !== "plan")
      throw Error("Plan evidence incomplete");
    // This action is invoked only after the operator has read the concrete plan.
    plans.approve(plan.id, actor);
    const g = goals.create(key, actor, {
      clientId: id(),
      planVersionId: plan.id,
      skillVersionIds: run.skillVersionIds ?? [],
      developer: {
        connectionId: "agent-connection-qoder-cn",
        model: "qfmodel",
      },
      reviewer: {
        connectionId: "agent-connection-hermes",
        model: "gpt-6-luna",
      },
      maxSteps: 3,
      maxMinutes: 30,
      allowTests: true,
      allowRevision: true,
    });
    print("goal-preview", g);
  } else if (action === "goal" || action === "resume-review") {
    const g = goals.get(key, actor);
    if (
      g.maxSteps !== 3 ||
      g.maxMinutes !== 30 ||
      g.developer.connectionId !== "agent-connection-qoder-cn" ||
      g.developer.model !== "qfmodel" ||
      g.reviewer?.connectionId !== "agent-connection-hermes" ||
      g.reviewer.model !== "gpt-6-luna"
    )
      throw Error("Only the fixed three-step Goal is authorized");
    if (action === "goal" && (g.state !== "draft" || g.runIds.length))
      throw Error("Fresh Goal expected; no implicit retry");
    if (action === "resume-review") {
      const last = engine.store.get<Run>("run", g.runIds.at(-1)!);
      if (
        g.state !== "paused" ||
        g.runIds.length !== 2 ||
        last.role !== "review" ||
        last.state !== "failed" ||
        last.output ||
        !last.error?.includes("尚不能核实共享 GPT 额度；未启动模型")
      )
        throw Error(
          "Only a confirmed unsent quota-preflight failure may use this manual retry",
        );
      // Same explicitly shared GPT account. Query once via the normal cache;
      // do not bypass a stale or exhausted result, reset counts or add a step.
      const quota = await usage.refresh("agent-connection-hermes", actor);
      print("manual-quota-refresh", quota);
      if (quota.stale || quota.status !== "available")
        throw Error("Shared quota not confirmed; no model retry started");
    }
    print("confirmed-goal", {
      goalId: g.id,
      planVersionId: g.planVersionId,
      skills: g.skillVersionIds,
      developer: g.developer,
      reviewer: g.reviewer,
      maxSteps: g.maxSteps,
      maxMinutes: g.maxMinutes,
    });
    goals.authorize(key, actor);
    if (action === "resume-review") goals.retryEndedStep(key, actor);
    else goals.start(key, actor);
    await wait(
      () => goals!.get(key, actor).runIds,
      () =>
        goals!.get(key, actor).state === "running" || Boolean(engine!.active),
    );
    const final = goals.get(key, actor);
    print("goal-result", final);
    if (
      final.state !== "ready" ||
      final.runIds.length > 3 ||
      !final.latestVersionId
    )
      throw Error("Goal awaits further action; no automatic extra steps");
    const version = engine.store.get<CodeVersion>(
      "version",
      final.latestVersionId,
    );
    const contract = await checkTodoContract(root, version);
    print("functional-check", contract);
    if (contract.status !== "passed" || contract.codeHash !== version.hash)
      throw Error("Goal contract not passed");
    const d = engine.detail(final.taskId);
    if (!d.reviews.some((r) => r.versionId === version.id))
      throw Error("Latest version has not been reviewed");
    print("fixed-result", {
      versionId: version.id,
      hash: version.hash,
      test: version.test,
      reviews: d.reviews,
    });
  } else if (action === "delivery") {
    const g = goals.get(key, actor);
    if (g.state !== "ready" || g.latestVersionId !== versionId)
      throw Error("Explicit current Goal version required");
    const v = engine.store.get<CodeVersion>("version", versionId);
    if (!engine.detail(g.taskId).reviews.some((r) => r.versionId === v.id))
      throw Error("Current review missing");
    const task = collab.task(g.taskId, actor);
    engine.adopt(task.id, v.id, actor, task.adoptedVersionId ?? null);
    const exported = await engine.export(task.id);
    const files = await collect(exported.path, true);
    if (fileHash(files) !== v.hash) throw Error("Export mismatch");
    const target = await mkdtemp(join(root, "tmp", "continuous-export-check-"));
    await materialize(target, files);
    const test = await runTests(target);
    print("delivery", { export: exported, test, independentDirectory: target });
    if (
      test.status !== "passed" ||
      test.codeHash !== v.hash ||
      test.afterCodeHash !== v.hash
    )
      throw Error("Independent export verification failed");
  }
  if (fileHash(example) !== baseline) throw Error("Original sample changed");

  async function wait(ids: string[] | (() => string[]), active: () => boolean) {
    const deadline = Date.now() + 31 * 60000,
      cursors = new Map<string, number>();
    while (active()) {
      for (const runId of typeof ids === "function" ? ids() : ids) {
        for (const e of engine!.store
          .eventsForRuns([runId])
          .filter((e) => e.seq > (cursors.get(runId) ?? 0))) {
          cursors.set(runId, e.seq);
          print("event", { runId, kind: e.kind, text: e.text });
        }
        const questions = engine!.store
          .all<any>("pending_question")
          .filter((q) => q.runId === runId && q.state === "pending");
        if (questions.length) {
          print(
            "needs-answer",
            questions.map((q) => ({ id: q.id, questions: q.questions })),
          );
          await engine!.stop(runId);
          throw Error(
            "Unexpected clarification; no empty answer and no expanded authority",
          );
        }
        const approvals = engine!.store
          .all<any>("approval")
          .filter((a) => a.runId === runId && a.state === "pending");
        for (const a of approvals) {
          engine!.decide(a.id, false);
          print("unexpected-approval-denied", { id: a.id, action: a.action });
        }
      }
      if (Date.now() > deadline) {
        if (engine!.active) await engine!.stop(engine!.active.runId);
        throw Error("Batch deadline; no retry");
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
} finally {
  goals?.close();
  usage?.close();
  await engine?.shutdown();
  await unlink(lockPath);
}
