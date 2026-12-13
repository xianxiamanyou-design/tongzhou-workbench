import { it, expect } from "vitest";
import { createHash } from "node:crypto";
import { browserPreflight } from "../apps/worker/src/browser-preflight.js";
const file = (path: string, content: string) => ({
  path,
  bytes: Buffer.from(content),
  hash: createHash("sha256").update(content).digest("hex"),
});
it("separates external, missing, unsupported and manifest resources without fetching", () => {
  const result = browserPreflight([
    file(
      "site/index.html",
      '<script src="app.js"></script><img src="missing.png"><link href="https://fonts.example/style?token=not-a-secret"><a href="file:///etc/passwd">x</a>',
    ),
    file(
      "site/app.js",
      'fetch("data.json"); fetch("https://api.example/list")',
    ),
    file("site/data.json", "{}"),
  ]);
  expect(result.entries).toEqual(["site/index.html"]);
  expect(result.issues).toEqual([
    { kind: "missing", file: "site/index.html", value: "site/missing.png" },
    {
      kind: "external",
      file: "site/index.html",
      value: "https://fonts.example/style",
    },
    {
      kind: "unsupported",
      file: "site/index.html",
      value: "file:///etc/passwd",
    },
    {
      kind: "external",
      file: "site/app.js",
      value: "https://api.example/list",
    },
  ]);
});
it("enforces byte limits, immutable hash, duplicates and explicit diagnostic overflow", () => {
  expect(() =>
    browserPreflight([file("big.js", "x".repeat(256 * 1024 + 1))]),
  ).toThrow("超限");
  expect(() =>
    browserPreflight([{ ...file("index.html", "ok"), hash: "0".repeat(64) }]),
  ).toThrow("哈希");
  expect(() =>
    browserPreflight([file("index.html", "ok"), file("index.html", "ok")]),
  ).toThrow("重复");
  expect(() =>
    browserPreflight([
      file(
        "index.html",
        Array.from(
          { length: 501 },
          (_, i) => `<img src="missing${i}.png">`,
        ).join(""),
      ),
    ]),
  ).toThrow("500 项");
});
