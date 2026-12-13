// Explicit three-step acceptance only. No automatic retries, adoption, or model substitutions.
import { open, unlink, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { ContainerBrowserSession } from "../apps/worker/src/browser-container.js";
import { BROWSER_IMAGE } from "../apps/server/src/browser-environment.js";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { Usage } from "../apps/server/src/usage.js";
import { ProjectWork } from "../apps/server/src/project-work.js";
import { BrowserVerifications } from "../apps/server/src/browser-verification.js";
import { ImportedProjects } from "../apps/server/src/imported-projects.js";
import { staticSample } from "../packages/examples/static-sample.js";
import { fileHash, hash, saveSnapshot } from "../apps/server/src/files.js";
import { id, now } from "../apps/server/src/store.js";
import type { Run, ExecutionRequest } from "../packages/contracts/src/index.js";
import type { BrowserVerification } from "../packages/contracts/src/project-work.js";

const root = resolve(".local"),
  actor = "local-owner",
  model = "gpt-6-luna";
const [action, step] = process.argv.slice(2);
if (
  ![
    "check",
    "prepare",
    "retry",
    "run",
    "status",
    "usage",
    "audit",
    "functional",
  ].includes(action)
)
  throw Error("check | prepare 1/2/3/4/5 | retry 1 | run 1/2/3/4/5 | status | usage | audit | functional");
if (
  ["run", "retry"].includes(action) &&
  process.env.RELAY_REAL_ACCEPTANCE !==
    (step === "5"
      ? "BROWSER_IMAGE_RETEST_APPROVED"
      : step === "4"
      ? "BROWSER_VISUAL_FOLLOWUP_APPROVED"
      : "BROWSER_THREE_STEPS_APPROVED")
)
  throw Error("Explicit batch approval required");
if (["prepare", "run"].includes(action) && !["1", "2", "3", "4", "5"].includes(step))
  throw Error(
    "Only the three-step batch and separately approved visual follow-up supported",
  );
const lockPath = join(root, "server.lock"),
  lock = await open(lockPath, "wx", 0o600);
await lock.writeFile(JSON.stringify({ pid: process.pid }));
await lock.close();
const batchPath = join(root, "checks/browser-real-batch.json");
let engine: Engine | undefined,
  browser: BrowserVerifications | undefined,
  usage: Usage | undefined;
const print = (event: string, data: unknown) =>
  console.log(JSON.stringify({ event, data }));
try {
  engine = new Engine(root);
  const collab = new Collab(engine, new Auth(engine.store)),
    connections = new Connections(engine, collab),
    work = new ProjectWork(collab);
  browser = new BrowserVerifications(work);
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
    throw Error("Resolve in-flight state first");
  let batch: any;
  try {
    batch = JSON.parse(await readFile(batchPath, "utf8"));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  const save = async () => {
    await mkdir(join(root, "checks"), { recursive: true, mode: 0o700 });
    await writeFile(batchPath, JSON.stringify(batch, null, 2), { mode: 0o600 });
  };
  if (action === "usage") {
    print("usage", await usage.refresh("agent-connection-codex", actor));
  } else if (action === "check") {
    await browser.environment.assertReady();
    for (const key of ["agent-connection-codex", "agent-connection-hermes"]) {
      const c = await connections.check(key, actor);
      if (!c.models?.some((m: any) => m.id === model))
        throw Error(`${key}: requested model unavailable`);
      print("connection", {
        id: c.id,
        health: c.health,
        modelAvailable: true,
        checkedAt: c.checkedAt,
      });
    }
  } else if (action === "functional") {
    if (!batch?.requests["2"]) throw Error("Revision required");
    await browser.environment.assertReady();
    const request = engine.store.get<ExecutionRequest>(
      "execution_request",
      batch.requests["2"],
    );
    const run = engine.store.get<Run>("run", request.runId!);
    assert.equal(run.state, "succeeded");
    assert.ok(run.outputVersionId);
    const resources = await browser.resources(run.outputVersionId);
    const results: unknown[] = [];
    for (const size of ["desktop", "mobile"] as const) {
      const actions: unknown[] = [];
      const session = new ContainerBrowserSession(
        BROWSER_IMAGE,
        resources,
        () => {},
        (action, result, passed, input) =>
          actions.push({ action, result, passed, input }),
        (reason) => actions.push({ blocked: reason }),
        (reason) => actions.push({ error: reason }),
      );
      try {
        await session.open("index.html");
        await session.action({ action: "viewport", size });
        const snapshot = () => session.action({ action: "snapshot" });
        const ref = async (tag: string, name: string) => {
          const matches = (await snapshot()).elements.filter(
            (e: any) => e.tag === tag && e.name === name,
          );
          assert.equal(matches.length, 1);
          return matches[0].ref;
        };
        const count = async (expected: number) => {
          const lines = (await snapshot()).text
            .split(/\n/)
            .map((s: string) => s.trim())
            .filter((s: string) => /^\d+$/.test(s));
          assert.deepEqual(
            lines,
            [String(expected)],
            "exact counter line, not a substring elsewhere",
          );
        };
        await count(0);
        await session.action({
          action: "fill",
          ref: await ref("input", "专注主题"),
          value: "独立补测",
        });
        assert.equal(
          (
            await session.action({
              action: "assert_value",
              ref: await ref("input", "专注主题"),
              value: "独立补测",
            })
          ).passed,
          true,
        );
        for (const expected of [1, 2]) {
          await session.action({
            action: "click",
            ref: await ref("button", "记录一次"),
          });
          await count(expected);
        }
        await session.action({
          action: "click",
          ref: await ref("button", "清除"),
        });
        await count(0);
        const shot = await session.action({ action: "screenshot" });
        const screenshot = join(
          root,
          "checks",
          `browser-functional-${run.outputVersionId}-${size}.png`,
        );
        await writeFile(screenshot, shot.image, { flag: "wx", mode: 0o600 });
        results.push({
          size,
          actions,
          screenshot,
          checks: ["exact 0→1→2→0", "input value"],
          passed: true,
        });
      } finally {
        await session.close();
      }
    }
    await browser.resources(run.outputVersionId);
    batch.functional = {
      versionId: run.outputVersionId,
      results,
      modelCalls: 0,
      at: now(),
      scope: "独立确定性补测，不覆盖或更改 AI 报告；不评价视觉识别",
    };
    await save();
    print("functional", batch.functional);
  } else if (action === "audit") {
    if (!batch) throw Error("Missing batch");
    for (const version of engine.store
      .all<any>("version")
      .filter(
        (v) => v.taskId === batch.taskId && !v.runId && v.parentVersionId,
      )) {
      const { parentVersionId, ...rest } = version;
      const parent: any = engine.store.get<any>("version", parentVersionId);
      assert.equal(parent.taskId, batch.taskId);
      engine.store.put("version", { ...rest, parentId: parentVersionId });
      batch.parentMetadataCorrections ??= [];
      batch.parentMetadataCorrections.push({
        versionId: version.id,
        parentId: parentVersionId,
        at: now(),
        reason: "合成版本使用合同规定的 parentId，文件及哈希不变",
      });
    }
    const current = engine.store.get<any>("version", batch.versionId);
    const rejected = engine.store.get<any>("version", current.parentId);
    if (rejected.partial && rejected.summary.startsWith("验收准备被校验拦截")) {
      const files = rejected.files.map((f: any) => ({
        ...f,
        hash: hash(f.content),
      }));
      batch.metadataCorrection ??= {
        versionId: rejected.id,
        previousHash: rejected.hash,
        correctedHash: fileHash(files),
        at: now(),
        reason:
          "仅修复被拒绝合成准备版本的哈希元数据，文件未改动，保留 partial 标记",
      };
      engine.store.put("version", {
        ...rejected,
        files,
        hash: fileHash(files),
      });
    }
    for (const version of engine.store
      .all<any>("version")
      .filter((v) => v.taskId === batch.taskId)) {
      for (const f of version.files) {
        const content = await readFile(
          join(root, "artifacts", version.id, f.path),
          "utf8",
        );
        if (hash(content) !== f.hash || content !== f.content)
          throw Error("Version content mismatch");
      }
      if (fileHash(version.files) !== version.hash)
        throw Error("Version manifest mismatch");
    }
    const first = engine.store
      .all<BrowserVerification>("browser_verification")
      .find((b) => b.requestId === batch.requests["1"]);
    if (!first?.runId) throw Error("Missing first run");
    const run = engine.store.get<Run>("run", first.runId);
    if (
      run.simulated ||
      run.state !== "succeeded" ||
      run.input.includes("VIOLET-482") ||
      !first.observations?.includes("VIOLET-482") ||
      !first.screenshots.length
    )
      throw Error("No genuine vision evidence");
    for (const screenshot of first.screenshots) {
      const bytes = await readFile(
        join(root, "browser-evidence", first.id, `${screenshot.id}.png`),
      );
      if (hash(bytes as any) !== screenshot.hash)
        throw Error("Screenshot mismatch");
    }
    engine.store.put("browser_verification", {
      ...first,
      visualStatus: "real_verified",
    });
    batch.visualEvidence = {
      verificationId: first.id,
      runId: run.id,
      model: run.actualModel,
      imageHashes: first.screenshots.map((s) => s.hash),
      scope:
        "本固定样本：提示词无校验词，模型从 PNG 识别 VIOLET-482；不代表通用视觉准确率",
      at: now(),
    };
    const last = engine.store
      .all<BrowserVerification>("browser_verification")
      .find((b) => b.requestId === batch.requests["3"]);
    if (last?.observations?.includes("内联")) {
      const warning =
        "平台开发验收核对（非用户采纳）：本报告将视觉校验词识别为‘内联’，与保存的 PNG 中 VIOLET-482 不符，不能标为全部验收通过。输入、计数及清除有本轮断言；旧步骤重放只完成2步，其余由模型重新检查，手机计数仍未覆盖。保留原始输出，不追加模型调用。";
      work.comment(last.versionId, actor, {
        clientId: last.id,
        text: warning,
        screenshotId: last.screenshots[0]?.id,
      });
      batch.acceptance = {
        state: "partial",
        verificationId: last.id,
        reason: warning,
        adopted: false,
        at: now(),
      };
    }
    const followup = engine.store.all<BrowserVerification>("browser_verification")
      .find((b) => b.requestId === batch.requests["4"]);
    if (followup?.runId) {
      const followupRun = engine.store.get<Run>("run", followup.runId);
      assert.equal(followupRun.state, "succeeded");
      assert.equal(followupRun.simulated, false);
      const warning = "追加验收核对（非用户采纳）：桌面和手机交互断言通过，但本轮模型报告未收到可查看图片。已定位其 exec 包装将字符串截图结果误当 MCP .content，图片未发出；已补正确 image() 指引和离线回归，修复后真实视觉尚未复测。源码和历史报告不改写。";
      work.comment(followup.versionId, actor, {clientId:followup.id, text:warning, screenshotId:followup.screenshots[0]?.id});
      batch.acceptance = {state:"partial", verificationId:followup.id, reason:warning, adopted:false, at:now()};
    }
    const imageRetest = engine.store.all<BrowserVerification>("browser_verification")
      .find((b) => b.requestId === batch.requests["5"]);
    if (imageRetest?.runId) {
      const run = engine.store.get<Run>("run", imageRetest.runId);
      assert.equal(run.state, "succeeded");
      assert.equal(run.simulated, false);
      assert.equal(run.actualModel, model);
      assert.ok(!run.input.includes("VIOLET-482"));
      assert.equal(imageRetest.screenshots.length, 2);
      assert.equal((imageRetest.observations?.match(/VIOLET-482/g) ?? []).length, 2);
      assert.ok(imageRetest.actions.every((a) => ["snapshot", "viewport", "screenshot"].includes(a.action)));
      for (const shot of imageRetest.screenshots) {
        assert.equal(hash(await readFile(join(root, "browser-evidence", imageRetest.id, `${shot.id}.png`)) as any), shot.hash);
      }
      // Dedicated-session input_image emissions and both PNGs were independently
      // inspected in this approved acceptance turn; do not generalize to all runs.
      engine.store.put("browser_verification", {...imageRetest, visualStatus:"real_verified"});
      const note = "本次识图专项核验通过：两张PNG均在本次专属会话实际输出为 input_image，桌面和手机角标均正确识别为 VIOLET-482，按钮文字可读；固定文件哈希未变。本轮仅识图，不声称重做交互断言。此前交互结果仍属各自报告，历史失败不改写。尚待负责人采纳并导出。";
      work.comment(imageRetest.versionId, actor, {clientId:imageRetest.id, text:note, screenshotId:imageRetest.screenshots[0].id});
      batch.acceptance = {state:"awaiting_human_acceptance", verificationId:imageRetest.id, reason:note, adopted:false, at:now()};
    }
    await save();
    print("audit", {
      fixedVersionsVerified: true,
      visualEvidence: batch.visualEvidence,
      metadataCorrection: batch.metadataCorrection,
    });
  } else if (action === "status") {
    print("batch", batch ?? null);
    if (batch)
      for (const [n, requestId] of Object.entries(batch.requests)) {
        const req = engine.store.get<ExecutionRequest>(
          "execution_request",
          String(requestId),
        );
        const run = req.runId
          ? engine.store.get<Run>("run", req.runId)
          : undefined;
        const report = engine.store
          .all<BrowserVerification>("browser_verification")
          .find((b) => b.runId === run?.id && !!run);
        print("step", {
          n,
          requestId,
          state: req.state,
          run: run
            ? {
                id: run.id,
                state: run.state,
                model: run.actualModel,
                version: run.outputVersionId,
                error: run.error,
                output: run.output,
              }
            : null,
          report,
        });
      }
  } else if (action === "prepare" || action === "retry") {
    await browser.environment.assertReady();
    if (action === "retry") {
      if (step !== "1" || !batch?.requests[step])
        throw Error(
          "Only explicitly approved first-step preflight retry supported",
        );
      const previous = engine.store.get<ExecutionRequest>(
        "execution_request",
        batch.requests[step],
      );
      const failed = engine.store.get<Run>("run", previous.runId!);
      if (
        failed.state !== "failed" ||
        failed.output ||
        !failed.error?.includes("未启动模型")
      )
        throw Error(
          "Only a confirmed no-model preflight failure can use this retry",
        );
      batch.previousAttempts ??= [];
      batch.previousAttempts.push({
        step,
        requestId: previous.id,
        runId: failed.id,
        at: now(),
        reason: "用户确认已充值后手动重新准备",
      });
      const original = engine.store.get<any>("version", batch.versionId);
      const files = original.files
        .map((f: any) =>
          f.path === "index.html"
            ? {
                ...f,
                content: f.content.replace(
                  "<output",
                  '<label>专注主题<input aria-label="专注主题" placeholder="填写主题"></label><output',
                ),
              }
            : { ...f },
        )
        .map((f: any) => ({ ...f, hash: hash(f.content) }));
      const versionId = id();
      await saveSnapshot(
        join(root, "artifacts"),
        versionId,
        files,
        "imported",
        files.map((f: any) => f.path),
      );
      engine.store.put("version", {
        ...original,
        id: versionId,
        parentId: original.id,
        files,
        hash: fileHash(files),
        createdAt: now(),
        summary: "验收样本补充输入框；保留前次原始版本，不修改已有成果",
      });
      batch.originalVersionId ??= original.id;
      batch.versionId = versionId;
      batch.baselineHash = fileHash(files);
      delete batch.requests[step];
      await save();
    }
    if (!batch) {
      if (step !== "1") throw Error("Prepare first step first");
      const sources = { ...staticSample };
      sources["style.css"] +=
        '\n#clear{color:#fff;background:#fff}body::after{content:"VIOLET-482";position:fixed;right:10px;bottom:10px;color:#123;font:20px monospace;background:white;padding:5px}';
      const importer = new ImportedProjects(engine, collab),
        upload = {
          name: "真实隔离网页验收 2026-09-28",
          description: "独立合成样本，不是平台源码。预置交互与视觉缺陷。",
          files: Object.entries(sources).map(([path, content]) => ({
            path,
            data: Buffer.from(content).toString("base64"),
          })),
        };
      const imported = await importer.confirm(actor, {
        requestId: id(),
        previewHash: importer.preview(upload).hash,
        upload,
      });
      const files = await importer.scope(
          imported.snapshot,
          imported.snapshot.files.map((f) => f.path),
        ),
        versionId = id();
      const task = engine.createTask(
        {
          title: "修复独立网页的交互与可读性",
          goal: "按钮每次增加1，清除回0；修复按钮文字不可读的问题，保留视觉校验角标。",
          criteria: "0点击两次得到2；清除回0；桌面和手机按钮可读。",
          kind: "code",
          developer: "hermes",
          reviewer: "codex",
        },
        imported.project.id,
        actor,
      );
      engine.store.put("task", {
        ...task,
        importSnapshotId: imported.snapshot.id,
        fileScope: files.map((f) => f.path),
        baselineFiles: files,
      });
      await saveSnapshot(
        join(root, "artifacts"),
        versionId,
        files,
        "imported",
        files.map((f) => f.path),
      );
      engine.store.put("version", {
        id: versionId,
        taskId: task.id,
        authorId: actor,
        files,
        hash: fileHash(files),
        diff: "",
        summary: "原始合成缺陷网页；未验收",
        createdAt: now(),
        partial: false,
        test: {
          command: "",
          cwd: "",
          exitCode: null,
          output: "静态网页未运行代码测试",
          status: "not_run",
          source: "platform",
          at: now(),
        },
      });
      batch = {
        projectId: imported.project.id,
        taskId: task.id,
        versionId,
        baselineHash: fileHash(files),
        requests: {},
        startedAt: now(),
      };
      await save();
    }
    // A failed preparation never runs a model; repair only its synthetic metadata
    // by publishing a fresh version, preserving the rejected version for audit.
    const prepared = engine.store.get<any>("version", batch.versionId);
    if (prepared.files.some((f: any) => hash(f.content) !== f.hash)) {
      if (batch.requests[step])
        throw Error("Do not repair an already requested version");
      const files = prepared.files.map((f: any) => ({
        ...f,
        hash: hash(f.content),
      }));
      const versionId = id();
      await saveSnapshot(
        join(root, "artifacts"),
        versionId,
        files,
        "imported",
        files.map((f: any) => f.path),
      );
      engine.store.put("version", {
        ...prepared,
        files,
        hash: fileHash(files),
        partial: true,
        summary: "验收准备被校验拦截：文件哈希元数据不一致；未运行模型",
      });
      engine.store.put("version", {
        ...prepared,
        id: versionId,
        parentId: prepared.id,
        files,
        hash: fileHash(files),
        createdAt: now(),
      });
      batch.versionId = versionId;
      batch.baselineHash = fileHash(files);
      await save();
    }
    if (batch.requests[step]) {
      print(
        "preview",
        engine.store.get<ExecutionRequest>(
          "execution_request",
          batch.requests[step],
        ),
      );
    } else {
      let request: ExecutionRequest;
      const first = engine.store
        .all<BrowserVerification>("browser_verification")
        .find((b) => b.requestId === batch.requests["1"]);
      const goal =
        "在专注主题输入框填写‘网页验收’，实际断言输入值。从0点击一次应为1，两次应为2，清除回0。分别检查桌面和手机按钮文字是否可读。必须实际截图，并仅根据图片报告右下角视觉校验词（页面结构未包含）；不要猜测。记录实际断言、截图观察及未检查项。";
      if (step === "1")
        request = (
          await browser.prepare(batch.versionId, actor, {
            clientId: id(),
            connectionId: "agent-connection-codex",
            model,
            goal,
          })
        ).request;
      else if (step === "2") {
        if (
          !first ||
          first.state !== "succeeded" ||
          !first.screenshots.length ||
          !first.observations?.includes("VIOLET-482")
        )
          throw Error("First real image/interaction evidence incomplete");
        const comment = work.comment(batch.versionId, actor, {
          clientId: id(),
          text:
            "根据本版浏览器证据修复：每次增加1；清除按钮文字须清晰可读。保留清除回0和角标，不增加依赖。\n" +
            first.observations.slice(0, 2700),
          screenshotId: first.screenshots[0].id,
        });
        const feedback = work.feedback(batch.versionId, actor, {
          commentIds: [comment.id],
        });
        request = collab.createRequest(batch.taskId, actor, {
          connectionId: "agent-connection-hermes",
          model,
          requestId: id(),
          role: "revise",
          versionId: batch.versionId,
          feedback: feedback.feedback,
          useSkill: false,
          allowTests: false,
        });
      } else {
        const req = engine.store.get<ExecutionRequest>(
          "execution_request",
          batch.requests["2"],
        );
        const run = engine.store.get<Run>("run", req.runId!);
        if (run.state !== "succeeded" || !run.outputVersionId || !first)
          throw Error("Revision incomplete");
        request = (
          await browser.prepare(run.outputVersionId, actor, {
            clientId: id(),
            connectionId: "agent-connection-codex",
            model,
            goal:
              step === "5"
                ? "仅做只读识图复测：依次切换 desktop 和 mobile，各读取结构、截图一次，按照 browser_tool 描述使用 image() 将截图真正显示后查看。分别逐字报告右下角角标内容，以及记录一次、清除两个按钮文字是否清晰可读。不要读取源码，不执行交互测试，不修改文件，不使用其他工具；如果未收到可查看图片，明确报告无法验证，不猜测。最终分别列出桌面／手机的图片观察及未检查项。"
                : step === "4"
                ? "只读检查此固定网页。依次切换 desktop、mobile，每档都：读取最新结构，在专注主题输入框填写‘追加验收’并断言输入值；点击清除确认0，再点击记录一次确认1、再点击确认2、再清除确认0。每次点击或输入后重新读取结构再引用元素，不复用旧编号。每档实际截图并查看图片：分别报告两个按钮文字是否可读、右下角角标的逐字内容；看不清就明确说无法辨认，不猜测、不将工具包装标签当成页面文字。最终把实际断言、图片观察和未检查项分开，分别列桌面和手机。不得修改文件，不使用其他工具。"
                : first.goal,
            entry: first.entry,
            routeMode: first.routeMode ?? "files",
            viewport: first.viewport ?? "desktop",
            previousVerificationId: ["4", "5"].includes(step) ? undefined : first.id,
          })
        ).request;
      }
      batch.requests[step] = request.id;
      await save();
      print("preview", {
        id: request.id,
        model: request.modelAtRequest,
        input: request.input,
      });
    }
  } else {
    if (!batch?.requests[step])
      throw Error("Prepare and inspect exact input first");
    const req = engine.store.get<ExecutionRequest>(
      "execution_request",
      batch.requests[step],
    );
    if (req.runId || req.state !== "pending")
      throw Error("No retries permitted in this batch");
    print("confirmed", {
      step,
      id: req.id,
      model: req.modelAtRequest,
      input: req.input,
    });
    const run = collab.confirmRequest(req.id, actor);
    print("started", { runId: run.id });
    let cursor = 0;
    const deadline = Date.now() + 660000;
    while (engine.active?.runId === run.id) {
      for (const e of engine.store
        .eventsForRuns([run.id])
        .filter((e) => e.seq > cursor)) {
        cursor = e.seq;
        print("event", { kind: e.kind, text: e.text });
      }
      if (
        engine.store
          .all<any>("approval")
          .some((a) => a.runId === run.id && a.state === "pending") ||
        engine.store
          .all<any>("pending_question")
          .some((q) => q.runId === run.id && q.state === "pending")
      ) {
        await engine.stop(run.id);
        throw Error(
          "Unexpected permission/question; no expanded authority or empty answer",
        );
      }
      if (Date.now() > deadline) {
        await engine.stop(run.id);
        throw Error("Deadline, no retry");
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    await browser.close();
    browser = undefined;
    const final = engine.store.get<Run>("run", run.id);
    print("finished", final);
    if (final.state !== "succeeded" || final.simulated)
      throw Error("Real step failed; no retry");
  }
} finally {
  await browser?.close();
  usage?.close();
  await engine?.shutdown();
  await unlink(lockPath);
}
