import { describe, it, expect } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import {
  BrowserFrames,
  BrowserSequence,
  decodeResources,
} from "../apps/worker/src/browser-wire.js";
import { browserContainerArgs } from "../apps/worker/src/browser-container.js";
const file = (path = "index.html", text = "<button>测试</button>") => ({
  path,
  base64: Buffer.from(text).toString("base64"),
  hash: createHash("sha256").update(text).digest("hex"),
});
const input = () => ({
  entry: "index.html",
  resources: [file()],
  maxActions: 60,
  routeMode: "files",
});
describe("isolated browser wire", () => {
  it("pins the image and disallows host/network/privileged launch settings", () => {
    const args = browserContainerArgs(
      `relay-browser-${randomUUID()}`,
      `relay/browser@sha256:${"a".repeat(64)}`,
    );
    expect(args).toContain("none");
    expect(args).toContain("--read-only");
    expect(args).toContain("pwuser");
    expect(args).toContain("ALL");
    for (const flag of [
      "--publish",
      "--volume",
      "--mount",
      "--ssh",
      "--cap-add",
      "--privileged",
    ])
      expect(args).not.toContain(flag);
    expect(() =>
      browserContainerArgs("other-container", "image:latest"),
    ).toThrow();
    expect(() =>
      browserContainerArgs(`relay-browser-${randomUUID()}`, "image:latest"),
    ).toThrow();
  });
  it("handles byte-split UTF-8 and coalesced frames", () => {
    const frames = new BrowserFrames();
    const bytes = Buffer.from(
      JSON.stringify({ text: "中文" }) + '\n{"done":true}\n',
    );
    const output: unknown[] = [];
    for (const b of bytes) output.push(...frames.push(Buffer.from([b])));
    expect(output).toEqual([{ text: "中文" }, { done: true }]);
    frames.end();
  });
  it("rejects oversized, malformed and truncated messages", () => {
    expect(() => new BrowserFrames(4).push(Buffer.from("12345"))).toThrow();
    expect(() => new BrowserFrames().push(Buffer.from("x\n"))).toThrow();
    const frames = new BrowserFrames();
    frames.push(Buffer.from("{"));
    expect(() => frames.end()).toThrow("Truncated");
    expect(() => new BrowserFrames().push(Buffer.from([0xff, 10]))).toThrow();
  });
  it("rejects replay, reordering, unknown fields and foreign runs", () => {
    const state = new BrowserSequence(),
      runId = randomUUID();
    const message = {
      protocol: 1,
      runId,
      sequence: 1,
      method: "open",
      payload: input(),
    };
    state.accept(message);
    expect(() => state.accept(message)).toThrow();
    expect(() => state.accept({ ...message, sequence: 3 })).toThrow();
    expect(() =>
      state.accept({ ...message, sequence: 2, runId: randomUUID() }),
    ).toThrow();
    expect(() =>
      state.accept({ ...message, sequence: 2, command: "sh" }),
    ).toThrow();
    expect(
      state.accept({ ...message, sequence: 2, method: "close" }).sequence,
    ).toBe(2);
  });
  it("checks manifest hashes, base64, duplicates and entry", () => {
    expect(decodeResources(input()).resources[0].bytes.toString()).toContain(
      "测试",
    );
    expect(() =>
      decodeResources({
        ...input(),
        resources: [{ ...file(), hash: "0".repeat(64) }],
      }),
    ).toThrow();
    expect(() =>
      decodeResources({ ...input(), resources: [file(), file()] }),
    ).toThrow("Duplicate");
    expect(() =>
      decodeResources({ ...input(), entry: "missing.html" }),
    ).toThrow();
    expect(() =>
      decodeResources({ ...input(), resources: [{ ...file(), base64: "!" }] }),
    ).toThrow();
  });
  it.each([
    "../secret",
    "/etc/passwd",
    "a/../b",
    "a\\b",
    "a//b",
    "a%2fb",
    "a?b",
    "C:secret",
  ])("rejects path %s", (path) => {
    expect(() =>
      decodeResources({ ...input(), resources: [file(path)] }),
    ).toThrow();
  });
  it("rejects arbitrary launch settings and resource limits", () => {
    expect(() => decodeResources({ ...input(), cwd: "/Users" })).toThrow();
    expect(() => decodeResources({ ...input(), maxActions: 61 })).toThrow();
    expect(() =>
      decodeResources({
        ...input(),
        resources: [file("index.html", "a".repeat(2 * 1024 * 1024 + 1))],
      }),
    ).toThrow();
  });
});
