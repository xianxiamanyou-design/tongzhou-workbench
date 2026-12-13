import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createMockHostEngine } from "./mock-host-engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Social } from "../apps/server/src/social.js";
import { SocialWork } from "../apps/server/src/social-work.js";
import { SocialAttachments } from "../apps/server/src/social-attachments.js";
import { Connections } from "../apps/server/src/connections.js";
import { WorkConversations } from "../apps/server/src/work-conversations.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { id } from "../apps/server/src/store.js";
function fixture(maxProject = 10) {
  const root = mkdtempSync(join(tmpdir(), "tongzhou-social-work-")),
    engine = createMockHostEngine(root),
    auth = new Auth(engine.store, Date.now, 10000, 20);
  const a = auth.bootstrap(
      auth.prepareBootstrap()!,
      "工作甲",
      "isolated-test-password",
    ).user.id,
    b = auth.registerInvited("工作乙", "isolated-test-password").id,
    c = auth.registerInvited("工作丙", "isolated-test-password").id;
  const collab = new Collab(engine, auth, maxProject),
    social = new Social(engine.store, auth, engine.bus),
    attachments = new SocialAttachments(engine.store, social),
    work = new SocialWork(collab, social, attachments);
  social.attachments = attachments;
  social.workCards = {
    validate: work.card.bind(work),
    view: work.cardView.bind(work),
  };
  const friend = (x: string, y: string) => {
    const r = social.createFriendRequest(x, {
      targetUserId: y,
      clientId: id(),
    });
    social.decideFriendRequest(r.id, y, "accept");
  };
  return {
    root,
    engine,
    auth,
    collab,
    social,
    attachments,
    work,
    a,
    b,
    c,
    friend,
    close: async () => {
      await engine.shutdown();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
describe("从聊天到项目的明确预览与确认", () => {
  it("撤回社交成员AI授权会取消旧任务的待执行请求，并向合成在途控制器请求停止", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const project = f.collab.createProject(f.a, {
          name: "旧任务撤权",
          visibility: "shared",
        }),
        invite = f.work.invite(project.id, f.a, {
          targetUserId: f.b,
          clientId: id(),
        });
      f.work.decide(invite.id, f.b, "accept");
      const connections = new Connections(f.engine, f.collab),
        work = new WorkConversations(f.collab, connections),
        connectionId = "agent-connection-codex";
      await connections.check(connectionId, f.a);
      await connections.update(connectionId, f.a, { projectIds: [project.id] });
      await work.updateAccess(project.id, f.a, {
        revision: 0,
        writerIds: [f.b],
      });
      const task = f.engine.createTask(
          {
            title: "已有文稿任务",
            goal: "合成资料",
            criteria: "正确",
            kind: "document",
            developer: "codex",
            reviewer: "hermes",
          },
          project.id,
          f.a,
        ),
        request = f.collab.createRequest(task.id, f.b, {
          requestId: id(),
          role: "develop",
          connectionId,
          model: "simulated-a",
        }),
        ownerRequest = f.collab.createRequest(task.id, f.a, {
          requestId: id(),
          role: "develop",
          connectionId,
          model: "simulated-a",
        }),
        run = {
          id: id(),
          taskId: task.id,
          state: "running",
          requestedById: f.b,
          confirmedById: f.a,
        };
      expect(task.workConversationId).toBeUndefined();
      expect(request.state).toBe("pending");
      expect(f.engine.store.all("run")).toHaveLength(0);
      // Synthetic controller proves dispatch only; no runtime start or model call occurs.
      f.engine.store.put("run", run);
      f.engine.active = { runId: run.id, runtime: new MockRuntime() };
      const stop = vi
        .spyOn(f.engine, "stop")
        .mockImplementation(async (key) => {
          f.engine.active = undefined;
          f.engine.store.put("run", {
            ...f.engine.store.get<any>("run", key),
            state: "stopped",
          });
        });
      await work.updateAccess(project.id, f.a, { revision: 1, writerIds: [] });
      expect(
        f.engine.store.get<any>("execution_request", request.id).state,
      ).toBe("cancelled");
      expect(
        f.engine.store.get<any>("execution_request", ownerRequest.id).state,
      ).toBe("pending");
      expect(stop).toHaveBeenCalledExactlyOnceWith(run.id);
      expect(f.engine.store.get<any>("run", run.id).publicationRevoked).toBe(
        true,
      );
      expect(
        f.engine.publishAllowed!(f.engine.store.get<any>("run", run.id)),
      ).toBe(false);
      expect(() => f.collab.confirmRequest(request.id, f.a)).toThrow();
      expect(f.engine.store.all("version")).toHaveLength(0);
      stop.mockRestore();
    } finally {
      await f.close();
    }
  });
  it("关闭预览零项目零邀请零AI；别人不能确认，重复及并发确认只有一份", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const before = f.engine.store.all("project").length,
        p = await f.work.preview(f.a, {
          mode: "new",
          name: "一起写稿",
          userIds: [f.b],
          shareCard: false,
        });
      expect(f.engine.store.all("project")).toHaveLength(before);
      expect(f.engine.store.all("project_user_invitation")).toHaveLength(0);
      expect(f.engine.store.all("run")).toHaveLength(0);
      await expect(
        f.work.confirm(f.c, p.id, { confirmed: true }),
      ).rejects.toThrow();
      const [one, two] = await Promise.all([
        f.work.confirm(f.a, p.id, { confirmed: true }),
        f.work.confirm(f.a, p.id, { confirmed: true }),
      ]);
      expect(one.project.id).toBe(two.project.id);
      expect(f.engine.store.all("project")).toHaveLength(before + 1);
      expect(f.engine.store.all("project_user_invitation")).toHaveLength(1);
      expect(f.engine.store.all("run")).toHaveLength(0);
      expect(f.collab.isMember(one.project.id, f.b)).toBe(false);
      f.work.decide(one.invitations[0].id, f.b, "accept");
      expect(f.collab.isMember(one.project.id, f.b)).toBe(true);
      expect(f.collab.isMember(one.project.id, f.c)).toBe(false);
    } finally {
      await f.close();
    }
  });
  it("仅负责人邀请自己的好友；私人项目必须明确共享且旧预览会失效", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const project = f.collab.createProject(f.a, {
        name: "私人工程",
        visibility: "private",
      });
      await expect(
        f.work.preview(f.a, {
          mode: "existing",
          projectId: project.id,
          userIds: [f.c],
        }),
      ).rejects.toThrow("好友");
      await expect(
        f.work.preview(f.b, {
          mode: "existing",
          projectId: project.id,
          userIds: [],
        }),
      ).rejects.toThrow();
      expect(() =>
        f.work.invite(project.id, f.a, { targetUserId: f.b, clientId: id() }),
      ).toThrow("预览");
      const p = await f.work.preview(f.a, {
        mode: "existing",
        projectId: project.id,
        userIds: [f.b],
        shareCard: false,
      });
      expect(p.privateProject).toBe(true);
      expect(p.disclosure).toContain("全部");
      expect(f.engine.store.get<any>("project", project.id).visibility).toBe(
        "private",
      );
      const result = await f.work.confirm(f.a, p.id, { confirmed: true });
      expect(result.project.visibility).toBe("shared");
      expect(f.collab.isMember(project.id, f.b)).toBe(false);
      f.work.decide(result.invitations[0].id, f.b, "accept");
      expect(f.collab.isMember(project.id, f.b)).toBe(true);
      const p2 = await f.work.preview(f.a, {
        mode: "existing",
        projectId: project.id,
        userIds: [],
        shareCard: false,
      });
      f.engine.store.put("project", {
        ...result.project,
        visibility: "private",
      });
      await expect(
        f.work.confirm(f.a, p2.id, { confirmed: true }),
      ).rejects.toThrow("改变");
    } finally {
      await f.close();
    }
  });
  it("满员接受竞争不超限，撤销后不复活且第三人不能代接受", async () => {
    const f = fixture(2);
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const project = f.collab.createProject(f.a, {
          name: "容量测试",
          visibility: "shared",
        }),
        x = f.work.invite(project.id, f.a, {
          targetUserId: f.b,
          clientId: id(),
        }),
        y = f.work.invite(project.id, f.a, {
          targetUserId: f.c,
          clientId: id(),
        });
      expect(() => f.work.decide(x.id, f.c, "accept")).toThrow();
      f.work.decide(x.id, f.b, "accept");
      expect(() => f.work.decide(y.id, f.c, "accept")).toThrow("已满");
      expect(f.collab.members(project.id, f.a)).toHaveLength(2);
      f.work.decide(y.id, f.a, "cancel");
      expect(() => f.work.decide(y.id, f.c, "accept")).toThrow("处理");
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("历史撤权后旧预览不能复制聊天正文，已经明确转存的固定资料保留", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const group = f.social.createConversation(f.a, {
          kind: "group",
          title: "前期资料群",
          inviteeIds: [],
          clientId: id(),
        }).id,
        old = f.social.sendMessage(group, f.a, {
          text: "以前的约定",
          clientId: id(),
        }),
        invite = f.social.invite(group, f.a, {
          targetUserId: f.b,
          clientId: id(),
        });
      f.social.decideInvitation(invite.id, f.b, "accept");
      expect(() => f.social.message(old.id, f.b)).toThrow();
      f.social.setHistory(group, f.a, f.b, true);
      const valid = await f.work.preview(f.b, {
        mode: "new",
        name: "明确转存",
        userIds: [],
        conversationId: group,
        messageIds: [old.id],
        shareCard: false,
      });
      const transferred = await f.work.confirm(f.b, valid.id, {
        confirmed: true,
      });
      expect(transferred.source?.content).toContain("以前的约定");
      const p = await f.work.preview(f.b, {
        mode: "new",
        name: "过期授权",
        userIds: [],
        conversationId: group,
        messageIds: [old.id],
        shareCard: false,
      });
      f.social.setHistory(group, f.a, f.b, false);
      const before = f.engine.store.all("project").length;
      await expect(
        f.work.confirm(f.b, p.id, { confirmed: true }),
      ).rejects.toThrow();
      expect(f.engine.store.all("project")).toHaveLength(before);
      expect(
        f.engine.store.get<any>("source", transferred.source!.id).content,
      ).toContain("以前的约定");
    } finally {
      await f.close();
    }
  });
  it("停用历史作者后群主仍可预览确认原署名和原文，第三人无权且停用账号仍不能登录或读名片", async () => {
    const f = fixture();
    try {
      const projectsBefore = f.engine.store.all("project").length,
        sourcesBefore = f.engine.store.all("source").length;
      f.friend(f.a, f.b);
      const group = f.social.createConversation(f.a, {
          kind: "group",
          title: "停用作者的旧约定",
          inviteeIds: [],
          clientId: id(),
        }).id,
        invite = f.social.invite(group, f.a, {
          targetUserId: f.b,
          clientId: id(),
        });
      f.social.decideInvitation(invite.id, f.b, "accept");
      f.social.updateProfile(f.b, { nickname: "原署名乙" });
      const old = f.social.sendMessage(group, f.b, {
          text: "旧约定正文保持原样。\n第二行仍属于原作者。",
          clientId: id(),
        }),
        input = {
          mode: "new",
          name: "停用后的明确转存",
          userIds: [],
          conversationId: group,
          messageIds: [old.id],
          shareCard: false,
        },
        beforeDisabled = await f.work.preview(f.a, input),
        expectedContent = `### 原署名乙 · ${old.createdAt}\n\n${old.text}`;
      expect(beforeDisabled.source?.content).toBe(expectedContent);
      // Only this synthetic author is disabled; no real account or runtime is used.
      f.engine.store.put("user", {
        ...f.engine.store.get<any>("user", f.b),
        disabledAt: new Date().toISOString(),
      });
      expect(f.social.message(old.id, f.a)).toMatchObject({
        authorId: f.b,
        text: old.text,
      });
      expect(f.social.messages(group, f.a).items.find((m) => m.id === old.id))
        .toMatchObject({ author: { nickname: "原署名乙" }, text: old.text });
      expect(() => f.social.message(old.id, f.c)).toThrow("无权访问");
      await expect(f.work.preview(f.c, input)).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(
        f.work.confirm(f.c, beforeDisabled.id, { confirmed: true }),
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(() => f.social.profile(f.b)).toThrow("无权访问");
      expect(() => f.auth.login("工作乙", "isolated-test-password"))
        .toThrow("用户名或密码不正确");
      const preview = await f.work.preview(f.a, input);
      expect(preview.source).toEqual(beforeDisabled.source);
      expect(preview.source?.content).toBe(expectedContent);
      expect(f.engine.store.all("project")).toHaveLength(projectsBefore);
      expect(f.engine.store.all("source")).toHaveLength(sourcesBefore);
      const result = await f.work.confirm(f.a, preview.id, { confirmed: true });
      expect(result.source?.content).toBe(expectedContent);
      expect(f.engine.store.get<any>("source", result.source!.id))
        .toMatchObject({ name: "聊天约定.md", content: expectedContent });
      const existingPreviewResult = await f.work.confirm(
        f.a, beforeDisabled.id, { confirmed: true },
      );
      expect(existingPreviewResult.source?.content).toBe(expectedContent);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("重复邀请的每个发送标识都锁定目标，已接受后重试也不会另建记录", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const project = f.collab.createProject(f.a, {
          name: "重复邀请",
          visibility: "shared",
        }),
        firstClient = id(),
        aliasClient = id(),
        invitation = f.work.invite(project.id, f.a, {
          targetUserId: f.b,
          clientId: firstClient,
        });
      expect(
        f.work.invite(project.id, f.a, {
          targetUserId: f.b,
          clientId: aliasClient,
        }).id,
      ).toBe(invitation.id);
      expect(() =>
        f.work.invite(project.id, f.a, {
          targetUserId: f.c,
          clientId: aliasClient,
        }),
      ).toThrow("不能更改");
      f.work.decide(invitation.id, f.b, "accept");
      for (const clientId of [firstClient, aliasClient])
        expect(
          f.work.invite(project.id, f.a, { targetUserId: f.b, clientId }).state,
        ).toBe("accepted");
      expect(f.engine.store.all("project_user_invitation")).toHaveLength(1);
      expect(f.collab.members(project.id, f.a)).toHaveLength(2);
    } finally {
      await f.close();
    }
  });
  it("选择内容/展示作者变化使预览失效；确认末尾再检历史权限", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const group = f.social.createConversation(f.a, {
          kind: "group",
          title: "撤权窗口",
          inviteeIds: [],
          clientId: id(),
        }).id,
        old = f.social.sendMessage(group, f.a, {
          text: "原始稿",
          clientId: id(),
        }),
        invite = f.social.invite(group, f.a, {
          targetUserId: f.b,
          clientId: id(),
        });
      f.social.decideInvitation(invite.id, f.b, "accept");
      f.social.setHistory(group, f.a, f.b, true);
      let p = await f.work.preview(f.b, {
        mode: "new",
        name: "名字修改",
        userIds: [],
        conversationId: group,
        messageIds: [old.id],
        shareCard: false,
      });
      f.social.updateProfile(f.a, { nickname: "新署名" });
      await expect(
        f.work.confirm(f.b, p.id, { confirmed: true }),
      ).rejects.toThrow("改变");
      p = await f.work.preview(f.b, {
        mode: "new",
        name: "提交时撤权",
        userIds: [],
        conversationId: group,
        messageIds: [old.id],
        shareCard: false,
      });
      const before = f.engine.store.all("project").length,
        confirm = f.work.confirm(f.b, p.id, { confirmed: true });
      f.social.setHistory(group, f.a, f.b, false);
      await expect(confirm).rejects.toThrow();
      expect(f.engine.store.all("project")).toHaveLength(before);
    } finally {
      await f.close();
    }
  });
  it("读取入群后附件期间撤历史权，预览和确认都不能回传或转存先前读取的旧消息/附件", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const group = f.social.createConversation(f.a, {
          kind: "group",
          title: "异步撤历史权",
          inviteeIds: [],
          clientId: id(),
        }).id,
        oldFile = await f.attachments.upload(
          group,
          f.a,
          "旧资料.txt",
          Readable.from([Buffer.from("旧附件正文")]),
        ),
        old = f.social.sendMessage(group, f.a, {
          text: "旧消息正文",
          attachmentIds: [oldFile.id],
          clientId: id(),
        }),
        invite = f.social.invite(group, f.a, {
          targetUserId: f.b,
          clientId: id(),
        });
      f.social.decideInvitation(invite.id, f.b, "accept");
      const newFile = await f.attachments.upload(
          group,
          f.a,
          "加入后资料.txt",
          Readable.from([Buffer.from("加入后附件正文")]),
        ),
        newMessage = f.social.sendMessage(group, f.a, {
          attachmentIds: [newFile.id],
          clientId: id(),
        }),
        read = f.attachments.readPlainText.bind(f.attachments),
        projectsBefore = f.engine.store.all("project").length,
        sourcesBefore = f.engine.store.all("source").length;
      for (const mode of [
        "preview-message",
        "preview-attachment",
        "confirm",
      ] as const) {
        f.social.setHistory(group, f.a, f.b, true);
        const input = {
          mode: "new",
          name: "不泄露旧资料",
          userIds: [],
          conversationId: group,
          messageIds: mode === "preview-attachment" ? [] : [old.id],
          attachmentIds:
            mode === "preview-attachment"
              ? [oldFile.id, newFile.id]
              : [newFile.id],
          shareCard: false,
        };
        const prepared =
            mode === "confirm" ? await f.work.preview(f.b, input) : undefined,
          previewsBefore = f.engine.store.all("social_work_preview").length;
        let release!: () => void, entered!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
          }),
          reached = new Promise<void>((resolve) => {
            entered = resolve;
          }),
          spy = vi
            .spyOn(f.attachments, "readPlainText")
            .mockImplementation(async (key, actor) => {
              if (key === newFile.id) {
                entered();
                await gate;
              }
              return read(key, actor);
            });
        const pending = prepared
            ? f.work.confirm(f.b, prepared.id, { confirmed: true })
            : f.work.preview(f.b, input),
          rejected = expect(pending).rejects.toMatchObject({ statusCode: 404 });
        await reached;
        f.social.setHistory(group, f.a, f.b, false);
        expect(() => f.social.message(old.id, f.b)).toThrow();
        expect(f.social.message(newMessage.id, f.b).id).toBe(newMessage.id);
        release();
        await rejected;
        spy.mockRestore();
        expect(f.engine.store.all("social_work_preview")).toHaveLength(
          previewsBefore,
        );
        expect(f.engine.store.all("project")).toHaveLength(projectsBefore);
        expect(f.engine.store.all("source")).toHaveLength(sourcesBefore);
      }
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  // Three ordered revocation modes use real file/NTFS audits on Windows.
  // Keep the production upload/decode and authority checks unchanged.
  }, process.platform === "win32" ? 120_000 : 20_000);
  it("分享卡片使用准确项目/任务/固定版本，不承继被撤销权限", async () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const cid = f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.b,
          clientId: id(),
        }).id,
        project = f.collab.createProject(f.a, {
          name: "真正项目",
          visibility: "shared",
        }),
        task = f.engine.createTask(
          {
            title: "准确任务",
            goal: "写稿",
            criteria: "准确",
            developer: "codex",
            reviewer: "hermes",
            kind: "document",
          },
          project.id,
          f.a,
        ),
        version = { id: id(), taskId: task.id, hash: "fixed-hash" };
      f.engine.store.put("version", version);
      const canonical = f.work.card(f.a, {
        kind: "version",
        projectId: project.id,
        taskId: task.id,
        versionId: version.id,
        title: "伪造标题",
      });
      expect(canonical.title).toContain("准确任务");
      expect(canonical.versionId).toBe(version.id);
      expect(() => f.work.card(f.b, canonical)).toThrow();
      f.social.sendMessage(cid, f.a, { workCard: canonical, clientId: id() });
      expect(f.social.messages(cid, f.b).items[0].workCard?.title).toContain(
        "暂无访问",
      );
      const inv = f.work.invite(project.id, f.a, {
        targetUserId: f.b,
        clientId: id(),
      });
      f.work.decide(inv.id, f.b, "accept");
      expect(f.social.messages(cid, f.b).items[0].workCard?.title).toContain(
        "准确任务",
      );
      await f.collab.removeMember(project.id, f.b, f.a);
      expect(f.social.messages(cid, f.b).items[0].workCard?.title).toContain(
        "暂无访问",
      );
      expect(f.engine.store.get<any>("version", version.id)).toEqual(version);
    } finally {
      await f.close();
    }
  });
});
