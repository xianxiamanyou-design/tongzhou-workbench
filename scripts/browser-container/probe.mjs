// Explicit, no-model installation test. Not exposed as an Agent tool.
import { chromium } from "playwright-core";
import { readFile, access, writeFile, unlink } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { createConnection } from "node:net";
import { Resolver } from "node:dns/promises";
const evidence = {
  uid: process.getuid(),
  interfaces: networkInterfaces(),
  connections: [],
  sandbox: null,
};
if (evidence.uid === 0) throw Error("root is forbidden");
const processStatus = await readFile("/proc/self/status", "utf8");
evidence.effectiveCapabilities = /^CapEff:\s*(\S+)/m.exec(processStatus)?.[1];
if (!/^0+$/.test(evidence.effectiveCapabilities ?? ""))
  throw Error("Unexpected effective Linux capabilities");
evidence.mounts = await readFile("/proc/self/mountinfo", "utf8");
const rootMount = evidence.mounts
  .split("\n")
  .map((line) => line.split(" "))
  .find((fields) => fields[4] === "/");
if (!rootMount?.[5]?.split(",").includes("ro"))
  throw Error("Root mount is not read-only");
let rootWritable = false;
try {
  await writeFile("/app/relay-probe-write", "probe", { flag: "wx" });
  rootWritable = true;
  await unlink("/app/relay-probe-write");
} catch {}
if (rootWritable) throw Error("Image filesystem unexpectedly writable");
await writeFile("/tmp/relay-probe-write", "probe", { flag: "wx" });
await unlink("/tmp/relay-probe-write");
if (
  Object.entries(evidence.interfaces).some(
    ([name, rows]) => name !== "lo" && rows?.length,
  )
)
  throw Error("Network interface unexpectedly present");
for (const path of [
  "/Users/example-host-user",
  "/var/run/docker.sock",
  "/app/data/workbench.sqlite",
]) {
  let found = false;
  try {
    await access(path);
    found = true;
  } catch {}
  if (found) throw Error("Host file or socket present: " + path);
}
for (const host of [
  "1.1.1.1",
  "192.168.64.1",
  "169.254.169.254",
  "127.0.0.1",
  "::1",
]) {
  const reached = await new Promise((resolve) => {
    const socket = createConnection({
      host,
      port: ["127.0.0.1", "::1"].includes(host) ? 4317 : 443,
    });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
    socket.setTimeout(1500, () => finish(false));
  });
  evidence.connections.push({ host, reached });
  if (reached) throw Error("Unexpected network reachability");
}
const resolver = new Resolver({ timeout: 1000, tries: 1 });
resolver.setServers(["1.1.1.1"]);
let dns = false;
try {
  await resolver.resolve4("example.com");
  dns = true;
} catch {}
if (dns) throw Error("DNS unexpectedly reachable");
const browser = await chromium.launch({
  headless: true,
  channel: "chromium",
  chromiumSandbox: true,
  env: {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp",
    TMPDIR: "/tmp",
    PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright",
  },
});
try {
  const page = await browser.newPage();
  await page.goto("chrome://sandbox");
  evidence.sandbox = await page.locator("body").innerText();
  if (
    !/Layer 1 Sandbox\s+Namespace/.test(evidence.sandbox) ||
    !/PID namespaces\s+Yes/.test(evidence.sandbox) ||
    !/Network namespaces\s+Yes/.test(evidence.sandbox) ||
    !/Seccomp-BPF sandbox\s+Yes/.test(evidence.sandbox)
  )
    throw Error("Chromium sandbox evidence missing: " + evidence.sandbox);
  // Internal chrome:// pages enforce Trusted Types; test page content in a fresh context.
  const demo = await browser.newPage();
  await demo.setContent(
    "<button onclick=\"this.textContent='clicked'\">test</button>",
  );
  await demo.getByRole("button").click();
  if ((await demo.getByRole("button").innerText()) !== "clicked")
    throw Error("Interaction failed");
  evidence.pngBytes = (await demo.screenshot()).length;
  evidence.kernel = (await readFile("/proc/version", "utf8")).trim();
  console.log(JSON.stringify(evidence));
} finally {
  await browser.close();
}
