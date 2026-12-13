import type { Runtime, RuntimeContext } from "./connectors.js";
// Test-only adapter. Never counted as a real Agent connection.
export class MockRuntime implements Runtime {
  stopped = false;
  async start(ctx: RuntimeContext) {
    await ctx.session("SIMULATED-" + Date.now(), undefined, ctx.model);
    ctx.event("activity", "模拟连接器：仅验证应用流程");
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (this.stopped) return { output: "模拟停止", stopped: true };
    if (ctx.browserTool) {
      await ctx.browserTool({action:"snapshot"});
      await ctx.browserTool({action:"screenshot"});
      const output="【模拟浏览器验收】图片传输和记录流程已走通；未操作真实网页，不代表交互或视觉检查通过。";
      ctx.event("text",output);return {output,stopped:this.stopped};
    }
    if (ctx.role === "plan") {
      await ctx.tool({action:"list"});
      const output = "【模拟计划】\n目标：按任务要求完善工程。\n步骤：阅读选定文件，修改，验证，审阅。\n影响文件：本次授权文件。\n验证：平台测试与人工检查。\n风险：不修改原工程，不增加权限。";
      ctx.event("text", output);
      return {output, stopped:false};
    }
    if (ctx.taskKind === "discussion") {
      const output = "【模拟回答】已收到本次明确选定的问题与资料；本回答只验证协作流程，没有调用真实模型。";
      ctx.event("text", output);
      return { output, stopped: false };
    }
    if (ctx.role === "review") {
      const output =
        "【模拟审阅】已收到指定代码版本、差异和测试证据。请检查筛选参数非法值的行为；本报告仅用于流程测试。" +
        (ctx.input.includes("GOAL_REVIEW") ? '\nGOAL_REVIEW:{"needsRevision":false,"issues":[]}' : "");
      ctx.event("text", output);
      return { output, stopped: false };
    }
    if (ctx.taskKind === "document") {
      await ctx.tool({ action: "write", path: "document.md", content: "# 协作文稿\n\n这是模拟生成的文稿，仅用于流程测试。\n" });
      const output = "【模拟文稿】已保存 document.md；本次未调用真实模型。";
      ctx.event("text", output);
      return { output, stopped: this.stopped };
    }
    const result = await ctx.tool({ action: "read", path: "src/todo.mjs" });
    const code = result.content.replace(
      "export function listTodos(todos) { return [...todos]; }",
      'export function listTodos(todos, status = "all") {\n  if (!["all", "completed", "pending"].includes(status)) throw new Error("Invalid status");\n  return todos.filter(todo => status === "all" || todo.completed === (status === "completed"));\n}',
    );
    await ctx.tool({ action: "write", path: "src/todo.mjs", content: code });
    const tests = await ctx.tool({
      action: "read",
      path: "tests/todo.test.mjs",
    });
    if (!tests.content.includes("filter status"))
      await ctx.tool({
        action: "write",
        path: "tests/todo.test.mjs",
        content:
          tests.content +
          '\ntest("filter status", () => {\n  const todos = completeTodo(addTodo(addTodo([], "One"), "Two"), 1);\n  assert.equal(listTodos(todos, "completed").length, 1);\n  assert.equal(listTodos(todos, "pending").length, 1);\n  assert.equal(listTodos(todos).length, 2);\n  assert.throws(() => listTodos(todos, "invalid"));\n});\n',
      });
    await ctx.tool({
      action: "write",
      path: "README.md",
      content:
        "# Todo 示例\n\nNode.js 22。运行 `npm test`。\n\n`listTodos(todos, status)` 支持 `all`、`completed`、`pending`。\n\n此版本由模拟连接器产生，仅用于应用流程测试。\n",
    });
    await ctx.tool({ action: "test" });
    const output =
      "【模拟开发】已增加状态筛选、测试和说明。测试结果由平台另行记录；本次未调用真实模型。";
    ctx.event("text", output);
    return { output, stopped: this.stopped };
  }
  async cancel() {
    this.stopped = true;
  }
  close() {}
}
