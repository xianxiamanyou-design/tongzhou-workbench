import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer as createTlsServer, request as tlsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { createApp } from "../apps/server/src/app.js";
import { BoundedRateLimiter, assertServiceDataDirectory, localServiceProfile, readServiceProfile } from "../apps/server/src/service-profile.js";
import { deviceQuotaGroup } from "../apps/server/src/device-access.js";
import { backup, restore } from "../scripts/backup.js";
import type { ExportManifest } from "../packages/contracts/src/index.js";

const origin = "https://tongzhou.example.invalid";
const profileFor = (publicOrigin = origin) => readServiceProfile({ RELAY_SERVICE_MODE: "friends", RELAY_PUBLIC_ORIGIN: publicOrigin, RELAY_TRUSTED_PROXY_IPS: "127.0.0.1,::1" });
const edgeHeaders = { host: new URL(origin).host, "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.10", origin };
const taskInput = { title: "合成文稿", goal: "保存文稿", criteria: "正文完整", developer: "codex", reviewer: "hermes", kind: "document" };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-friends-profile-"));
  let hostCalls = 0;
  const engine = new Engine(root, () => { hostCalls++; throw Error("不得进入主机 AI"); }, true, "friends");
  const auth = new Auth(engine.store), owner = auth.bootstrap(auth.prepareBootstrap()!, "内测主人", "fixture-password-123");
  const app = await createApp(engine, 4317, undefined, undefined, profileFor());
  const headers = { ...edgeHeaders, cookie: `relay_session=${owner.token}`, "x-relay-csrf": owner.csrf };
  return { root, engine, auth, app, owner, headers, hostCalls: () => hostCalls,
    close: async () => { await app.close(); await engine.shutdown(); await rm(root, { recursive: true, force: true }); } };
}

