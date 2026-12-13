/** Fixed synthetic fault samples only; no model, no project path or external URL. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ContainerBrowserSession } from "../apps/worker/src/browser-container.js";
const image = process.argv[2];
if (!image) throw Error("Digest-pinned image required");
const results: unknown[] = [];
const execute = promisify(execFile);
for (const [name, body] of [
  [
    "download",
    `<a download="sample.txt" href="data:text/plain,synthetic">下载</a>`,
  ],
  ["loop", `<button onclick="while(true){}">卡住</button>`],
  [
    "memory",
    `<button onclick="window.allocated=[];while(true){let b=new Uint8Array(16*1024*1024);b.fill(1);window.allocated.push(b)}">分配内存</button>`,
  ],
  ["stop-during-action", `<button onclick="while(true){}">等待停止</button>`],
] as const) {
  const bytes = Buffer.from(`<!doctype html><body>${body}</body>`);
  const actions: unknown[] = [],
    errors: string[] = [],
    blocked: string[] = [];
  const session = new ContainerBrowserSession(
    image,
    [
      {
        path: "index.html",
        bytes,
        hash: createHash("sha256").update(bytes).digest("hex"),
      },
    ],
    () => {},
    (action, result, passed, input) =>
      actions.push({ action, result, passed, input }),
    (reason) => blocked.push(reason),
    (reason) => errors.push(reason),
  );
  let error: string | undefined;
  let stopInitiallyUnknown = false;
  const started = Date.now();
  try {
    await session.open("index.html");
    const snapshot = await session.action({ action: "snapshot" });
    const pending = session
      .action({ action: "click", ref: snapshot.elements[0].ref })
      .catch((e: Error) => {
        error = e.message;
      });
    if (name === "stop-during-action") {
      await new Promise((done) => setTimeout(done, 500));
      await session.close();
    }
    await pending;
    if (name === "download") {
      await session.action({ action: "snapshot" });
      assert.ok(
        [...blocked, ...errors].some((s) =>
          /下载已阻止|Download is disallowed.*sandboxed/i.test(s),
        ),
        `download must be denied: ${JSON.stringify({ blocked, errors })}`,
      );
    } else if (!error) {
      await session.action({ action: "snapshot" }).catch((e: Error) => {
        error = e.message;
      });
      assert.ok(
        error,
        "hung/crashed/stopped page must not report a successful snapshot",
      );
    }
  } finally {
    try {
      await session.close();
    } catch {
      stopInitiallyUnknown = true;
      // Separate explicit diagnostic cleanup, not a model retry or a claimed successful stop.
      await execute(
        "/usr/local/bin/container",
        ["stop", "--time", "3", session.name],
        { timeout: 60000, maxBuffer: 1024 * 1024 },
      );
      const inventory = JSON.parse(
        (
          await execute(
            "/usr/local/bin/container",
            ["list", "--format", "json"],
            { timeout: 10000 },
          )
        ).stdout,
      );
      assert.ok(
        !inventory.some((row: any) => row.id === session.name),
        "diagnostic cleanup remains unknown",
      );
    }
  }
  await assert.rejects(session.action({ action: "snapshot" }));
  results.push({
    name,
    instance: session.name,
    durationMs: Date.now() - started,
    error,
    actions,
    blocked,
    errors,
    stopped: true,
    stopInitiallyUnknown,
  });
  console.log(
    JSON.stringify({
      case: name,
      error,
      stopInitiallyUnknown,
      stoppedAfterDiagnostic: true,
    }),
  );
}
const directory = resolve(".local/checks");
await mkdir(directory, { recursive: true, mode: 0o700 });
const path = resolve(directory, `browser-faults-${Date.now()}.json`);
await writeFile(
  path,
  JSON.stringify(
    {
      image,
      modelCalls: 0,
      results,
      limitation:
        "Memory pressure sample proves bounded failure handling, not a guaranteed kernel OOM diagnosis.",
    },
    null,
    2,
  ),
  { flag: "wx", mode: 0o600 },
);
console.log(path);
