import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../apps/server/src/app.js";
import { Auth } from "../apps/server/src/auth.js";
import { Social } from "../apps/server/src/social.js";
import { Collab } from "../apps/server/src/collab.js";
import { id } from "../apps/server/src/store.js";
import { createMockHostEngine } from "./mock-host-engine.js";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tongzhou-social-project-http-")),
    engine = createMockHostEngine(root),
    auth = new Auth(engine.store),
    a = auth.bootstrap(
      auth.prepareBootstrap()!,
      "负责人",
      "isolated-test-password",
    ),
    users = ["受邀成员", "其他成员"].map((username) => {
      const user = auth.registerInvited(username, "isolated-test-password");
      return { user: auth.publicUser(user), ...auth.createSession(user.id) };
    }),
    [b, c] = users,
    social = new Social(engine.store, auth),
    collab = new Collab(engine, auth),
    project = collab.createProject(a.user.id, {
      name: "权限完整流程",
      visibility: "shared",
    });
  const request = social.createFriendRequest(a.user.id, {
    targetUserId: b.user.id,
    clientId: id(),
  });
  social.decideFriendRequest(request.id, b.user.id, "accept");
  const app = await createApp(engine, 4317);
  const call = (
    url: string,
    who: { token: string; csrf: string } = a,
    payload?: Record<string, unknown>,
    csrf = true,
  ) =>
    app.inject({
      url,
      method: payload === undefined ? "GET" : "POST",
      headers: {
        host: "127.0.0.1:4317",
        origin: "http://127.0.0.1:4317",
        cookie: `relay_session=${who.token}`,
        ...(csrf ? { "x-relay-csrf": who.csrf } : {}),
      },
      payload,
    });
  return {
    engine,
    auth,
    social,
    collab,
    app,
    a,
    b,
    c,
    project,
    call,
    close: async () => {
      await app.close();
      await engine.shutdown();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("项目站内邀请与AI授权的完整HTTP边界", () => {
  it("入项目前可以处理本人邀请，鉴权/CSRF/对象绑定仍生效；重复接受不重复入项", async () => {
    const f = await fixture();
    try {
      const invite = await f.call(
        `/api/projects/${f.project.id}/user-invitations`,
        f.a,
        { targetUserId: f.b.user.id, clientId: id() },
      );
      expect(invite.statusCode).toBe(200);
      const url = `/api/social/project-invitations/${invite.json().id}/accept`;
      expect(
        (await f.call(`/api/projects/${f.project.id}/members`, f.b)).statusCode,
      ).toBe(404);
      expect((await f.call(url, f.c, {})).statusCode).toBe(404);
      expect((await f.call(url, f.b, {}, false)).statusCode).toBe(403);
      expect(f.collab.isMember(f.project.id, f.b.user.id)).toBe(false);
      const accepted = await f.call(url, f.b, {});
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json().state).toBe("accepted");
      expect((await f.call(url, f.b, {})).json()).toEqual(accepted.json());
      expect(
        f.engine.store
          .all<any>("membership")
          .filter((m) => m.projectId === f.project.id),
      ).toHaveLength(1);
      expect(
        (await f.call(`/api/projects/${f.project.id}/members`, f.b)).statusCode,
      ).toBe(200);
      expect(f.engine.store.all("execution_request")).toHaveLength(0);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it("社交成员可聊天；所有旧新AI入口需要单独授权，撤回及退出重入不能复用旧授权", async () => {
    const f = await fixture();
    try {
      const invite = (
        await f.call(`/api/projects/${f.project.id}/user-invitations`, f.a, {
          targetUserId: f.b.user.id,
          clientId: id(),
        })
      ).json();
      expect(
        (
          await f.call(
            `/api/social/project-invitations/${invite.id}/accept`,
            f.b,
            {},
          )
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await f.call(`/api/projects/${f.project.id}/messages`, f.b, {
            clientId: id(),
            text: "成员可以普通聊天",
          })
        ).statusCode,
      ).toBe(200);
      const taskInput = {
          projectId: f.project.id,
          title: "既有文稿",
          goal: "写合成稿",
          criteria: "完整",
          kind: "document",
          developer: "codex",
          reviewer: "hermes",
        },
        task = (await f.call("/api/tasks", f.a, taskInput)).json(),
        start = { requestId: id(), role: "develop" },
        question = {
          clientId: id(),
          question: "成员提问",
          targets: [{ connectionId: "local-codex", model: "mock" }],
        };
      expect(task.id).toBeTypeOf("string");
      const blocked: [string, Record<string, unknown>][] = [
        ["/api/tasks", taskInput],
        [`/api/tasks/${task.id}/preview`, start],
        [`/api/tasks/${task.id}/requests`, start],
        [`/api/tasks/${task.id}/runs`, start],
        [`/api/projects/${f.project.id}/questions/preview`, question],
        [`/api/projects/${f.project.id}/questions`, question],
        [
          `/api/projects/${f.project.id}/shared-mention`,
          { clientId: id(), text: "@AI 提问", connectionIds: ["local-codex"] },
        ],
        [
          `/api/projects/${f.project.id}/work-conversations`,
          { clientId: id() },
        ],
      ];
      for (const [url, payload] of blocked)
        expect((await f.call(url, f.b, payload)).statusCode, url).toBe(403);
      expect(f.engine.store.all("execution_request")).toHaveLength(0);
      expect(f.engine.store.all("run")).toHaveLength(0);
      const accessUrl = `/api/projects/${f.project.id}/work-access`;
      expect((await f.call(accessUrl, f.b)).json().canWrite).toBe(false);
      expect(
        (
          await f.call(accessUrl, f.b, {
            revision: 0,
            writerIds: [f.b.user.id],
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await f.call(accessUrl, f.a, {
            revision: 0,
            writerIds: [f.b.user.id],
          })
        ).statusCode,
      ).toBe(200);
      expect((await f.call(accessUrl, f.b)).json().canWrite).toBe(true);
      expect(
        (
          await f.call("/api/tasks", f.b, {
            ...taskInput,
            title: "授权后可准备AI任务",
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await f.call(accessUrl, f.a, { revision: 1, writerIds: [] }))
          .statusCode,
      ).toBe(200);
      expect((await f.call("/api/tasks", f.b, taskInput)).statusCode).toBe(403);
      expect(
        (
          await f.call(accessUrl, f.a, {
            revision: 2,
            writerIds: [f.b.user.id],
          })
        ).statusCode,
      ).toBe(200);
      const priorMembership = f.engine.store
        .all<any>("membership")
        .find((m) => m.projectId === f.project.id && m.userId === f.b.user.id)!;
      expect(
        (
          await f.call(
            `/api/projects/${f.project.id}/members/${f.b.user.id}/remove`,
            f.b,
            {},
          )
        ).statusCode,
      ).toBe(200);
      const reentry = (
        await f.call(`/api/projects/${f.project.id}/user-invitations`, f.a, {
          targetUserId: f.b.user.id,
          clientId: id(),
        })
      ).json();
      expect(
        (
          await f.call(
            `/api/social/project-invitations/${reentry.id}/accept`,
            f.b,
            {},
          )
        ).statusCode,
      ).toBe(200);
      const newMembership = f.engine.store
        .all<any>("membership")
        .find((m) => m.projectId === f.project.id && m.userId === f.b.user.id)!;
      expect(newMembership.id).not.toBe(priorMembership.id);
      expect((await f.call(accessUrl, f.b)).json().canWrite).toBe(false);
      expect((await f.call("/api/tasks", f.b, taskInput)).statusCode).toBe(403);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});
