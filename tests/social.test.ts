import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Store, id, now } from "../apps/server/src/store.js";
import { Auth } from "../apps/server/src/auth.js";
import { Social } from "../apps/server/src/social.js";
import type {
  SocialInvitation,
  SocialMessage,
} from "../packages/contracts/src/social.js";
const roots: string[] = [];
function fixture(limit = 20) {
  const root = mkdtempSync(join(tmpdir(), "tongzhou-social-core-"));
  roots.push(root);
  const store = new Store(root),
    auth = new Auth(store),
    bus = new EventEmitter();
  const a = auth.bootstrap(
    auth.prepareBootstrap()!,
    "甲用户",
    "isolated-test-password",
  ).user.id;
  const users = [
    a,
    ...["乙用户", "丙用户", "丁用户", "戊用户"].map((username) => {
      const user = {
        ...store.get<any>("user", a),
        id: id(),
        username,
        createdAt: now(),
      };
      store.put("user", user);
      return user.id;
    }),
  ];
  const social = new Social(store, auth, bus, { maxGroupMembers: limit });
  const [b, c, d, e] = users.slice(1);
  const friend = (from: string, to: string) => {
    const r = social.createFriendRequest(from, {
      targetUserId: to,
      clientId: id(),
    });
    social.decideFriendRequest(r.id, to, "accept");
  };
  const group = (targets: string[]) => {
    const conv = social.createConversation(a, {
      kind: "group",
      title: "测试群",
      inviteeIds: targets,
      clientId: id(),
    });
    for (const target of targets) {
      const inv = social
        .invitations(target)
        .find((i) => i.conversationId === conv.id)!;
      social.decideInvitation(inv.id, target, "accept");
    }
    return conv.id;
  };
  return { root, store, auth, bus, social, a, b, c, d, e, friend, group };
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
describe("独立社交核心：非敏感隔离账号，零模型调用", () => {
  it("同舟号稳定准确匹配，昵称变化不改变同舟号；无用户目录", () => {
    const f = fixture();
    try {
      const p = f.social.profile(f.b);
      expect(f.social.findProfile(f.a, p.tongzhouId)).toEqual(p);
      const account = f.store.get<any>("user", f.b);
      f.social.updateProfile(f.b, { nickname: "  新昵称 ✨  " });
      expect(f.social.profile(f.b)).toMatchObject({
        id: p.id,
        tongzhouId: p.tongzhouId,
        nickname: "新昵称 ✨",
      });
      expect(f.store.get("user", f.b)).toEqual(account);
      expect(
        f.auth.login(account.username, "isolated-test-password").user.id,
      ).toBe(f.b);
      const updated = f.social.profile(f.b);
      expect(f.social.updateProfile(f.b, { nickname: "新昵称 ✨" })).toEqual(
        updated,
      );
      for (const nickname of [
        "",
        "   ",
        "长".repeat(33),
        "坏\n昵称",
        "\n换行",
        "隐藏\u200B字",
      ])
        expect(() => f.social.updateProfile(f.b, { nickname })).toThrow();
      expect(f.social.profile(f.b)).toEqual(updated);
      f.social.updateProfile(f.b, { nickname: "Cafe\u0301" });
      expect(f.social.profile(f.b).nickname).toBe("Café");
      expect(() => f.social.findProfile(f.a, "新昵称")).toThrow();
      expect(() => f.social.profile("unknown")).toThrow();
      expect(p).not.toHaveProperty("passwordHash");
      expect(p).not.toHaveProperty("salt");
    } finally {
      f.store.close();
    }
  });
  it("双向申请不会静默接受；重复/他人处理/内容变化受控", () => {
    const f = fixture();
    try {
      const client = id(),
        r = f.social.createFriendRequest(f.a, {
          targetUserId: f.b,
          clientId: client,
        });
      expect(
        f.social.createFriendRequest(f.a, {
          targetUserId: f.b,
          clientId: client,
        }).id,
      ).toBe(r.id);
      expect(() =>
        f.social.createFriendRequest(f.a, {
          targetUserId: f.c,
          clientId: client,
        }),
      ).toThrow("不能改变");
      const reverse = f.social.createFriendRequest(f.b, {
        targetUserId: f.a,
        clientId: id(),
      });
      expect(f.social.isFriend(f.a, f.b)).toBe(false);
      expect(() => f.social.decideFriendRequest(r.id, f.c, "accept")).toThrow();
      f.social.decideFriendRequest(r.id, f.b, "accept");
      expect(f.social.isFriend(f.a, f.b)).toBe(true);
      expect(f.store.get<any>("friend_request", reverse.id).state).toBe(
        "cancelled",
      );
      expect(f.social.decideFriendRequest(r.id, f.b, "accept").state).toBe(
        "accepted",
      );
      expect(f.store.all("friendship")).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });
  it("重复新client命中同一申请仍锁定输入", () => {
    const f = fixture();
    try {
      const r = f.social.createFriendRequest(f.a, {
          targetUserId: f.b,
          clientId: id(),
        }),
        client = id();
      expect(
        f.social.createFriendRequest(f.a, {
          targetUserId: f.b,
          clientId: client,
        }).id,
      ).toBe(r.id);
      expect(() =>
        f.social.createFriendRequest(f.a, {
          targetUserId: f.c,
          clientId: client,
        }),
      ).toThrow("不能改变");
    } finally {
      f.store.close();
    }
  });
  it("私聊对两人唯一、第三人无权限；发送标识拒绝改正文", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const c = f.social.createConversation(f.a, {
        kind: "direct",
        userId: f.b,
        clientId: id(),
      });
      expect(
        f.social.createConversation(f.b, {
          kind: "direct",
          userId: f.a,
          clientId: id(),
        }).id,
      ).toBe(c.id);
      const client = id(),
        m = f.social.sendMessage(c.id, f.a, {
          text: "仅两人可见",
          clientId: client,
        });
      expect(
        f.social.sendMessage(c.id, f.a, {
          text: "仅两人可见",
          clientId: client,
        }).id,
      ).toBe(m.id);
      expect(() =>
        f.social.sendMessage(c.id, f.a, { text: "改了", clientId: client }),
      ).toThrow("不能改变");
      expect(() => f.social.messages(c.id, f.c)).toThrow();
      expect(() => f.social.message(m.id, f.c)).toThrow();
      expect(f.social.conversations(f.c)).toEqual([]);
      expect(f.social.messages(c.id, f.b).items).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });
  it("删除/拉黑停止私信，保留历史、群关系；重加好友续接原私聊", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const c = f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.b,
          clientId: id(),
        }),
        g = f.group([f.b]);
      f.social.sendMessage(c.id, f.a, { text: "保留的历史", clientId: id() });
      f.social.removeFriend(f.a, f.b);
      expect(f.social.detail(c.id, f.b).canSend).toBe(false);
      expect(f.social.messages(c.id, f.b).items).toHaveLength(1);
      expect(() =>
        f.social.sendMessage(c.id, f.b, { text: "不能发", clientId: id() }),
      ).toThrow();
      expect(f.social.member(g, f.b).role).toBe("member");
      f.friend(f.a, f.b);
      expect(
        f.social.createConversation(f.b, {
          kind: "direct",
          userId: f.a,
          clientId: id(),
        }).id,
      ).toBe(c.id);
      f.social.setBlock(f.a, f.b, true);
      expect(() =>
        f.social.createFriendRequest(f.b, {
          targetUserId: f.a,
          clientId: id(),
        }),
      ).toThrow();
      expect(f.social.messages(c.id, f.b).items).toHaveLength(1);
      expect(
        f.social.sendMessage(g, f.b, { text: "共同群仍可工作", clientId: id() })
          .text,
      ).toContain("共同群");
      f.social.setBlock(f.a, f.b, false);
      expect(f.social.isFriend(f.a, f.b)).toBe(false);
    } finally {
      f.store.close();
    }
  });
  it("新成员旧消息、查询、计数、引用都隐藏；逐人全历史许可可收回", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const cid = f.group([f.b]);
      const old = f.social.sendMessage(cid, f.a, {
        text: "隐藏关键词-旧文",
        clientId: id(),
      });
      const inv = f.social.invite(cid, f.a, {
        targetUserId: f.c,
        clientId: id(),
      });
      f.social.decideInvitation(inv.id, f.c, "accept");
      expect(f.social.messages(cid, f.c).items).toEqual([]);
      expect(f.social.messages(cid, f.c, { q: "隐藏关键词" }).items).toEqual(
        [],
      );
      expect(f.social.detail(cid, f.c).unread).toBe(0);
      expect(f.social.detail(cid, f.c).lastMessage).toBeUndefined();
      expect(() => f.social.message(old.id, f.c)).toThrow();
      const next = f.social.sendMessage(cid, f.b, {
        text: "引用旧内容",
        replyToId: old.id,
        clientId: id(),
      });
      const hidden = f.social.messages(cid, f.c).items[0].reply;
      expect(hidden).toEqual({ hidden: true });
      expect(() =>
        f.social.sendMessage(cid, f.c, {
          text: "伪造引用",
          replyToId: old.id,
          clientId: id(),
        }),
      ).toThrow();
      const request = f.social.requestHistory(cid, f.c);
      expect(() =>
        f.social.decideHistory(cid, request.id, f.b, "approve"),
      ).toThrow();
      f.social.decideHistory(cid, request.id, f.a, "approve");
      expect(f.social.messages(cid, f.c).items).toHaveLength(2);
      expect(f.social.messages(cid, f.c).items[1].reply?.text).toBe(
        "隐藏关键词-旧文",
      );
      f.social.setHistory(cid, f.a, f.c, false);
      expect(f.social.messages(cid, f.c).items.map((m) => m.id)).toEqual([
        next.id,
      ]);
      expect(f.social.messages(cid, f.c).items[0].reply).toEqual({
        hidden: true,
      });
      expect(f.social.messages(cid, f.c, { q: "隐藏关键词" }).items).toEqual(
        [],
      );
    } finally {
      f.store.close();
    }
  });
  it("退群重入建立新成员身份，不继承旧历史许可与读取位置", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const cid = f.group([]),
        old = f.social.sendMessage(cid, f.a, {
          text: "加入前",
          clientId: id(),
        });
      const inv = f.social.invite(cid, f.a, {
        targetUserId: f.b,
        clientId: id(),
      });
      f.social.decideInvitation(inv.id, f.b, "accept");
      const first = f.social.member(cid, f.b);
      f.social.setHistory(cid, f.a, f.b, true);
      f.social.read(cid, f.b, { seq: old.seq });
      const retry = { text: "重入后不可借重试取回旧消息", clientId: id() },
        own = f.social.sendMessage(cid, f.b, retry);
      f.social.leave(cid, f.b);
      expect(() => f.social.message(old.id, f.b)).toThrow();
      const second = f.social.invite(cid, f.a, {
        targetUserId: f.b,
        clientId: id(),
      });
      f.social.decideInvitation(second.id, f.b, "accept");
      expect(f.social.member(cid, f.b).id).not.toBe(first.id);
      expect(f.social.messages(cid, f.b).items).toEqual([]);
      expect(f.social.detail(cid, f.b).membership.history).toBe("since-join");
      expect(() => f.social.sendMessage(cid, f.b, retry)).toThrow();
      expect(f.social.conversation(cid, f.a).lastSeq).toBe(own.seq);
    } finally {
      f.store.close();
    }
  });
  it("管理员边界、群主转让、群解散只读和退出访问", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const cid = f.group([f.b, f.c]);
      f.social.setRole(cid, f.a, f.b, { role: "admin" });
      expect(() =>
        f.social.setRole(cid, f.b, f.c, { role: "admin" }),
      ).toThrow();
      expect(() => f.social.removeMember(cid, f.b, f.a)).toThrow();
      expect(() => f.social.leave(cid, f.a)).toThrow("转让");
      f.social.transfer(cid, f.a, { userId: f.b });
      expect(f.social.member(cid, f.b).role).toBe("owner");
      expect(f.social.member(cid, f.a).role).toBe("admin");
      f.social.sendMessage(cid, f.c, { text: "解散前", clientId: id() });
      f.social.removeMember(cid, f.b, f.c);
      expect(() => f.social.messages(cid, f.c)).toThrow();
      f.social.dissolve(cid, f.b);
      expect(f.social.messages(cid, f.a).items).toHaveLength(1);
      expect(f.social.detail(cid, f.a).canSend).toBe(false);
      expect(() =>
        f.social.sendMessage(cid, f.a, { text: "解散后", clientId: id() }),
      ).toThrow("解散");
    } finally {
      f.store.close();
    }
  });
  it("管理员降级取消本群待邀请，保留历史与其他邀请，群主可重新邀请", () => {
    const f = fixture();
    try {
      for (const target of [f.b, f.c, f.d, f.e]) f.friend(f.a, target);
      f.friend(f.b, f.c);
      f.friend(f.b, f.d);
      const cid = f.group([f.b]),
        otherCid = f.group([f.b]);
      f.social.setRole(cid, f.a, f.b, { role: "admin" });
      f.social.setRole(otherCid, f.a, f.b, { role: "admin" });
      const client = id(),
        original = f.social.invite(cid, f.b, {
          targetUserId: f.c,
          clientId: client,
        }),
        ownerClient = id(),
        ownerPending = f.social.invite(cid, f.a, {
          targetUserId: f.e,
          clientId: id(),
        }),
        otherPending = f.social.invite(otherCid, f.b, {
          targetUserId: f.d,
          clientId: id(),
        }),
        accepted = f.store
          .all<SocialInvitation>("social_invitation")
          .find((inv) => inv.conversationId === cid && inv.toUserId === f.b)!;
      expect(
        f.social.invite(cid, f.a, {
          targetUserId: f.c,
          clientId: ownerClient,
        }).id,
      ).toBe(original.id);
      f.social.setRole(cid, f.a, f.b, { role: "admin" });
      expect(f.social.invitations(f.c).map((inv) => inv.id)).toContain(
        original.id,
      );
      const notified: string[] = [];
      f.bus.on("social-event", (event) => notified.push(event.userId));
      f.social.setRole(cid, f.a, f.b, { role: "member" });
      const cancelled = f.store.get<SocialInvitation>(
        "social_invitation",
        original.id,
      );
      expect(cancelled).toMatchObject({
        id: original.id,
        conversationId: cid,
        fromUserId: f.b,
        toUserId: f.c,
        clientId: client,
        inputHash: original.inputHash,
        createdAt: original.createdAt,
        state: "cancelled",
        decidedAt: expect.any(String),
      });
      expect(notified).toEqual(expect.arrayContaining([f.a, f.b, f.c]));
      expect(f.social.invitations(f.c)).toEqual([]);
      expect(() =>
        f.social.decideInvitation(original.id, f.c, "accept"),
      ).toThrow("已经处理");
      expect(() =>
        f.social.invite(cid, f.b, { targetUserId: f.c, clientId: id() }),
      ).toThrow();
      expect(
        f.store.get<SocialInvitation>("social_invitation", accepted.id),
      ).toEqual(accepted);
      for (const pending of [ownerPending, otherPending])
        expect(
          f.store.get<SocialInvitation>("social_invitation", pending.id).state,
        ).toBe("pending");
      expect(
        f.social.invite(cid, f.a, {
          targetUserId: f.c,
          clientId: ownerClient,
        }),
      ).toMatchObject({ id: original.id, state: "cancelled" });
      f.social.setRole(cid, f.a, f.b, { role: "admin" });
      expect(
        f.social.invite(cid, f.b, {
          targetUserId: f.c,
          clientId: client,
        }),
      ).toMatchObject({ id: original.id, state: "cancelled" });
      const replacement = f.social.invite(cid, f.a, {
        targetUserId: f.c,
        clientId: id(),
      });
      expect(replacement).toMatchObject({
        fromUserId: f.a,
        toUserId: f.c,
        state: "pending",
      });
      expect(replacement.id).not.toBe(original.id);
      expect(() => f.social.member(cid, f.c)).toThrow();
      f.social.decideInvitation(replacement.id, f.c, "accept");
      expect(f.social.member(cid, f.c).role).toBe("member");
      expect(
        f.store.get<SocialInvitation>("social_invitation", original.id),
      ).toEqual(cancelled);
    } finally {
      f.store.close();
    }
  });
  it("新邀请关闭旧版本残留的无管理员权限待邀请并通知双方", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      f.friend(f.b, f.c);
      const cid = f.group([f.b]);
      f.social.setRole(cid, f.a, f.b, { role: "admin" });
      const original = f.social.invite(cid, f.b, {
        targetUserId: f.c,
        clientId: id(),
      });
      // Model the persisted pending record left behind by an older demotion.
      f.store.put("social_membership", {
        ...f.social.member(cid, f.b),
        role: "member",
      });
      const notified: string[] = [];
      f.bus.on("social-event", (event) => notified.push(event.userId));
      const client = id(),
        replacement = f.social.invite(cid, f.a, {
          targetUserId: f.c,
          clientId: client,
        });
      expect(replacement).toMatchObject({ fromUserId: f.a, state: "pending" });
      expect(replacement.id).not.toBe(original.id);
      expect(
        f.store.get<SocialInvitation>("social_invitation", original.id),
      ).toMatchObject({
        id: original.id,
        clientId: original.clientId,
        inputHash: original.inputHash,
        state: "cancelled",
        decidedAt: expect.any(String),
      });
      expect(notified).toEqual(expect.arrayContaining([f.a, f.b, f.c]));
      expect(f.social.invitations(f.c).map((inv) => inv.id)).toEqual([
        replacement.id,
      ]);
      expect(
        f.social.invite(cid, f.a, { targetUserId: f.c, clientId: client }).id,
      ).toBe(replacement.id);
      expect(() => f.social.member(cid, f.c)).toThrow();
      expect(() =>
        f.social.decideInvitation(original.id, f.c, "accept"),
      ).toThrow("已经处理");
      f.social.decideInvitation(replacement.id, f.c, "accept");
      expect(f.social.members(cid, f.a)).toHaveLength(3);
    } finally {
      f.store.close();
    }
  });
  it("群主转让保留原群主管理员权限与待邀请", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const cid = f.group([f.b]),
        invitation = f.social.invite(cid, f.a, {
          targetUserId: f.c,
          clientId: id(),
        });
      f.social.transfer(cid, f.a, { userId: f.b });
      expect(f.social.member(cid, f.a).role).toBe("admin");
      expect(f.social.invitations(f.c)).toMatchObject([
        { id: invitation.id, state: "pending" },
      ]);
      f.social.decideInvitation(invitation.id, f.c, "accept");
      expect(f.social.member(cid, f.c).role).toBe("member");
    } finally {
      f.store.close();
    }
  });
  it("多个待邀请可以竞争名额，但接受事务不超过上限", () => {
    const f = fixture(2);
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const cid = f.group([]),
        a = f.social.invite(cid, f.a, { targetUserId: f.b, clientId: id() }),
        b = f.social.invite(cid, f.a, { targetUserId: f.c, clientId: id() });
      f.social.decideInvitation(a.id, f.b, "accept");
      expect(() => f.social.decideInvitation(b.id, f.c, "accept")).toThrow(
        "已满",
      );
      expect(f.social.members(cid, f.a)).toHaveLength(2);
      expect(f.store.get<any>("social_invitation", b.id).state).toBe("pending");
    } finally {
      f.store.close();
    }
  });
  it("不可伪造跨会话引用；附件失败回滚消息与序号", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const c = f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.b,
          clientId: id(),
        }),
        d = f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.c,
          clientId: id(),
        }),
        m = f.social.sendMessage(d.id, f.a, {
          text: "不同会话",
          clientId: id(),
        });
      expect(() =>
        f.social.sendMessage(c.id, f.a, {
          text: "引用",
          replyToId: m.id,
          clientId: id(),
        }),
      ).toThrow();
      f.social.attachments = {
        bind() {
          throw Error("配额不足");
        },
        visible() {
          return [];
        },
      };
      expect(() =>
        f.social.sendMessage(c.id, f.a, {
          text: "上传",
          attachmentIds: [id()],
          clientId: id(),
        }),
      ).toThrow("配额不足");
      expect(f.social.messages(c.id, f.a).items).toEqual([]);
      expect(f.social.conversation(c.id, f.a).lastSeq).toBe(0);
      expect(f.store.all<SocialMessage>("social_message")).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });
  it("好友不授予工作卡片标题；发送须由桥验证，读取按接收人重查", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      const c = f.social.createConversation(f.a, {
        kind: "direct",
        userId: f.b,
        clientId: id(),
      });
      const card = {
        kind: "project" as const,
        projectId: id(),
        title: "私人项目秘密",
      };
      expect(() =>
        f.social.sendMessage(c.id, f.a, { workCard: card, clientId: id() }),
      ).toThrow("尚未");
      f.social.workCards = {
        validate(actor, x) {
          if (actor !== f.a) throw Error("无权限");
          return x;
        },
        view(actor, x) {
          return actor === f.a
            ? x
            : { ...x, title: "工作内容（暂无访问权限）" };
        },
      };
      f.social.sendMessage(c.id, f.a, { workCard: card, clientId: id() });
      expect(
        f.social.messages(c.id, f.b).items[0].workCard?.title,
      ).not.toContain("秘密");
      expect(f.social.messages(c.id, f.a).items[0].workCard?.title).toContain(
        "秘密",
      );
    } finally {
      f.store.close();
    }
  });
  it("新会话创建命中旧私聊也锁定本次clientId；读取位置与免打扰只属本人", () => {
    const f = fixture();
    try {
      f.friend(f.a, f.b);
      f.friend(f.a, f.c);
      const cid = f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.b,
          clientId: id(),
        }).id,
        client = id();
      expect(
        f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.b,
          clientId: client,
        }).id,
      ).toBe(cid);
      expect(() =>
        f.social.createConversation(f.a, {
          kind: "direct",
          userId: f.c,
          clientId: client,
        }),
      ).toThrow("不能改变");
      const m = f.social.sendMessage(cid, f.a, {
        text: "未读",
        clientId: id(),
      });
      expect(f.social.detail(cid, f.b).unread).toBe(1);
      f.social.read(cid, f.b, { seq: m.seq });
      f.social.preferences(cid, f.b, { muted: true });
      expect(f.social.detail(cid, f.b)).toMatchObject({
        unread: 0,
        muted: true,
      });
      expect(f.social.detail(cid, f.a).muted).toBe(false);
    } finally {
      f.store.close();
    }
  });
});
