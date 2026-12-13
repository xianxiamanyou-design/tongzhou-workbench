import { expect, it } from "vitest";
import { BrowserEvidenceBuffer } from "../apps/worker/src/browser-evidence.js";
it("preserves asynchronous events occurring between command responses exactly once", () => {
  const buffer = new BrowserEvidenceBuffer();
  buffer.add({ type: "action", action: "click", result: "done" });
  expect(buffer.drain()).toHaveLength(1);
  buffer.add({
    type: "blocked",
    result: "download cancelled after click response",
  });
  buffer.add({ type: "action", action: "snapshot", result: "fresh" });
  expect(buffer.drain().map((e) => e.type)).toEqual(["blocked", "action"]);
  expect(buffer.drain()).toEqual([]);
});
it("bounds queued evidence and reports loss rather than silently claiming completeness", () => {
  const buffer = new BrowserEvidenceBuffer();
  for (let i = 0; i < 1000; i++)
    buffer.add({ type: "error", result: "console noise" });
  const events = buffer.drain();
  expect(events).toHaveLength(100);
  expect(events.at(-1)?.result).toContain("901 条未保留");
  expect(buffer.drain()).toHaveLength(0);
});
