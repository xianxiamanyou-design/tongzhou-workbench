import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const cli = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => cli);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (path: any, ...args: any[]) =>
      path === "/usr/local/bin/container"
        ? { dev: 1, ino: 2, size: 3, mtimeMs: 4 }
        : (fs.statSync as any)(path, ...args),
  };
});
import { Store } from "../apps/server/src/store.js";
import {
  BrowserEnvironment,
  BROWSER_IMAGE,
  browserFingerprint,
} from "../apps/server/src/browser-environment.js";
let store: Store, environment: BrowserEnvironment, calls: string[][];
beforeEach(async () => {
  store = new Store(
    await mkdtemp(join(tmpdir(), "relay-browser-environment-")),
  );
  environment = new BrowserEnvironment(store);
  calls = [];
  cli.execFile.mockImplementation((_path, args, _options, callback) => {
    calls.push(args);
    let value: unknown = [];
    if (args[0] === "--version") value = "container-test-version";
    if (args[0] === "image")
      value = [
        {
          configuration: {
            descriptor: { digest: BROWSER_IMAGE.split("@")[1] },
          },
        },
      ];
    if (args[0] === "run")
      value = {
        uid: 1001,
        effectiveCapabilities: "0000000000000000",
        sandbox:
          "PID namespaces Yes\nNetwork namespaces Yes\nSeccomp-BPF sandbox Yes",
        pngBytes: 1000,
        kernel: "test kernel",
        connections: Array.from({ length: 5 }, (_, n) => ({
          host: String(n),
          reached: false,
        })),
        interfaces: { lo: [] },
        mounts: "fixture only",
      };
    callback(null, {
      stdout: typeof value === "string" ? value : JSON.stringify(value),
      stderr: "",
    });
  });
});
afterEach(() => store.close());
it("requires a fresh checked fingerprint and pins the image before execution", async () => {
  expect(environment.status().state).toBe("unchecked");
  await expect(environment.assertReady()).rejects.toThrow();
  expect((await environment.check()).state).toBe("verified");
  expect((await environment.assertReady()).image).toBe(BROWSER_IMAGE);
  const checked = store.all<any>("browser_environment")[0];
  store.put("browser_environment", { ...checked, fingerprint: "older" });
  expect(environment.status().state).toBe("unchecked");
  const run = calls.find((args) => args[0] === "run")!;
  expect(run).toContain("none");
  expect(run).toContain("pwuser");
  expect(run).toContain("/app/probe.mjs");
});
it("refuses changed image aliases, and does not pass user arguments to the CLI", async () => {
  store.put("browser_environment", {
    id: "browser-environment",
    state: "verified",
    image: BROWSER_IMAGE,
    fingerprint: browserFingerprint(),
  });
  cli.execFile.mockImplementation((_path, _args, _options, callback) =>
    callback(null, {
      stdout: '[{"configuration":{"descriptor":{"digest":"wrong"}}}]',
    }),
  );
  await expect(environment.assertReady()).rejects.toThrow("摘要不同");
  expect((await environment.check()).state).toBe("blocked");
});
it("cleans only registered and correctly labelled instances on restart", async () => {
  const owned = "relay-browser-11111111-1111-1111-1111-111111111111";
  store.put("browser_verification", { id: "report", instanceId: owned });
  let listed = 0;
  cli.execFile.mockImplementation((_path, args, _options, callback) => {
    calls.push(args);
    callback(null, {
      stdout: JSON.stringify(
        args[0] === "list" && listed++ === 0
          ? [
              {
                id: owned,
                configuration: {
                  labels: { "relay.role": "browser-verification" },
                },
              },
              { id: "unrelated", configuration: { labels: {} } },
            ]
          : [],
      ),
    });
  });
  expect(await environment.reconcileInstances()).toBe(true);
  expect(calls).toContainEqual(["stop", "--time", "3", owned]);
  expect(calls).toContainEqual(["rm", owned]);
  expect(calls.some((args) => args.includes("unrelated"))).toBe(false);
});
it("keeps a mismatched instance closed to browser use without touching it", async () => {
  const owned = "relay-browser-11111111-1111-1111-1111-111111111111";
  store.put("browser_verification", { id: "report", instanceId: owned });
  cli.execFile.mockImplementation((_path, args, _options, callback) => {
    calls.push(args);
    callback(null, {
      stdout: JSON.stringify([{ id: owned, configuration: { labels: {} } }]),
    });
  });
  expect(await environment.reconcileInstances()).toBe(false);
  expect(environment.status().state).toBe("blocked");
  expect(calls).toHaveLength(1);
});