describe("local/friends 服务边界", () => {
  it("local 保持既有回环来源；friends 拒绝模糊配置和正式默认数据目录", () => {
    expect([...readServiceProfile({}).hosts]).toEqual([...localServiceProfile().hosts]);
    for (const publicOrigin of ["http://example.invalid", "https://example.invalid/", "https://example.invalid/path", "https://user@example.invalid", "https://example.invalid?x=1"]) {
      expect(() => profileFor(publicOrigin)).toThrow();
    }
    for (const proxy of ["", "*", "true", "10.0.0.1", "127.0.0.1/8"]) {
      expect(() => readServiceProfile({ RELAY_SERVICE_MODE: "friends", RELAY_PUBLIC_ORIGIN: origin, RELAY_TRUSTED_PROXY_IPS: proxy })).toThrow();
    }
    expect(() => readServiceProfile({ RELAY_SERVICE_MODE: "public" })).toThrow();
    expect(() => assertServiceDataDirectory(profileFor(), {})).toThrow();
    expect(() => assertServiceDataDirectory(profileFor(), { RELAY_DATA_DIR: ".local" })).toThrow();
    expect(() => assertServiceDataDirectory(profileFor(), { RELAY_DATA_DIR: ".local/friends" })).toThrow();
    expect(() => assertServiceDataDirectory(profileFor(), { RELAY_DATA_DIR: join(tmpdir(), "independent-friends") })).not.toThrow();
  });

  it("GET、下载与设备接口都校验原始代理身份、HTTPS、地址和来源", async () => {
    const f = await fixture();
    try {
      expect((await f.app.inject({ url: "/api/session", headers: f.headers })).statusCode).toBe(200);
      const variants = [
        { host: "127.0.0.1:4317" }, { origin: "https://hostile.invalid" }, { "x-forwarded-proto": "http" },
        { "x-forwarded-proto": "http,https" }, { "x-forwarded-for": "192.0.2.10,192.0.2.11" },
        { "x-forwarded-host": "hostile.invalid" }, { forwarded: "for=192.0.2.10;proto=https" }, { "sec-fetch-site": "cross-site" },
      ];
      for (const url of ["/api/session", `/api/exports/${randomUUID()}/download`, "/executor/v1/claim"]) {
        for (const headers of variants) expect((await f.app.inject({ url, headers: { ...f.headers, ...headers } })).statusCode).toBe(403);
        expect((await f.app.inject({ url, headers: f.headers, remoteAddress: "198.51.100.2" })).statusCode).toBe(403);
      }
      const { origin: unusedOrigin, ...noOrigin } = f.headers;
      expect((await f.app.inject({ method: "POST", url: "/api/projects", headers: noOrigin, payload: { name: "合成项目" } })).statusCode).toBe(403);
      expect((await f.app.inject({ method: "POST", url: "/api/projects", headers: { ...f.headers, "x-relay-csrf": "bad" }, payload: { name: "合成项目" } })).statusCode).toBe(403);
      expect((await f.app.inject({ url: "/api/session", headers: { ...edgeHeaders, cookie: "" } })).statusCode).toBe(401);
    } finally { await f.close(); }
  });

  it("Secure 登录/退出 Cookie；关闭主机登录、API、维护与旧主机额度", async () => {
    const f = await fixture();
    try {
      expect(f.engine.store.all("agent_connection")).toEqual([]);
      f.engine.store.put("agent_connection", { id: "old-host", agent: "codex", ownerId: "local-owner", deviceId: "local-mac", health: "ready", state: "enabled", quotaGroup: "gpt-subscription", configVersion: 1, projectIds: ["todo-example"], createdAt: new Date().toISOString() });
      const login = await f.app.inject({ method: "POST", url: "/api/login", headers: edgeHeaders, payload: { username: "内测主人", password: "fixture-password-123" } });
      expect(login.statusCode).toBe(200);
      expect(login.headers["set-cookie"]).toMatch(/Secure/);
      expect(login.headers["set-cookie"]).toMatch(/HttpOnly/);
      expect(login.headers["set-cookie"]).toMatch(/SameSite=Strict/);
      for (const [method, url, payload] of [
        ["GET", "/api/agent-products"], ["POST", "/api/agents/check", {}], ["POST", "/api/connection-setup/check", { id: "old-host" }],
        ["POST", "/api/connections/old-host/check", {}], ["GET", "/api/connections/old-host/usage"],
        ["POST", "/api/connections/old-host/usage/refresh", {}], ["POST", "/api/model-api/check", {}],
        ["POST", "/api/imports/preview", {}], ["POST", "/api/projects/todo-example/session-experiments", {}],
      ] as const) expect((await f.app.inject({ method, url, headers: f.headers, payload })).statusCode).toBe(403);
      expect((await f.app.inject({ url: "/api/connections", headers: f.headers })).json()).toEqual([]);
      const home = (await f.app.inject({ url: "/api/home", headers: f.headers })).json();
      expect(home.agents).toEqual([]); expect(home.usage.subscription).toBeNull();
      await expect(f.engine.probe()).rejects.toThrow(process.platform === 'win32' ? "Windows 原生 AI 必须通过" : "不检查服务器主机");
      const t = f.engine.createTask(taskInput);
      expect(() => f.engine.start(t.id, { requestId: randomUUID(), role: "develop", connectionId: "old-host" })).toThrow(process.platform === 'win32' ? "Windows 原生 AI 必须通过" : "不使用服务器主机");
      expect(f.hostCalls()).toBe(0); expect(f.engine.store.all("run")).toEqual([]);
      const logout = await f.app.inject({ method: "POST", url: "/api/logout", headers: f.headers });
      expect(logout.headers["set-cookie"]).toMatch(/Secure/);
    } finally { await f.close(); }
  });

  it("公共流量同时按客户端 IP 和账号限流，账号变换与 IP 变换不绕过", async () => {
    const f = await fixture();
    try {
      let status = 0;
      for (let i = 0; i < 11; i++) status = (await f.app.inject({ method: "POST", url: "/api/login", headers: { ...edgeHeaders, "x-forwarded-for": `192.0.2.${i + 1}` }, payload: { username: "内测主人", password: "bad" } })).statusCode;
      expect(status).toBe(429);
      for (let i = 0; i < 31; i++) status = (await f.app.inject({ method: "POST", url: "/api/login", headers: { ...edgeHeaders, "x-forwarded-for": "198.51.100.2" }, payload: { username: `different-${i}`, password: "bad" } })).statusCode;
      expect(status).toBe(429);
      for (let i = 0; i < 121; i++) status = (await f.app.inject({ url: "/api/bootstrap-status", headers: { ...edgeHeaders, "x-forwarded-for": "198.51.100.3" } })).statusCode;
      expect(status).toBe(429);
    } finally { await f.close(); }
  });

  it("限流状态有界，过期窗口和认证失败桶可回收，容量满时拒绝而非清空", async () => {
    let clock = 0;
    const limiter = new BoundedRateLimiter(() => clock, 2);
    expect(limiter.take("one", 1, 1000)).toBe(true); expect(limiter.take("one", 1, 1000)).toBe(false);
    expect(limiter.take("two", 1, 1000)).toBe(true); expect(limiter.take("three", 1, 1000)).toBe(false); expect(limiter.size).toBe(2);
    clock = 1001; expect(limiter.take("three", 1, 1000)).toBe(true); expect(limiter.size).toBe(1);
    const f = await fixture();
    try {
      const auth = new Auth(f.engine.store, () => clock, 2);
      expect(() => auth.login("内测主人", "bad", "one")).toThrow("不正确");
      expect(() => auth.login("内测主人", "bad", "two")).toThrow("不正确");
      expect(() => auth.login("内测主人", "fixture-password-123", "three")).toThrow("尝试过多");
      clock += 15 * 60_000;
      expect(auth.login("内测主人", "fixture-password-123", "three").user.id).toBe("local-owner");
    } finally { await f.close(); }
  });

  it("friends 仍可使用明确设备文稿路径；重复确认只执行一次，未知阻止新启动", async () => {
    const f = await fixture(); let starts = 0;
    try {
      const connectionId = randomUUID(), deviceId = randomUUID(), policyFingerprint = "a".repeat(64), model = "fixture-model";
      f.engine.store.put("agent_connection", { id: connectionId, agent: "codex", ownerId: "local-owner", deviceId, deviceLocalConnectionId: randomUUID(), state: "enabled", health: "ready", configVersion: 1, quotaGroup: deviceQuotaGroup(deviceId, "codex"), projectIds: ["todo-example"], models: [{ id: model, name: "合成模型" }], defaultModel: model, createdAt: new Date().toISOString(),
        deviceGrant: { connectionId, configVersion: 1, policyFingerprint, model, expiresAt: new Date(Date.now() + 60000).toISOString() },
        deviceInspection: { configVersion: 1, policyFingerprint, checks: { installed: true, authenticated: true, protocol: true, controlledTools: true } } });
      const task = f.engine.createTask({ ...taskInput, developerConnectionId: connectionId });
      f.engine.deviceExecution = { validate: () => {}, prepare: async () => {}, runtime: () => ({ start: async ctx => { starts++; await ctx.tool({ action: "write", path: "document.md", content: "模拟设备正文" }); return { output: "模拟设备已完成", stopped: false }; }, cancel: async () => {}, close: () => {} }) };
      const input = { requestId: randomUUID(), role: "develop", connectionId, model };
      const first = f.engine.start(task.id, input); expect(f.engine.start(task.id, input).id).toBe(first.id);
      const deadline = Date.now() + 5000;
      while (f.engine.detail(task.id).runs[0].state === "queued" || f.engine.detail(task.id).runs[0].state === "running") {
        if (Date.now() > deadline) throw Error("模拟设备未结束"); await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(f.engine.detail(task.id).runs[0].state).toBe("succeeded"); expect(starts).toBe(1); expect(f.hostCalls()).toBe(0);
      f.engine.store.put("run", { ...f.engine.store.get<any>("run", first.id), state: "unknown" });
      expect(() => f.engine.start(task.id, { ...input, requestId: randomUUID() })).toThrow("状态待核实"); expect(starts).toBe(1);
    } finally { await f.close(); }
  });

  it("本地 TLS 代理实测双账号文稿、配对、下载与撤权，并停服备份后恢复至新目录", async () => {
    const root = await mkdtemp(join(tmpdir(), "relay-friends-tls-"));
    const certFile = join(root, "fixture-cert.pem"), keyFile = join(root, "fixture-key.pem"), configFile = join(root, "fixture-openssl.cnf");
    await writeFile(configFile, "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n");
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-config", configFile]);
    const cert = await readFile(certFile), key = await readFile(keyFile);
    let backendPort = 0, publicOrigin = "";
    const serveEdge = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      const headers: import("node:http").OutgoingHttpHeaders = { ...req.headers, host: new URL(publicOrigin).host, "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1" };
      delete headers["x-forwarded-host"]; delete headers.forwarded;
      const upstream = httpRequest({ host: "127.0.0.1", port: backendPort, path: req.url, method: req.method, headers }, incoming => { res.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(res); });
      upstream.on("error", () => { res.writeHead(502); res.end(); }); req.pipe(upstream); req.on("close", () => { if (req.aborted) upstream.destroy(); }); res.on("close", () => upstream.destroy());
    };
    let proxy = createTlsServer({ cert, key }, serveEdge);
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    let tlsPort = (proxy.address() as AddressInfo).port; publicOrigin = `https://127.0.0.1:${tlsPort}`;
    let hostCalls = 0, serviceStopped = false;
    const noHostRuntime = () => { hostCalls++; throw Error("TLS 测试不得调用主机 AI"); };
    const sourceRoot = join(root, "data"), backupRoot = join(root, "offline-backup"), recoveredRoot = join(root, "recovered-friends");
    let engine = new Engine(sourceRoot, noHostRuntime, true, "friends");
    let app = await createApp(engine, 0, "t".repeat(32), undefined, profileFor(publicOrigin));
    const backendOrigin = await app.listen({ host: "127.0.0.1", port: 0 }); backendPort = new URL(backendOrigin).port ? Number(new URL(backendOrigin).port) : 0;
    const request = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Buffer; headers: import("node:http").IncomingHttpHeaders; json: () => any }>((resolve, reject) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const requestHeaders: import("node:http").OutgoingHttpHeaders = { origin: publicOrigin, ...(bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {}), ...headers };
      if (!requestHeaders.origin) delete requestHeaders.origin;
      const req = tlsRequest({ hostname: "127.0.0.1", port: tlsPort, path, method, ca: cert, headers: requestHeaders }, res => {
        const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk)); res.on("end", () => { const body = Buffer.concat(chunks); resolve({ status: res.statusCode!, body, headers: res.headers, json: () => JSON.parse(body.toString()) }); });
      }); req.on("error", reject); req.end(bytes);
    });
    try {
      const bootstrap = await request("/api/bootstrap", "POST", { token: "t".repeat(32), username: "TLS主人", password: "fixture-password-123" });
      expect(bootstrap.status).toBe(200); expect(bootstrap.headers["set-cookie"]![0]).toContain("Secure");
      const owner = { cookie: bootstrap.headers["set-cookie"]![0].split(";", 1)[0], "x-relay-csrf": bootstrap.json().csrf };
      expect((await request("/api/session", "GET", undefined, owner)).json().serviceMode).toBe("friends");
      expect((await request("/api/projects", "POST", { name: "合成TLS项目" }, { ...owner, "x-relay-csrf": "bad" })).status).toBe(403);
      const project = (await request("/api/projects", "POST", { name: "合成TLS项目" }, owner)).json();
      const invitation = (await request(`/api/projects/${project.id}/invitations`, "POST", {}, owner)).json();
      const accepted = await request("/api/invitations/accept", "POST", { token: invitation.token, username: "TLS队友", password: "fixture-password-123" });
      expect(accepted.status).toBe(200);
      const teammate = { cookie: accepted.headers["set-cookie"]![0].split(";", 1)[0], "x-relay-csrf": accepted.json().csrf };
      const t = (await request("/api/tasks", "POST", { ...taskInput, projectId: project.id }, owner)).json();
      const version = (await request(`/api/tasks/${t.id}/manual-version`, "POST", { content: "# TLS 合成稿\n正文" }, owner)).json();
      const adoption = await request(`/api/tasks/${t.id}/adopt`, "POST", { versionId: version.id, expectedAdoptedVersionId: null }, owner);
      expect(adoption.status, adoption.body.toString()).toBe(200);
      const exported = await request(`/api/tasks/${t.id}/export`, "POST", {}, owner); expect(exported.status).toBe(200); expect(exported.json().path).toBeUndefined();
      const downloadUrl = exported.json().downloadUrl;
      const first = await request(downloadUrl, "GET", undefined, owner), second = await request(downloadUrl, "GET", undefined, teammate);
      expect(first.status).toBe(200); expect(second.status).toBe(200); expect(first.body.equals(second.body)).toBe(true); expect(first.body.readUInt32LE()).toBe(0x04034b50);
      expect(first.headers["strict-transport-security"]).toContain("max-age");
      expect((await request(downloadUrl)).status).toBe(401);
      expect((await request(downloadUrl, "GET", undefined, { ...teammate, origin: "https://hostile.invalid" })).status).toBe(403);
      const ticket = (await request("/api/devices/pairings", "POST", {}, owner)).json(), deviceToken = randomBytes(32).toString("hex");
      const claim = await request("/executor/v1/claim", "POST", { pairingToken: ticket.pairingToken, deviceToken, name: "TLS模拟设备", platform: "win32", arch: "x64", clientVersion: "0.1.0", protocolVersion: 1 }, { origin: "" });
      expect(claim.status).toBe(200);
      const device = claim.json(); expect((await request(`/api/devices/${device.deviceId}/approve`, "POST", { code: device.confirmationCode }, owner)).status).toBe(200);
      expect((await request(`/executor/v1/devices/${device.deviceId}/heartbeat`, "POST", { sequence: 1 }, { origin: "", authorization: `Bearer ${deviceToken}` })).status).toBe(200);
      const registered = await request(`/executor/v1/devices/${device.deviceId}/connections`, "POST", { localConnectionId: randomUUID(), agent: "codex", name: "TLS备份设备 Codex" }, { origin: "", authorization: `Bearer ${deviceToken}` });
      expect(registered.status, registered.body.toString()).toBe(200);
      const connection = registered.json();
      const stream = new Promise<{ headers: import("node:http").IncomingHttpHeaders; ended: Promise<void> }>((resolve, reject) => {
        const req = tlsRequest({ hostname: "127.0.0.1", port: tlsPort, path: `/api/projects/${project.id}/events`, ca: cert, headers: teammate }, res => {
          const ended = new Promise<void>(resolve => { res.resume(); res.on("end", resolve); });
          resolve({ headers: res.headers, ended });
        }); req.on("error", reject); req.end();
      });
      const eventTimer = setInterval(() => engine.bus.emit("project-event", { projectId: project.id }), 10);
      const deadline = setTimeout(() => proxy.closeAllConnections(), 5000);
      const openStream = await stream; clearInterval(eventTimer); clearTimeout(deadline);
      expect(openStream.headers["content-type"]).toBe("text/event-stream");
      expect(openStream.headers["strict-transport-security"]).toContain("max-age");
      const memberId = accepted.json().user.id;
      expect((await request(`/api/projects/${project.id}/members/${memberId}/remove`, "POST", {}, owner)).status).toBe(200);
      await openStream.ended;
      expect((await request(downloadUrl, "GET", undefined, teammate)).status).toBe(404);
      expect((await request(`/api/projects/${project.id}/events`, "GET", undefined, teammate)).status).toBe(404);
      expect((await request(`/api/tasks/${t.id}/manual-version`, "POST", { content: "撤权后不得写入" }, teammate)).status).toBe(404);
      expect(engine.store.all("run")).toEqual([]);
      const pendingPairing = (await request("/api/devices/pairings", "POST", {}, owner)).json();
      const sourceExport = engine.store.get<ExportManifest>("export", exported.json().exportId);
      expect(sourceExport.files).toBeDefined();
      const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
      const originalFiles = await Promise.all(sourceExport.files!.map(async file => ({ path: file.path, hash: sha(await readFile(join(sourceExport.path, file.path))) })));
      expect(originalFiles).toEqual(sourceExport.files);
      expect(sha(await readFile(join(sourceRoot, "artifacts", version.id, "document.md")))).toBe(version.files[0].hash);

      // Every writer and listener is closed before the offline backup utility.
      await app.close(); await engine.shutdown(); serviceStopped = true;
      proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve()));
      expect(app.server.listening).toBe(false); expect(proxy.listening).toBe(false);
      await backup(sourceRoot, backupRoot); await restore(backupRoot, recoveredRoot);
      const backupManifest = JSON.parse(await readFile(join(backupRoot, "manifest.json"), "utf8")) as { files: { path: string; hash: string }[] };
      for (const file of backupManifest.files.filter(file => file.path.startsWith("artifacts/") || file.path.startsWith("exports/"))) {
        expect(sha(await readFile(join(recoveredRoot, file.path)))).toBe(file.hash);
      }
      expect(sha(await readFile(join(recoveredRoot, "artifacts", version.id, "document.md")))).toBe(version.files[0].hash);

      // A new HTTPS listener and friends Engine use only the recovered copy.
      proxy = createTlsServer({ cert, key }, serveEdge);
      await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
      tlsPort = (proxy.address() as AddressInfo).port; publicOrigin = `https://127.0.0.1:${tlsPort}`;
      assertServiceDataDirectory(profileFor(publicOrigin), { RELAY_DATA_DIR: recoveredRoot });
      engine = new Engine(recoveredRoot, noHostRuntime, true, "friends"); serviceStopped = false;
      app = await createApp(engine, 0, undefined, undefined, profileFor(publicOrigin));
      const recoveredOrigin = await app.listen({ host: "127.0.0.1", port: 0 }); backendPort = Number(new URL(recoveredOrigin).port);
      expect(engine.store.all("session")).toEqual([]); expect(engine.store.all("run")).toEqual([]);
      expect(engine.store.get<any>("agent_connection", connection.connectionId)).toMatchObject({ state: "disabled", health: "unchecked", deviceId: device.deviceId });
      expect(engine.store.get<any>("agent_connection", connection.connectionId).deviceGrant).toBeUndefined();
      expect((await request("/api/session", "GET", undefined, owner)).status).toBe(401);
      expect((await request(downloadUrl, "GET", undefined, owner)).status).toBe(401);
      expect((await request(`/executor/v1/devices/${device.deviceId}`, "GET", undefined, { origin: "", authorization: `Bearer ${deviceToken}` })).status).toBe(401);
      expect((await request("/executor/v1/claim", "POST", { pairingToken: pendingPairing.pairingToken, deviceToken: randomBytes(32).toString("hex"), name: "不得复活旧配对", platform: "win32", arch: "x64", clientVersion: "0.1.0", protocolVersion: 1 }, { origin: "" })).status).toBe(403);
      const newLogin = await request("/api/login", "POST", { username: "TLS主人", password: "fixture-password-123" });
      expect(newLogin.status).toBe(200); expect(newLogin.headers["set-cookie"]![0]).toContain("Secure");
      const recoveredOwner = { cookie: newLogin.headers["set-cookie"]![0].split(";", 1)[0], "x-relay-csrf": newLogin.json().csrf };
      expect(recoveredOwner.cookie).not.toBe(owner.cookie);
      const recoveredTask = (await request(`/api/tasks/${t.id}`, "GET", undefined, recoveredOwner)).json();
      expect(recoveredTask.task.id).toBe(t.id); expect(recoveredTask.task.adoptedVersionId).toBe(version.id);
      expect(recoveredTask.versions).toEqual([version]);
      const recoveredExport = engine.store.get<ExportManifest>("export", sourceExport.id);
      expect(recoveredExport).toMatchObject({ id: sourceExport.id, versionId: version.id, available: true });
      expect(recoveredExport.path).not.toBe(sourceExport.path);
      expect(relative(recoveredRoot, recoveredExport.path)).toMatch(/^exports[/\\]/);
      for (const file of originalFiles) expect(sha(await readFile(join(recoveredExport.path, file.path)))).toBe(file.hash);
      const recoveredDownload = await request(downloadUrl, "GET", undefined, recoveredOwner);
      expect(recoveredDownload.status, recoveredDownload.body.toString()).toBe(200);
      expect(sha(recoveredDownload.body)).toBe(sha(first.body));
      const recoveredDevices = (await request("/api/devices", "GET", undefined, recoveredOwner)).json();
      expect(recoveredDevices).toMatchObject([{ id: device.deviceId, state: "revoked", online: false, executionAuthorized: false }]);
      expect(engine.store.all("run")).toEqual([]); expect(hostCalls).toBe(0);
    } finally {
      if (!serviceStopped) { await app.close(); await engine.shutdown(); }
      proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await rm(root, { recursive: true, force: true });
    }
  });
});
