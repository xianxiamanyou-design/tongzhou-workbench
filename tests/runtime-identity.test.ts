import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashHermesExecutableFiles, hermesExecutableFiles, hermesOfficialSourceMap, inspectInstalledRuntime,
  officialHermesMetadata, runtimePolicyHash } from "../apps/worker/src/runtime-identity.js";
import { hermesLocation } from "../apps/worker/src/connectors.js";
import type { AgentConnection } from "../packages/contracts/src/index.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) await cleanup(); });
it("只读 API 身份不读取密钥或访问网络；公开路由变化改变身份，源码hash不是发行者验证", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw Error("此身份检查不应联网"); });
  const c: AgentConnection = { id: "fixture-api", agent: "model-api", ownerId: "fixture-owner", quotaGroup: "model-api:fixture-api",
    createdAt: new Date().toISOString(), api: { provider: "compatible", protocol: "openai-chat",
      baseUrl: "https://api.example.com/v1", maxRounds: 3, maxOutputTokens: 1024, manualModels: [],
      credentialRef: "does-not-exist-must-not-be-read" } };
  const first = await inspectInstalledRuntime(c, "/nonexistent-private-data", { verifyPublisher: true });
  const otherKey = await inspectInstalledRuntime({ ...c, api: { ...c.api!, credentialRef: "another-unread-reference" } }, "/nonexistent-private-data");
  const otherRoute = await inspectInstalledRuntime({ ...c, api: { ...c.api!, baseUrl: "https://other.example.com/v1" } }, "/nonexistent-private-data");
  expect(first.identity).toEqual(otherKey.identity);
  expect(first.identity.binaryHash).not.toBe(otherRoute.identity.binaryHash);
  expect(first.source.verification).toBeUndefined();
  expect(JSON.stringify(first)).not.toContain(c.api!.credentialRef);
  expect(fetch).not.toHaveBeenCalled();
  expect(await runtimePolicyHash()).toMatch(/^[a-f0-9]{64}$/);
});

it("Hermes 固定官方转发入口只解析已支持的两种字面形式，未知脚本停止，保留显式host测试入口", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "tongzhou-hermes-wrapper-")));
  const before = process.env.RELAY_HERMES_BIN;
  cleanups.push(async () => { if (before === undefined) delete process.env.RELAY_HERMES_BIN; else process.env.RELAY_HERMES_BIN = before;
    await rm(home, { recursive: true, force: true }); });
  const wrapper = join(home, ".local/bin/hermes"), target = join(home, ".hermes/hermes-agent/.hermes/bin/hermes");
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await mkdir(join(home, ".hermes/hermes-agent/.hermes/bin"), { recursive: true });
  await writeFile(target, "# synthetic entry never executed\n");
  process.env.RELAY_HERMES_BIN = wrapper;
  for (const entry of [target, `"${target}"`]) {
    await writeFile(wrapper, `#!/bin/sh\nexec ${entry} "$@"\n`);
    expect(await hermesLocation(home)).toEqual({ root: join(home, ".hermes/hermes-agent"), python: join(home, ".hermes/hermes-agent/venv/bin/python3") });
  }
  await writeFile(wrapper, "#!/bin/sh\nexec arbitrary-command --unsafe\n");
  await expect(hermesLocation(home)).rejects.toThrow("拒绝解析任意脚本");
  process.env.RELAY_HERMES_BIN = target;
  expect((await hermesLocation(home)).root).toBe(join(home, ".hermes/hermes-agent"));
});

it("Hermes 官方源码增长超过旧 2000 条边界仍可检查，20000 条及路径与重复限制准确保留", () => {
  const files = Array.from({ length: 20000 }, (_, i) => `tests/sample-${String(i).padStart(5, "0")}.py`);
  expect(hermesExecutableFiles(files.slice(0, 2001))).toHaveLength(2001);
  expect(hermesExecutableFiles([...files].reverse().concat("README.md"))).toEqual(files);
  expect(() => hermesExecutableFiles([...files, "one-too-many.py"])).toThrow("源码清单无效");
  for (const invalid of [[], ["README.md"], ["same.py", "same.py"], ["../outside.py"],
    ["/absolute.py"], ["sub//file.py"], ["sub/./file.py"], ["nul\0file.py"]])
    expect(() => hermesExecutableFiles(invalid)).toThrow("源码清单无效");
});

