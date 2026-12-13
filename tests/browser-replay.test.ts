import { expect, it, vi } from "vitest";
import { replayBrowserActions } from "../apps/server/src/browser-replay.js";
import type { BrowserActionRecord } from "../packages/contracts/src/project-work.js";
const action = (
  input: BrowserActionRecord["input"],
  result: unknown = {},
): BrowserActionRecord => ({
  number: 1,
  action: input?.action ?? "click",
  input,
  result: JSON.stringify(result),
  at: "fixture",
});
const element = (ref: string, name = "发送") => ({
  ref,
  name,
  tag: "button",
  type: null,
});
it("replays exact assertion inputs and maps only unique elements from fresh snapshots", async () => {
  const tool = vi.fn(async (_input: unknown) => ({
    text: { elements: [element("new-ref")], passed: false },
  }));
  const result = await replayBrowserActions(
    [
      action({ action: "snapshot" }, { elements: [element("old-ref")] }),
      action({ action: "click", ref: "old-ref" }),
      action({ action: "assert_text", text: "已发送", present: true }),
    ],
    tool,
    30,
  );
  expect(tool.mock.calls[1][0]).toEqual({ action: "click", ref: "new-ref" });
  expect(tool.mock.calls[2][0]).toEqual({
    action: "assert_text",
    text: "已发送",
    present: true,
  });
  expect(result.completed).toBe(3);
  expect(result.reason).toContain("不代表断言全部通过");
});
it("does not guess changed, duplicate or unrecorded targets", async () => {
  const tool = vi.fn(async () => ({
    text: { elements: [element("a"), element("b")] },
  }));
  const result = await replayBrowserActions(
    [
      action({ action: "snapshot" }, { elements: [element("old")] }),
      action({ action: "click", ref: "old" }),
    ],
    tool,
    30,
  );
  expect(result.remaining).toBe(1);
  expect(tool).toHaveBeenCalledTimes(1);
  const legacy = await replayBrowserActions([action(undefined)], tool, 30);
  expect(legacy.completed).toBe(0);
  expect(legacy.reason).toContain("缺少");
});
it("limits replay and does not retry failed actions", async () => {
  const tool = vi.fn(async (_input: unknown) => ({ text: {} }));
  const actions = [action({ action: "scroll" }), action({ action: "scroll" })];
  expect((await replayBrowserActions(actions, tool, 1)).remaining).toBe(1);
  tool.mockRejectedValueOnce(Error("revoked"));
  expect((await replayBrowserActions(actions, tool, 30)).remaining).toBe(2);
  expect(tool).toHaveBeenCalledTimes(2);
});
