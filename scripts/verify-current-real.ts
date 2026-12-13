// Manual, opt-in real acceptance. Uses normal business authorization and tools.
// No inferred approval, retries, model substitutions or arbitrary tool approval.
import { open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { QoderAcceptance } from "../apps/server/src/qoder-acceptance.js";
import { Usage } from "../apps/server/src/usage.js";
import { readQoderProof } from "../apps/worker/src/qoder-proof.js";
import { qoderBinaryHash } from "../apps/worker/src/qoder-process.js";
import { collect, example, fileHash } from "../apps/server/src/files.js";
import type {
  Approval,
  Run,
  ExecutionRequest,
} from "../packages/contracts/src/index.js";

const root = resolve(".local"),
  actor = "local-owner";
const [action, step, requestId] = process.argv.slice(2);
if (!["status", "preview", "run", "delivery"].includes(action ?? ""))
  throw Error(
    "Use status, preview <step>, run <step> <requestId>, or delivery",
  );
if (
  ["run", "delivery"].includes(action) &&
  process.env.RELAY_REAL_ACCEPTANCE !== "CURRENT_BATCH_APPROVED"
)
  throw Error("Requires explicit approval of this real acceptance batch");
const lockPath = join(root, "server.lock");
const lock = await open(lockPath, "wx", 0o600);
await lock.writeFile(JSON.stringify({ pid: process.pid }));
await lock.close();
let engine: Engine | undefined, usage: Usage | undefined;
const print = (event: string, data: unknown) =>
  console.log(JSON.stringify({ event, data }));
try {
  if (!(await readQoderProof(root, qoderBinaryHash)))
    throw Error("Qoder current-source protection evidence missing");
  engine = new Engine(root);
  const collab = new Collab(engine, new Auth(engine.store));
  const connections = new Connections(engine, collab),
    acceptance = new QoderAcceptance(connections);
  usage = new Usage(collab);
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
    throw Error("In-flight or unknown execution must be resolved first");
  if (action === "status") {
    const status = acceptance.status(actor);
    print("status", {
      safetyReady: status.safetyReady,
      suiteId: status.suiteId,
      releaseState: status.releaseState,
      steps: status.steps.map((s) => ({
        step: s.step,
        passed: s.passed,
        state: s.state,
        runId: s.runId,
      })),
      canRelease: status.canRelease,
    });
  } else if (action === "preview") {
    const r = acceptance.prepare(actor, { step });
    print("preview", {
      id: r.id,
      step,
      agent: r.agent,
      model: r.modelAtRequest,
      input: r.input,
      role: r.role,
      inputHash: r.inputHash,
      connectionId: r.connectionId,
    });
  } else if (action === "run") {
    const suite = acceptance.current();
    if (
      !suite ||
      !["answer", "document", "code", "review"].includes(step) ||
      suite.steps[step as keyof typeof suite.steps]?.requestId !== requestId
    )
      throw Error("Preview reference does not match current acceptance step");
    const request = engine.store.get<ExecutionRequest>(
      "execution_request",
      requestId,
    );
    if (request.state !== "pending" || request.runId)
      throw Error("Only a fresh pending preview may start");
    const baseline = fileHash(example);
    print("confirmed-preview", {
      id: request.id,
      input: request.input,
      model: request.modelAtRequest,
    });
    const run = collab.confirmRequest(request.id, actor);
    print("started", {
      runId: run.id,
      agent: run.agent,
      model: run.requestedModel,
    });
    const deadline = Date.now() + 660000;
    let cursor = 0;
    while (engine.active?.runId === run.id) {
      for (const a of engine.store
        .all<Approval>("approval")
        .filter((a) => a.runId === run.id && a.state === "pending")) {
        // This user approved the fixed sample tests, not arbitrary commands/permissions.
        const allowed =
          a.action === "运行测试" &&
          a.detail.includes("macOS 受限子进程") &&
          a.detail.includes(join(root, "tmp", "review-test-"));
        print("test-approval", { id: a.id, action: a.action, allow: allowed });
        engine.decide(a.id, allowed);
      }
      const pending = engine.store
        .all<any>("pending_question")
        .filter((q) => q.runId === run.id && q.state === "pending");
      if (pending.length) {
        print(
          "needs-answer",
          pending.map((q) => ({ id: q.id, questions: q.questions })),
        );
        await engine.stop(run.id);
        throw Error(
          "Unexpected question requires bounded sample decision; no empty answer submitted",
        );
      }
      const events = engine.store
        .eventsForRuns([run.id])
        .filter((e) => e.seq > cursor);
      for (const e of events) {
        cursor = e.seq;
        print("event", { kind: e.kind, text: e.text });
      }
      if (Date.now() > deadline) {
        await engine.stop(run.id);
        throw Error("Acceptance deadline reached; no retry");
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    const final = engine.store.get<Run>("run", run.id);
    print("finished", {
      runId: final.id,
      state: final.state,
      simulated: final.simulated,
      requestedModel: final.requestedModel,
      effectiveModel: final.effectiveModel,
      actualModel: final.actualModel,
      effectiveEffort: final.effectiveEffort,
      output: final.output,
      error: final.error,
      versionId: final.outputVersionId,
    });
    if (final.state !== "succeeded" || final.simulated)
      throw Error("Real step did not succeed; not retrying");
    if (step === "code")
      print("functional-check", await acceptance.verifyCode(actor));
    const evidence = acceptance.evidence(
      acceptance.current()!,
      step as "answer" | "document" | "code" | "review",
    );
    print("evidence", {
      passed: evidence.passed,
      state: evidence.state,
      versionId: evidence.version?.id,
      hash: evidence.version?.hash,
      test: evidence.version?.test,
    });
    if (!evidence.passed || fileHash(example) !== baseline)
      throw Error("Acceptance evidence or unchanged baseline failed");
  } else if (action === "delivery") {
    const suite = acceptance.current();
    if (
      !suite ||
      !["answer", "document", "code", "review"].every(
        (s) =>
          acceptance.evidence(
            suite,
            s as "answer" | "document" | "code" | "review",
          ).passed,
      )
    )
      throw Error("Four real steps must pass before delivery");
    const version = acceptance.evidence(suite, "code").version!;
    // Caller must first read actual source, review and test evidence before this operation.
    if (step !== version.id)
      throw Error("Explicit reviewed version ID required for adoption");
    const task = collab.task(version.taskId, actor);
    engine.adopt(task.id, version.id, actor, task.adoptedVersionId ?? null);
    const exported = await engine.export(task.id);
    if (fileHash(await collect(exported.path, true)) !== version.hash)
      throw Error("Export hash mismatch");
    print("export", exported);
    print("export-check", await acceptance.verifyExport(actor));
    print("release", acceptance.release(actor));
  }
} finally {
  usage?.close();
  await engine?.shutdown();
  await unlink(lockPath);
}
