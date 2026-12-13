import { mkdtemp, cp, copyFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
// Only trusted runner sources/dependencies enter the image. Never include project files.
const parent = resolve(".local/tools");
const context = await mkdtemp(join(parent, "browser-image-"));
const pkg = JSON.parse(
  await readFile("node_modules/playwright-core/package.json", "utf8"),
);
if (pkg.version !== "1.63.0")
  throw Error("Browser image must match locked Playwright 1.63.0");
await build({
  entryPoints: ["apps/worker/src/browser-container-runner.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["playwright-core"],
  outfile: join(context, "browser-runner.mjs"),
});
await cp("node_modules/playwright-core", join(context, "playwright-core"), {
  recursive: true,
});
await copyFile(
  "scripts/browser-container/Containerfile",
  join(context, "Containerfile"),
);
await copyFile(
  "scripts/browser-container/probe.mjs",
  join(context, "probe.mjs"),
);
console.log(context);