it("Hermes 大清单哈希最多同时读取 12 件文件，结果顺序不依赖读取完成顺序", async () => {
  const files = hermesExecutableFiles(Array.from({ length: 2001 }, (_, i) => `file-${i}.py`));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let active = 0, maximum = 0, reads = 0;
  const pending = hashHermesExecutableFiles(files, async path => {
    active++; reads++; maximum = Math.max(maximum, active);
    await gate;
    if (reads % 2) await Promise.resolve();
    active--;
    return `hash:${path}`;
  });
  await Promise.resolve();
  expect(reads).toBe(12);
  release();
  expect(await pending).toEqual(files.map(path => [path, `hash:${path}`]));
  expect(reads).toBe(2001);
  expect(maximum).toBe(12);
  expect(active).toBe(0);
});

it("Hermes 任一源码读取失败后停止排队并等待已打开读取结束，不遗留后台哈希", async () => {
  const files = Array.from({ length: 2001 }, (_, i) => `file-${i}.py`);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let active = 0, reads = 0;
  const failure = Error("synthetic-file-read-failed");
  const pending = hashHermesExecutableFiles(files, async path => {
    active++; reads++;
    try { if (path === files[0]) throw failure; await gate; return "synthetic-hash"; }
    finally { active--; }
  });
  const rejected = expect(pending).rejects.toBe(failure);
  await Promise.resolve();
  await Promise.resolve();
  expect(reads).toBe(12);
  expect(active).toBe(11);
  release();
  await rejected;
  expect(reads).toBe(12);
  expect(active).toBe(0);
});

it("Hermes 官方树继续要求完整准确清单与 Git blob 身份，缺件、重复、截断和其他提交拒绝", () => {
  const treeSha = "a".repeat(40), blobSha = "b".repeat(40);
  const files = hermesExecutableFiles(Array.from({ length: 2001 }, (_, i) => `official-${i}.py`));
  const tree = { sha: treeSha, truncated: false, tree: files.map(path => ({ path, type: "blob", sha: blobSha })) };
  expect([...hermesOfficialSourceMap(tree, treeSha, files).keys()]).toEqual(files);
  for (const invalid of [
    { ...tree, sha: "c".repeat(40) }, { ...tree, truncated: true }, { ...tree, tree: undefined },
    { ...tree, tree: tree.tree.slice(1) }, { ...tree, tree: [...tree.tree, { path: "added.py", type: "blob", sha: blobSha }] },
    { ...tree, tree: [tree.tree[0], ...tree.tree.slice(0, -1)] },
    { ...tree, tree: [{ ...tree.tree[0], path: "unrelated.py" }, ...tree.tree.slice(1)] },
    { ...tree, tree: [{ ...tree.tree[0], sha: "not-a-git-blob" }, ...tree.tree.slice(1)] },
  ]) expect(() => hermesOfficialSourceMap(invalid, treeSha, files)).toThrow();
});

it("Hermes 官方元数据支持超过旧 2 MiB 及准确 16 MiB 上限，仍固定官方地址与超时且禁止重定向", async () => {
  const limit = 16 * 1024 * 1024;
  const body = JSON.stringify({ padding: "x".repeat(limit - Buffer.byteLength('{"padding":""}')) });
  expect(Buffer.byteLength(body)).toBe(limit);
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { headers: { "content-length": String(limit) } }));
  expect((await officialHermesMetadata(`commits/${"a".repeat(40)}`)).padding.length).toBeGreaterThan(2 * 1024 * 1024);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(`https://api.github.com/repos/NousResearch/hermes-agent/commits/${"a".repeat(40)}`);
  expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: "error", credentials: "omit", headers: { Accept: "application/vnd.github+json" } });
  expect(fetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
});

it("Hermes 官方响应声明超限立即拒绝，流式超限取消读取；非成功响应不可当官方证明", async () => {
  const limit = 16 * 1024 * 1024;
  const fetch = vi.spyOn(globalThis, "fetch");
  fetch.mockResolvedValueOnce(new Response("{}", { headers: { "content-length": String(limit + 1) } }));
  await expect(officialHermesMetadata("git/trees/synthetic")).rejects.toThrow("暂不能验证");
  const cancel = vi.fn();
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(limit)); controller.enqueue(new Uint8Array(1)); }, cancel,
  })));
  await expect(officialHermesMetadata("git/trees/synthetic")).rejects.toThrow("超过读取上限");
  expect(cancel).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(new Response("{}", { status: 403 }));
  await expect(officialHermesMetadata("git/trees/synthetic")).rejects.toThrow("暂不能验证");
  expect(fetch).toHaveBeenCalledTimes(3);
});
