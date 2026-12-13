import { it, expect, vi } from "vitest";
import { mkdtemp, readFile, realpath, rename, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { createApp } from "../apps/server/src/app.js";
import { readServiceProfile, localServiceProfile } from "../apps/server/src/service-profile.js";
import { ensureDevicePrivateDirectory } from "../apps/worker/src/device-private-storage.js";

const syntheticToken = "synthetic-bootstrap-http-token-20261013";
const origin = "https://bootstrap.example.invalid";
const headers = { host: "bootstrap.example.invalid", origin, "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.40" };

async function fixture(mode: "local" | "friends") {
  const parent = await mkdtemp(join(await realpath(tmpdir()), "tongzhou-bootstrap-http-"));
  const root = ensureDevicePrivateDirectory(join(parent, "private"));
  const engine = new Engine(root, () => { throw Error("No model calls in bootstrap fixture"); }, true, mode);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const profile = mode === "friends"
    ? readServiceProfile({ RELAY_SERVICE_MODE: "friends", RELAY_PUBLIC_ORIGIN: origin, RELAY_TRUSTED_PROXY_IPS: "127.0.0.1" })
    : localServiceProfile(4317);
  try {
    const app = await createApp(engine, 4317, syntheticToken, undefined, profile);
    return { root, engine, app, log, warn, close: async () => {
      try { await app.close(); await engine.shutdown(); }
      finally { log.mockRestore(); warn.mockRestore(); await rm(parent, { recursive: true, force: true }); }
    } };
  } catch (error) {
    log.mockRestore(); warn.mockRestore(); await engine.shutdown();
    await rm(parent, { recursive: true, force: true }); throw error;
  }
}

it("friends bootstrap keeps the secret out of logs and responses, consumes it after HTTPS account creation", async () => {
  const f = await fixture("friends");
  try {
    const tokenPath = join(f.root, "bootstrap-token");
    expect(await readFile(tokenPath, "utf8")).toContain(syntheticToken);
    expect(JSON.stringify(f.log.mock.calls)).not.toContain(syntheticToken);
    const status = await f.app.inject({ url: "/api/bootstrap-status", headers });
    expect(status.json()).toEqual({ needed: true });
    const response = await f.app.inject({ method: "POST", url: "/api/bootstrap", headers,
      payload: { token: syntheticToken, username: "合成云端用户", password: "synthetic-http-owner-password" } });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(syntheticToken);
    expect(response.headers["set-cookie"]).toContain("Secure");
    await expect(access(tokenPath)).rejects.toMatchObject({ code: "ENOENT" });
    const duplicate = await f.app.inject({ method: "POST", url: "/api/bootstrap", headers,
      payload: { token: syntheticToken, username: "合成云端用户", password: "synthetic-http-owner-password" } });
    expect(duplicate.statusCode).toBe(409);
    expect(f.engine.store.all("user")).toHaveLength(1);
  } finally { await f.close(); }
});

it("an exchanged token file is retained without changing a committed account into an HTTP error", async () => {
  const f = await fixture("friends");
  try {
    const tokenPath = join(f.root, "bootstrap-token");
    await rename(tokenPath, join(f.root, "original-bootstrap-token"));
    await writeFile(tokenPath, "unrelated synthetic replacement", { mode: 0o600 });
    const response = await f.app.inject({ method: "POST", url: "/api/bootstrap", headers,
      payload: { token: syntheticToken, username: "合成云端用户", password: "synthetic-http-owner-password" } });
    expect(response.statusCode).toBe(200);
    expect(f.engine.store.all("user")).toHaveLength(1);
    expect(await readFile(tokenPath, "utf8")).toBe("unrelated synthetic replacement");
    expect(f.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify([...f.log.mock.calls, ...f.warn.mock.calls])).not.toContain(syntheticToken);
  } finally { await f.close(); }
});

it("local installations retain their existing interactive first-run token", async () => {
  const f = await fixture("local");
  try {
    expect(JSON.stringify(f.log.mock.calls)).toContain(syntheticToken);
    await expect(access(join(f.root, "bootstrap-token"))).rejects.toMatchObject({ code: "ENOENT" });
    const response = await f.app.inject({ method: "POST", url: "/api/bootstrap",
      headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" },
      payload: { token: syntheticToken, username: "合成本机用户", password: "synthetic-local-owner-password" } });
    expect(response.statusCode).toBe(200);
  } finally { await f.close(); }
});

it("friends refuses a website directory that would expose its private token before creating a credential", async () => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), "tongzhou-bootstrap-http-"));
  const root = ensureDevicePrivateDirectory(join(parent, "private"));
  const engine = new Engine(root, () => { throw Error("No model calls in bootstrap fixture"); }, true, "friends");
  try {
    const profile = readServiceProfile({ RELAY_SERVICE_MODE: "friends", RELAY_PUBLIC_ORIGIN: origin, RELAY_TRUSTED_PROXY_IPS: "127.0.0.1" });
    await expect(createApp(engine, 4317, syntheticToken, root, profile)).rejects.toThrow("网站文件目录不能包含");
    expect(engine.store.all("bootstrap")).toHaveLength(0);
    await expect(access(join(root, "bootstrap-token"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await engine.shutdown(); await rm(parent, { recursive: true, force: true }); }
});
