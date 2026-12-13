import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import {
  createServer as createTlsServer,
  request as tlsRequest,
} from "node:https";
import { request as httpRequest } from "node:http";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
  ClientRequest,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";
import { Engine } from "../apps/server/src/engine.js";
import { createApp } from "../apps/server/src/app.js";
import {
  assertServiceDataDirectory,
  readServiceProfile,
} from "../apps/server/src/service-profile.js";

// This is three independent HTTP clients against a local HTTPS proxy, never
// cloud, VM/browser, native Agent or model acceptance. Only this fixture's
// allowance changes for repeated Windows NTFS ACL audits; production deadlines
// and the real 15-second SSE heartbeat are left intact.
const fixtureBudget = process.platform === "win32" ? 120_000 : 30_000;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Client = { userId: string; headers: Record<string, string> };
type Response = {
  status: number;
  bytes: Buffer;
  headers: IncomingHttpHeaders;
  tlsAuthorized: boolean;
  json: () => any;
};

async function stage<T>(name: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const detail =
      error instanceof Error &&
      /^TZ_HTTP_STATUS_[A-Za-z0-9_:/.-]+$/.test(error.message)
        ? `:${error.message}`
        : "";
    throw Error(`TZ_LOCAL_TLS_SOCIAL_${name}${detail}`);
  } // No cookies, passwords, invitation tokens or raw responses in failure logs.
}

