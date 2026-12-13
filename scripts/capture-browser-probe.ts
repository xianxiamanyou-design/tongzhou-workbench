/** Save raw non-model evidence. This file does not enable browser capability. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  browserContainerArgs,
  CONTAINER_CLI,
  CONTAINER_BROWSER_POLICY,
} from "../apps/worker/src/browser-container.js";
const execute = promisify(execFile);
const image = process.argv[2];
if (!image) throw Error("Digest-pinned image is required");
const instance = `relay-browser-${randomUUID()}`;
const args = browserContainerArgs(instance, image);
args.splice(args.length - 1, 0, "--entrypoint", "node");
args.push("/app/probe.mjs");
const options = {
  timeout: 120000,
  maxBuffer: 2 * 1024 * 1024,
  env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME },
};
const startedAt = new Date().toISOString();
const cli = (
  await execute(CONTAINER_CLI, ["--version"], options)
).stdout.trim();
const imageInfo = JSON.parse(
  (await execute(CONTAINER_CLI, ["image", "inspect", image], options)).stdout,
);
if (imageInfo[0]?.configuration?.descriptor?.digest !== image.split("@")[1])
  throw Error("Image alias does not match requested digest");
const probe = await execute(CONTAINER_CLI, args, options);
const raw = JSON.parse(probe.stdout.trim());
const workflow = await execute(
  process.execPath,
  ["--import", "tsx", "scripts/check-browser-container.ts", image],
  options,
);
const lines = workflow.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
if (lines.at(-1)?.termination !== "confirmed")
  throw Error("Workflow stop not confirmed");
const inventory = JSON.parse(
  (await execute(CONTAINER_CLI, ["list", "--all", "--format", "json"], options))
    .stdout,
);
if (
  !Array.isArray(inventory) ||
  inventory.some((row) => [instance, lines.at(-1).instance].includes(row.id))
)
  throw Error("Temporary probe instance remains");
const sourceHashes: Record<string, string> = {};
for (const path of [
  "apps/worker/src/browser-session.ts",
  "apps/worker/src/browser-container.ts",
  "apps/worker/src/browser-container-runner.ts",
  "apps/worker/src/browser-wire.ts",
  "scripts/browser-container/probe.mjs",
  "scripts/check-browser-container.ts",
])
  sourceHashes[path] = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const directory = resolve(".local/checks");
await mkdir(directory, { recursive: true, mode: 0o700 });
const path = resolve(directory, `browser-isolation-${Date.now()}.json`);
await writeFile(
  path,
  JSON.stringify(
    {
      startedAt,
      endedAt: new Date().toISOString(),
      cli,
      image,
      imageInfo,
      policy: CONTAINER_BROWSER_POLICY,
      sourceHashes,
      simulated: false,
      modelCalls: 0,
      probe: raw,
      workflow: lines,
      limitation:
        "Not a release approval, AI visual acceptance, crash or memory exhaustion test",
    },
    null,
    2,
  ),
  { flag: "wx", mode: 0o600 },
);
console.log(path);
