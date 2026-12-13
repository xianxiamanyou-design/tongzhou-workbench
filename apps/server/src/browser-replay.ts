import { browserAction } from "../../worker/src/browser-session.js";
import type { BrowserActionRecord } from "../../../packages/contracts/src/project-work.js";

/** Replays recorded inputs only. A changed/ambiguous element stops replay, never guesses. */
export async function replayBrowserActions(
  actions: BrowserActionRecord[],
  tool: (input: unknown) => Promise<{ text: any }>,
  limit: number,
) {
  const refs = new Map<string, string>();
  let completed = 0;
  for (const old of actions) {
    if (completed >= limit)
      return {
        completed,
        remaining: actions.length - completed,
        reason: "复验动作预算已到，剩余步骤未重放",
      };
    const parsed = browserAction.safeParse(old.input);
    if (!parsed.success)
      return {
        completed,
        remaining: actions.length - completed,
        reason: "历史操作缺少可核验输入，未推测或补造",
      };
    const input = { ...parsed.data };
    if (input.ref) {
      const mapped = refs.get(input.ref);
      if (!mapped)
        return {
          completed,
          remaining: actions.length - completed,
          reason: "元素已变化或不唯一，请由 AI 重新检查；未沿用旧元素编号",
        };
      input.ref = mapped;
    }
    try {
      const current = await tool(input);
      completed++;
      if (input.action === "snapshot") {
        refs.clear();
        const before = JSON.parse(old.result).elements;
        const after = current.text?.elements;
        if (!Array.isArray(before) || !Array.isArray(after))
          throw Error("snapshot unavailable");
        const same = (a: any, b: any) =>
          a.tag === b.tag &&
          a.name === b.name &&
          (a.type ?? null) === (b.type ?? null);
        for (const el of before) {
          const matches = after.filter((candidate: any) => same(el, candidate));
          if (
            typeof el.ref === "string" &&
            before.filter((candidate: any) => same(el, candidate)).length ===
              1 &&
            matches.length === 1 &&
            typeof matches[0].ref === "string"
          )
            refs.set(el.ref, matches[0].ref);
        }
      } else if (["click", "fill", "select", "viewport"].includes(input.action))
        refs.clear();
    } catch {
      return {
        completed,
        remaining: actions.length - completed,
        reason: "重放中断；详见本次操作记录，剩余步骤未检查",
      };
    }
  }
  return {
    completed,
    remaining: 0,
    reason: "已在新环境重做记录的步骤；不代表断言全部通过或覆盖全部功能",
  };
}