async function bounded<T>(promise: Promise<T>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture() {
  const root = await mkdtemp(
    join(tmpdir(), "tongzhou-social-tls-three-clients-"),
  );
  let failedSetupCleanup = () => rm(root, { recursive: true, force: true });
  try {
    const certFile = join(root, "localhost-cert.pem"),
      keyFile = join(root, "localhost-key.pem");
    const configFile = join(root, "localhost-openssl.cnf");
    await writeFile(
      configFile,
      "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n",
    );
    await promisify(execFile)("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-days",
      "1",
      "-config",
      configFile,
    ]);
    const [cert, key] = await Promise.all([
      readFile(certFile),
      readFile(keyFile),
    ]);
    let backendPort = 0,
      origin = "",
      hostCalls = 0,
      verifiedTlsResponses = 0;
    const upstreamRequests = new Set<ClientRequest>(),
      eventRequests = new Set<ClientRequest>();
    const serveEdge = (req: IncomingMessage, res: ServerResponse) => {
      const headers: OutgoingHttpHeaders = {
        ...req.headers,
        host: new URL(origin).host,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "127.0.0.1",
      };
      delete headers["x-forwarded-host"];
      delete headers.forwarded;
      const upstream = httpRequest(
        {
          hostname: "127.0.0.1",
          port: backendPort,
          path: req.url,
          method: req.method,
          headers,
        },
        (incoming) => {
          res.writeHead(incoming.statusCode!, incoming.headers);
          incoming.pipe(res);
        },
      );
      upstreamRequests.add(upstream);
      upstream.on("close", () => upstreamRequests.delete(upstream));
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
      req.on("close", () => {
        if (req.aborted) upstream.destroy();
      });
      res.on("close", () => upstream.destroy());
    };
    const proxy = createTlsServer({ cert, key }, serveEdge);
    const closeEdge = async () => {
      for (const req of eventRequests) req.destroy();
      for (const req of upstreamRequests) req.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    };
    failedSetupCleanup = async () => {
      await closeEdge();
      await rm(root, { recursive: true, force: true });
    };
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const tlsPort = (proxy.address() as AddressInfo).port;
    origin = `https://127.0.0.1:${tlsPort}`;
    const profile = readServiceProfile({
      RELAY_SERVICE_MODE: "friends",
      RELAY_PUBLIC_ORIGIN: origin,
      RELAY_TRUSTED_PROXY_IPS: "127.0.0.1,::1",
    });
    const dataRoot = join(root, "private-data");
    assertServiceDataDirectory(profile, { RELAY_DATA_DIR: dataRoot });
    const engine = new Engine(
      dataRoot,
      () => {
        hostCalls++;
        throw Error("TLS 社交测试禁止启动主机 Agent 或模型");
      },
      true,
      "friends",
    );
    failedSetupCleanup = async () => {
      await engine.shutdown();
      await closeEdge();
      await rm(root, { recursive: true, force: true });
    };
    // createApp prints its first-run token for interactive installations. Suppress
    // that one fixture setup log; bootstrap itself still uses the public HTTPS API.
    const silentSetup = vi.spyOn(console, "log").mockImplementation(() => {});
    let app: Awaited<ReturnType<typeof createApp>>;
    try {
      app = await createApp(
        engine,
        0,
        "tls-social-bootstrap-token-20261006",
        undefined,
        profile,
      );
    } finally {
      silentSetup.mockRestore();
    }
    const close = async () => {
      for (const req of eventRequests) req.destroy();
      for (const req of upstreamRequests) req.destroy();
      proxy.closeAllConnections();
      await app.close();
      await engine.shutdown();
      await closeEdge();
      await rm(root, { recursive: true, force: true });
    };
    failedSetupCleanup = close;
    const backendOrigin = await app.listen({ host: "127.0.0.1", port: 0 });
    backendPort = Number(new URL(backendOrigin).port);
    const request = (
      path: string,
      who?: Client,
      body?: unknown,
      extra: Record<string, string> = {},
    ) =>
      new Promise<Response>((resolve, reject) => {
        const bytes = Buffer.isBuffer(body)
          ? body
          : body === undefined
            ? undefined
            : Buffer.from(JSON.stringify(body));
        const headers: OutgoingHttpHeaders = {
          origin,
          ...(who?.headers ?? {}),
          ...(bytes
            ? {
                "content-type": "application/json",
                "content-length": String(bytes.length),
              }
            : {}),
          ...extra,
        };
        const req = tlsRequest(
          {
            hostname: "127.0.0.1",
            port: tlsPort,
            path,
            method: body === undefined ? "GET" : "POST",
            ca: cert,
            agent: false,
            headers,
          },
          (res) => {
            const tlsAuthorized = (res.socket as TLSSocket).authorized === true;
            if (tlsAuthorized) verifiedTlsResponses++;
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            res.on("error", reject);
            res.on("end", () => {
              const responseBytes = Buffer.concat(chunks);
              resolve({
                status: res.statusCode!,
                bytes: responseBytes,
                headers: res.headers,
                tlsAuthorized,
                json: () => JSON.parse(responseBytes.toString("utf8")),
              });
            });
          },
        );
        req.setTimeout(15_000, () =>
          req.destroy(Error("TLS fixture request timed out")),
        );
        req.on("error", reject);
        req.end(bytes);
      });
    const call = async (
      path: string,
      who?: Client,
      body?: unknown,
      expected = 200,
      extra: Record<string, string> = {},
    ) => {
      const response = await request(path, who, body, extra);
      expect(response.tlsAuthorized).toBe(true);
      if (response.status !== expected) {
        const safeRoute = path
          .split("?", 1)[0]!
          .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, ":id")
          .replace(/\/profiles\/[^/]+/, "/profiles/:id");
        throw Error(
          `TZ_HTTP_STATUS_${response.status}_EXPECTED_${expected}_${safeRoute}`,
        );
      }
      expect(response.headers["strict-transport-security"]).toContain(
        "max-age",
      );
      return response;
    };
    const session = (response: Response): Client => {
      const cookie = response.headers["set-cookie"]?.[0];
      expect(cookie).toBeTypeOf("string");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      const data = response.json();
      return {
        userId: data.user.id,
        headers: {
          cookie: cookie!.split(";", 1)[0]!,
          "x-relay-csrf": data.csrf,
        },
      };
    };
    const friend = async (from: Client, to: Client) => {
      const profile = (await call("/api/social/profile", to)).json();
      const exact = (
        await call(`/api/social/profiles/${profile.tongzhouId}`, from)
      ).json();
      expect(exact.userId).toBe(to.userId);
      const created = (
        await call("/api/social/friend-requests", from, {
          targetUserId: exact.userId,
          clientId: randomUUID(),
        })
      ).json();
      await call(`/api/social/friend-requests/${created.id}/accept`, to, {});
    };
    const upload = async (
      conversationId: string,
      who: Client,
      name: string,
      bytes: Buffer,
      mime: string,
    ) => {
      const boundary = `tz-${randomUUID()}`;
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`,
        ),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return (
        await call(
          `/api/social/conversations/${conversationId}/attachments`,
          who,
          body,
          200,
          { "content-type": `multipart/form-data; boundary=${boundary}` },
        )
      ).json();
    };
    const stream = (who: Client) =>
      new Promise<{
        headers: IncomingHttpHeaders;
        ended: Promise<void>;
        bytes: () => string;
        destroy: () => void;
      }>((resolve, reject) => {
        const req = tlsRequest(
          {
            hostname: "127.0.0.1",
            port: tlsPort,
            path: "/api/social/events",
            ca: cert,
            agent: false,
            headers: { origin, ...who.headers },
          },
          (res) => {
            if (
              (res.socket as TLSSocket).authorized !== true ||
              res.statusCode !== 200
            ) {
              res.resume();
              reject(
                Error(
                  "Social SSE did not establish an authenticated TLS stream",
                ),
              );
              return;
            }
            const chunks: Buffer[] = [];
            const ended = new Promise<void>((done, fail) => {
              res.on("end", done);
              res.on("error", fail);
            });
            // Register rejection handling immediately while the test proceeds to logout.
            ended.catch(() => {});
            res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            resolve({
              headers: res.headers,
              ended,
              bytes: () => Buffer.concat(chunks).toString("utf8"),
              destroy: () => req.destroy(),
            });
          },
        );
        eventRequests.add(req);
        req.on("close", () => eventRequests.delete(req));
        req.on("error", reject);
        req.end();
      });
    return {
      root,
      engine,
      app,
      proxy,
      call,
      session,
      friend,
      upload,
      stream,
      hostCalls: () => hostCalls,
      verifiedTlsResponses: () => verifiedTlsResponses,
      close,
    };
  } catch (error) {
    await failedSetupCleanup();
    throw error;
  }
}

it(
  "本地真实 HTTPS 三客户端：建号、私聊隔离、群历史与原图/缩略图撤权、站内项目邀请和固定成果包、退出关闭社交事件",
  async () => {
    const f = await stage("SETUP", fixture);
    try {
      const [a, b, c] = await stage("ACCOUNT_INVITATION", async () => {
        const a = f.session(
          await f.call("/api/bootstrap", undefined, {
            token: "tls-social-bootstrap-token-20261006",
            username: "TLS社交甲",
            password: "isolated-tls-social-password",
          }),
        );
        const clients: Client[] = [a];
        for (const username of ["TLS社交乙", "TLS社交丙"]) {
          const invitation = (
            await f.call("/api/account-invitations", a, {
              label: "本地 HTTPS 合成账号",
            })
          ).json();
          expect(
            (
              await f.call("/api/account-invitations/preview", undefined, {
                token: invitation.token,
              })
            ).json().capacityAvailable,
          ).toBe(true);
          clients.push(
            f.session(
              await f.call("/api/account-invitations/accept", undefined, {
                token: invitation.token,
                username,
                password: "isolated-tls-social-password",
              }),
            ),
          );
          await f.call(
            "/api/account-invitations/preview",
            undefined,
            { token: invitation.token },
            404,
          );
        }
        expect(new Set(clients.map((client) => client.userId)).size).toBe(3);
        for (const client of clients) {
          const current = (await f.call("/api/session", client)).json();
          expect(current.user.id).toBe(client.userId);
          expect(current.serviceMode).toBe("friends");
          expect(
            (await f.call("/api/social/conversations", client)).json(),
          ).toEqual([]);
        }
        return clients as [Client, Client, Client];
      });

      const direct = await stage("FRIENDS_AND_PRIVATE_MESSAGES", async () => {
        await f.call(
          "/api/social/friend-requests",
          a,
          { targetUserId: b.userId, clientId: randomUUID() },
          403,
          { "x-relay-csrf": "invalid-fixture-csrf" },
        );
        await f.friend(a, b);
        await f.friend(a, c);
        const direct = (
          await f.call("/api/social/conversations", a, {
            kind: "direct",
            userId: b.userId,
            clientId: randomUUID(),
          })
        ).json();
        const input = {
          clientId: randomUUID(),
          text: "只有甲乙能读的中文私聊",
        };
        const first = (
          await f.call(
            `/api/social/conversations/${direct.id}/messages`,
            a,
            input,
          )
        ).json();
        expect(
          (
            await f.call(
              `/api/social/conversations/${direct.id}/messages`,
              a,
              input,
            )
          ).json().id,
        ).toBe(first.id);
        expect(
          (
            await f.call(`/api/social/conversations/${direct.id}/messages`, b)
          ).json().items,
        ).toMatchObject([{ id: first.id, text: input.text }]);
        for (const suffix of ["", "/messages", "/members"])
          await f.call(
            `/api/social/conversations/${direct.id}${suffix}`,
            c,
            undefined,
            404,
          );
        await f.call(
          `/api/social/conversations/${direct.id}/messages`,
          c,
          { clientId: randomUUID(), text: "禁止第三人发送" },
          404,
        );
        expect((await f.call("/api/social/conversations", c)).json()).toEqual(
          [],
        );
        return direct;
      });

      const group = await stage(
        "GROUP_JOIN_AND_PENDING_ATTACHMENTS",
        async () => {
          const group = (
            await f.call("/api/social/conversations", a, {
              kind: "group",
              title: "本地 HTTPS 三人群",
              inviteeIds: [b.userId],
              clientId: randomUUID(),
            })
          ).json();
          const firstInvitation = (await f.call("/api/social/invitations", b))
            .json()
            .find((item: any) => item.conversationId === group.id);
          await f.call(
            `/api/social/invitations/${firstInvitation.id}/accept`,
            c,
            {},
            404,
          );
          await f.call(
            `/api/social/invitations/${firstInvitation.id}/accept`,
            b,
            {},
          );
          const imageBytes = await sharp({
            create: {
              width: 32,
              height: 24,
              channels: 3,
              background: "#416a87",
            },
          })
            .png()
            .toBuffer();
          const image = await f.upload(
            group.id,
            a,
            "中文 图片.png",
            imageBytes,
            "image/png",
          );
          expect(image.name).toBe("中文 图片.png");
          expect(image.hash).toBe(sha(imageBytes));
          for (const url of [image.downloadUrl, image.thumbnailUrl]) {
            expect(url).toBeTypeOf("string");
            await f.call(url, b, undefined, 404);
            await f.call(url, undefined, undefined, 401);
          }
          const oldMessage = (
            await f.call(`/api/social/conversations/${group.id}/messages`, a, {
              clientId: randomUUID(),
              text: "加入前的图片和历史",
              attachmentIds: [image.id],
            })
          ).json();
          expect(
            (await f.call(image.downloadUrl, b)).bytes.equals(imageBytes),
          ).toBe(true);
          expect(
            await sharp((await f.call(image.thumbnailUrl, b)).bytes).metadata(),
          ).toMatchObject({ format: "webp", width: 32, height: 24 });
          const invitation = (
            await f.call(
              `/api/social/conversations/${group.id}/invitations`,
              a,
              { targetUserId: c.userId, clientId: randomUUID() },
            )
          ).json();
          await f.call(
            `/api/social/conversations/${group.id}`,
            c,
            undefined,
            404,
          );
          await f.call(
            `/api/social/invitations/${invitation.id}/accept`,
            c,
            {},
          );
          expect(
            (
              await f.call(`/api/social/conversations/${group.id}/messages`, c)
            ).json().items,
          ).toEqual([]);
          expect(
            (await f.call(`/api/social/conversations/${group.id}`, c)).json()
              .unread,
          ).toBe(0);
          return { ...group, image, imageBytes, oldMessage };
        },
      );

      await stage("HISTORY_IMAGE_AND_PREVIEW_REVOCATION", async () => {
        const messagesUrl = `/api/social/conversations/${group.id}/messages`;
        for (const url of [group.image.downloadUrl, group.image.thumbnailUrl])
          await f.call(url, c, undefined, 404);
        expect(
          (
            await f.call(`${messagesUrl}?q=${encodeURIComponent("加入前")}`, c)
          ).json().items,
        ).toEqual([]);
        await f.call(
          messagesUrl,
          c,
          {
            clientId: randomUUID(),
            text: "隐藏历史不能被引用",
            replyToId: group.oldMessage.id,
          },
          404,
        );
        const history = (
          await f.call(
            `/api/social/conversations/${group.id}/history-requests`,
            c,
            {},
          )
        ).json();
        await f.call(
          `/api/social/conversations/${group.id}/history-requests/${history.id}/approve`,
          b,
          {},
          404,
        );
        await f.call(
          `/api/social/conversations/${group.id}/history-requests/${history.id}/approve`,
          a,
          {},
        );
        expect((await f.call(messagesUrl, c)).json().items).toMatchObject([
          { id: group.oldMessage.id, attachments: [{ id: group.image.id }] },
        ]);
        expect(
          (await f.call(group.image.downloadUrl, c)).bytes.equals(
            group.imageBytes,
          ),
        ).toBe(true);
        expect(
          await sharp(
            (await f.call(group.image.thumbnailUrl, c)).bytes,
          ).metadata(),
        ).toMatchObject({ format: "webp", width: 32, height: 24 });
        await f.call(
          `/api/social/conversations/${group.id}/members/${c.userId}/history/revoke`,
          a,
          {},
        );
        expect((await f.call(messagesUrl, c)).json().items).toEqual([]);
        expect(
          (
            await f.call(`${messagesUrl}?q=${encodeURIComponent("加入前")}`, c)
          ).json().items,
        ).toEqual([]);
        await f.call(
          messagesUrl,
          c,
          {
            clientId: randomUUID(),
            text: "撤权后隐藏历史不能被引用",
            replyToId: group.oldMessage.id,
          },
          404,
        );
        expect(
          (await f.call(`/api/social/conversations/${group.id}`, c)).json()
            .unread,
        ).toBe(0);
        for (const url of [group.image.downloadUrl, group.image.thumbnailUrl])
          await f.call(url, c, undefined, 404);
        const current = (
          await f.call(messagesUrl, a, {
            clientId: randomUUID(),
            text: "加入后仍可见",
          })
        ).json();
        expect((await f.call(messagesUrl, c)).json().items).toMatchObject([
          { id: current.id },
        ]);
        for (const url of [group.image.downloadUrl, group.image.thumbnailUrl])
          expect((await f.call(url, b)).bytes.length).toBeGreaterThan(0);
        await f.call(`/api/social/conversations/${group.id}/leave`, c, {});
        await f.call(messagesUrl, c, undefined, 404);
        for (const url of [group.image.downloadUrl, group.image.thumbnailUrl])
          await f.call(url, c, undefined, 404);
      });

      await stage("PROJECT_INVITATION_AND_FIXED_PACKAGE", async () => {
        const project = (
          await f.call("/api/projects", a, {
            name: "TLS站内一起工作",
            visibility: "shared",
          })
        ).json();
        const inviteInput = { targetUserId: b.userId, clientId: randomUUID() };
        const invite = (
          await f.call(
            `/api/projects/${project.id}/user-invitations`,
            a,
            inviteInput,
          )
        ).json();
        expect(
          (
            await f.call(
              `/api/projects/${project.id}/user-invitations`,
              a,
              inviteInput,
            )
          ).json().id,
        ).toBe(invite.id);
        await f.call(`/api/projects/${project.id}/members`, b, undefined, 404);
        await f.call(
          `/api/social/project-invitations/${invite.id}/accept`,
          c,
          {},
          404,
        );
        await f.call(
          `/api/social/project-invitations/${invite.id}/accept`,
          b,
          {},
        );
        await f.call(
          `/api/social/project-invitations/${invite.id}/accept`,
          b,
          {},
        );
        const task = (
          await f.call("/api/tasks", a, {
            projectId: project.id,
            title: "合成固定稿",
            goal: "保留中文成果",
            criteria: "准确固定版本",
            kind: "document",
            developer: "codex",
            reviewer: "hermes",
          })
        ).json();
        const content =
          "# 本地 HTTPS 固定成果\n\n这是人工保存的合成文稿，没有调用任何模型。\n";
        const version = (
          await f.call(`/api/tasks/${task.id}/manual-version`, a, { content })
        ).json();
        expect(version.files).toMatchObject([
          { path: "document.md", hash: sha(Buffer.from(content)) },
        ]);
        await f.call(`/api/tasks/${task.id}/adopt`, a, {
          versionId: version.id,
          expectedAdoptedVersionId: null,
        });
        const exported = (
          await f.call(`/api/tasks/${task.id}/export`, a, {})
        ).json();
        expect(exported.path).toBeUndefined();
        expect(exported.exportId).toBeTypeOf("string");
        const first = await f.call(exported.downloadUrl, a),
          second = await f.call(exported.downloadUrl, b);
        expect(first.headers["content-type"]).toContain("application/zip");
        expect(sha(first.bytes)).toBe(sha(second.bytes));
        await f.call(exported.downloadUrl, c, undefined, 404);
        const archive = join(f.root, "fixed-delivery.zip");
        await writeFile(archive, first.bytes);
        const python = process.platform === "win32" ? "python.exe" : "python3";
        const verify = await promisify(execFile)(python, [
          "-I",
          "-B",
          "-X",
          "utf8",
          "-c",
          "import sys,zipfile,json,hashlib\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n m=json.loads(z.read('delivery/file-manifest.json'))\n assert m['versionId']==sys.argv[2] and m['versionHash']==sys.argv[3]\n assert all(hashlib.sha256(z.read(f['path'])).hexdigest()==f['hash'] for f in m['files'])\n assert hashlib.sha256(z.read('document.md')).hexdigest()==sys.argv[4]\n print(json.dumps({'allFileHashesVerified':True,'fileCount':len(m['files'])}))",
          archive,
          version.id,
          version.hash,
          sha(Buffer.from(content)),
        ]);
        expect(JSON.parse(verify.stdout)).toMatchObject({
          allFileHashesVerified: true,
        });
        const card = (
          await f.call(`/api/social/conversations/${direct.id}/messages`, a, {
            clientId: randomUUID(),
            workCard: {
              kind: "version",
              projectId: project.id,
              taskId: task.id,
              versionId: version.id,
              title: "固定成果卡片",
            },
          })
        ).json();
        expect(card.workCard.versionId).toBe(version.id);
        expect(
          (await f.call(`/api/tasks/${task.id}`, b)).json().versions,
        ).toMatchObject([{ id: version.id, hash: version.hash }]);
        // A valid fixed parent distinguishes actual permission rejection from
        // malformed/stale input. Friendship and a social project invitation grant
        // no work-write permission; legacy invite-code behavior is tested elsewhere.
        const draft = {
          content: "成员人工协作稿，没有调用 AI",
          parentId: version.id,
        };
        await f.call(`/api/tasks/${task.id}/manual-version`, b, draft, 403);
        await f.call(
          `/api/tasks/${task.id}/adopt`,
          b,
          { versionId: version.id, expectedAdoptedVersionId: version.id },
          404,
        );
        const workInput = { requestId: randomUUID(), role: "develop" };
        for (const suffix of ["preview", "requests", "runs"])
          await f.call(`/api/tasks/${task.id}/${suffix}`, b, workInput, 403);
        const workAccess = `/api/projects/${project.id}/work-access`;
        expect((await f.call(workAccess, b)).json().canWrite).toBe(false);
        await f.call(workAccess, a, { revision: 0, writerIds: [b.userId] });
        expect((await f.call(workAccess, b)).json().canWrite).toBe(true);
        const manual = (
          await f.call(`/api/tasks/${task.id}/manual-version`, b, draft)
        ).json();
        expect(manual).toMatchObject({
          parentId: version.id,
          authorId: b.userId,
        });
        await f.call(
          `/api/tasks/${task.id}/adopt`,
          b,
          { versionId: manual.id, expectedAdoptedVersionId: version.id },
          404,
        );
        await f.call(workAccess, a, { revision: 1, writerIds: [] });
        expect((await f.call(workAccess, b)).json().canWrite).toBe(false);
        await f.call(
          `/api/tasks/${task.id}/manual-version`,
          b,
          { content: "撤销写许可后的稿不得保存", parentId: manual.id },
          403,
        );
        const fixedTask = (await f.call(`/api/tasks/${task.id}`, a)).json();
        expect(fixedTask.task.adoptedVersionId).toBe(version.id);
        expect(fixedTask.versions).toHaveLength(2);
        expect(sha((await f.call(exported.downloadUrl, b)).bytes)).toBe(
          sha(first.bytes),
        );
        await f.call(
          `/api/projects/${project.id}/members/${b.userId}/remove`,
          a,
          {},
        );
        await f.call(exported.downloadUrl, b, undefined, 404);
        await f.call(`/api/tasks/${task.id}`, b, undefined, 404);
        const messages = (
          await f.call(`/api/social/conversations/${direct.id}/messages`, b)
        ).json().items;
        expect(
          messages.find((item: any) => item.id === card.id).workCard.title,
        ).toBe("工作内容（暂无访问权限）");
        expect(sha((await f.call(exported.downloadUrl, a)).bytes)).toBe(
          sha(first.bytes),
        );
      });

      await stage("SOCIAL_EVENT_LOGOUT", async () => {
        const events = await bounded(f.stream(c), 3000, "SSE did not open");
        expect(events.headers["content-type"]).toBe("text/event-stream");
        expect(events.headers["strict-transport-security"]).toContain(
          "max-age",
        );
        const loggedOut = await f.call("/api/logout", c, {});
        expect(loggedOut.headers["set-cookie"]?.[0]).toContain("Secure");
        await f.call("/api/social/profile", c, undefined, 401);
        await f.call("/api/social/events", c, undefined, 401);
        // Do not emit internal bus events or fake timers. With no intervening
        // activity, the real production heartbeat notices the revoked session.
        await bounded(
          events.ended,
          17_000,
          "Revoked SSE session remained open past its real heartbeat",
        );
        expect(events.bytes()).not.toContain("只有甲乙能读");
        expect(events.bytes()).not.toContain("加入前的图片和历史");
      });
      expect(f.hostCalls()).toBe(0);
      expect(f.engine.store.all("run")).toEqual([]);
      expect(f.engine.store.all("execution_request")).toEqual([]);
      expect(f.verifiedTlsResponses()).toBeGreaterThan(60);
    } finally {
      await f.close();
    }
  },
  fixtureBudget,
);
