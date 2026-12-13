import { browserAction } from "./browser-session.js";
import type { z } from "zod";
/** Explicit UI/authorization fixture. Never used by a real engine. No Chromium or model. */
export class SimulatedBrowserSession {
  private closed = false;
  private count = 0;
  constructor(
    private check: () => void,
    private record: (
      action: string,
      result: string,
      passed?: boolean,
      input?: z.infer<typeof browserAction>,
    ) => void,
    private max = 60,
  ) {}
  async open(_entry: string) {
    this.check();
  }
  async action(raw: unknown) {
    this.check();
    if (this.closed) throw Error("模拟浏览器已停止");
    if (++this.count > this.max) throw Error("已达到浏览器动作上限");
    const d = browserAction.parse(raw);
    this.record(
      d.action,
      "【模拟浏览器】只验证平台流程，不代表实际网页行为",
      undefined,
      d,
    );
    if (d.action === "screenshot")
      return {
        image: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/O9sAAAAASUVORK5CYII=",
          "base64",
        ),
      };
    return {
      simulated: true,
      text: "模拟网页，不作真实断言",
      elements: [{ ref: "e1-0", tag: "button", name: "模拟按钮" }],
    };
  }
  async close() {
    this.closed = true;
  }
}
