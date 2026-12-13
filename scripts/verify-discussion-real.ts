// Manual, quota-consuming acceptance check. Run only with explicit opt-in.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { Engineering } from "../apps/server/src/engineering.js";
import { Discussion } from "../apps/server/src/discussion.js";
import { id } from "../apps/server/src/store.js";
import type { Run } from "../packages/contracts/src/index.js";

if (process.env.RELAY_REAL_DISCUSSION !== "TWO_CALLS_MAX")
  throw Error(
    "此脚本最多产生两次真实订阅调用；请先明确设置 RELAY_REAL_DISCUSSION=TWO_CALLS_MAX",
  );
const model = process.env.RELAY_REAL_DISCUSSION_MODEL;
if (!model) throw Error("请明确指定 RELAY_REAL_DISCUSSION_MODEL，不自动选择或切换模型");
const selectedAgent = process.env.RELAY_REAL_DISCUSSION_AGENT;
if (!selectedAgent || !["codex", "hermes", "both"].includes(selectedAgent))
  throw Error("请明确指定 RELAY_REAL_DISCUSSION_AGENT=codex、hermes 或 both");
const agents: ("codex" | "hermes")[] =
  selectedAgent === "both" ? ["codex", "hermes"] : [selectedAgent as "codex" | "hermes"];

const root = await mkdtemp(join(tmpdir(), "relay-real-discussion-"));
const engine = new Engine(root);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(
    auth.prepareBootstrap()!,
    "临时验收账号",
    "temporary-only-password",
  );
  const collab = new Collab(engine, auth);
  const connections = new Connections(engine, collab);
  const engineering = new Engineering(engine, collab);
  const discussion = new Discussion(engine, collab, connections, engineering);
  const project = collab.createProject(owner.user.id, {
    name: "独立真实问答验收",
  });
  const targets = [];
  for (const agent of agents) {
    const connectionId = `agent-connection-${agent}`;
    const checked = await connections.check(connectionId, owner.user.id);
    if (!checked.models?.some((item) => item.id === model))
      throw Error(`${agent} 未提供预期的 ${model}；未发送任务正文`);
    await connections.update(connectionId, owner.user.id, {
      projectIds: [...(checked.projectIds ?? []), project.id],
    });
    targets.push({ connectionId, model });
  }
  const input = {
    clientId: id(),
    question: "请用一句中文说明：普通聊天是否会自动调用 AI？",
    targets,
  };
  const preview = discussion.preview(project.id, owner.user.id, input);
  console.log(
    JSON.stringify(
      {
        root,
        input: preview.input,
        targets: preview.targets.map(({ name, model }) => ({ name, model })),
      },
      null,
      2,
    ),
  );
  const question = discussion.create(project.id, owner.user.id, input);
  for (const request of question.requests) {
    const run = collab.confirmRequest(request.id, owner.user.id);
    const deadline = Date.now() + 180_000;
    let state: Run;
    do {
      await pause(250);
      state = engine.store.get<Run>("run", run.id);
    } while (
      ["queued", "running", "waiting_approval", "stopping"].includes(
        state.state,
      ) &&
      Date.now() < deadline
    );
    const answers = engine.store
      .all<any>("discussion_answer")
      .filter((answer) => answer.runId === run.id);
    const toolEvents = engine.store
      .eventsForRuns([run.id])
      .filter(
        (event: any) => event.kind === "tool" || event.kind === "approval",
      );
    console.log(
      JSON.stringify(
        {
          agent: request.agent,
          state: state.state,
          simulated: state.simulated,
          requestedModel: state.requestedModel,
          actualModel: state.actualModel,
          answers: answers.map((answer) => ({
            id: answer.id,
            text: answer.text,
          })),
          toolEventCount: toolEvents.length,
          error: state.error ?? null,
        },
        null,
        2,
      ),
    );
    if (
      state.state !== "succeeded" ||
      state.simulated ||
      state.requestedModel !== model ||
      state.actualModel !== model ||
      answers.length !== 1 ||
      answers[0].actualModel !== model ||
      toolEvents.length
    )
      throw Error(
        `${request.agent} 真实问答验收未通过；不会自动重试或继续下一次调用`,
      );
  }
} finally {
  await engine.shutdown();
}
