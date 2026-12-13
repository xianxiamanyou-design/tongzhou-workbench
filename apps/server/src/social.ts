import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { Store, id, now } from "./store.js";
import { Auth } from "./auth.js";
import type { User } from "../../../packages/contracts/src/index.js";
import type {
  SocialProfile,
  SocialFriendRequest,
  SocialFriendRequestView,
  SocialFriends,
  SocialFriendship,
  SocialBlock,
  SocialConversation,
  SocialConversationView,
  SocialMembership,
  SocialMembershipView,
  SocialMessage,
  SocialMessageView,
  SocialMessages,
  SocialRead,
  SocialPreference,
  SocialInvitation,
  SocialInvitationView,
  SocialHistoryRequest,
  SocialHistoryGrant,
  SocialAttachmentView,
  SocialWorkCard,
} from "../../../packages/contracts/src/social.js";

const denied = () =>
  Object.assign(Error("记录不存在或无权访问"), { statusCode: 404 });
const conflict = (text: string) =>
  Object.assign(Error(text), { statusCode: 409 });
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clientId = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const userId = z.string().min(1).max(128);
const pair = (a: string, b: string): [string, string] =>
  [a, b].sort() as [string, string];
export interface SocialReceipt {
  id: string;
  actorId: string;
  scope: string;
  clientId: string;
  inputHash: string;
  resultId: string;
}
const samePair = (ids: string[] | undefined, a: string, b: string) =>
  !!ids && ids.length === 2 && ids.includes(a) && ids.includes(b);
const workCardSchema = z
  .object({
    kind: z.enum(["project", "task", "version"]),
    projectId: z.string().max(128),
    taskId: z.string().max(128).optional(),
    versionId: z.string().max(128).optional(),
    title: z.string().trim().min(1).max(200),
  })
  .strict();

/** Social access has no connection to AI invocation or project grants. */
export class Social {
  attachments?: {
    bind(
      conversationId: string,
      actor: string,
      messageId: string,
      ids: string[],
    ): void;
    visible(messageId: string, actor: string): SocialAttachmentView[];
  };
  workCards?: {
    validate(actor: string, card: SocialWorkCard): SocialWorkCard;
    view?(actor: string, card: SocialWorkCard): SocialWorkCard;
  };
  readonly maxGroupMembers: number;
  constructor(
    public store: Store,
    public auth: Auth,
    public bus: EventEmitter = new EventEmitter(),
    limits: { maxGroupMembers?: number } = {},
  ) {
    this.maxGroupMembers = limits.maxGroupMembers ?? 20;
  }
  userExists(actor: string) {
    return this.auth.users().some((u) => u.id === actor && !u.disabledAt);
  }
  private user(actor: string): User {
    const user = this.auth.users().find((u) => u.id === actor && !u.disabledAt);
    if (!user) throw denied();
    return user;
  }
  profile(actor: string): SocialProfile {
    const user = this.user(actor);
    const old = this.store
      .all<SocialProfile>("social_profile")
      .find((p) => p.userId === actor);
    if (old) return old;
    let tongzhouId: string;
    do {
      tongzhouId = "TZ" + randomBytes(6).toString("hex").toUpperCase();
    } while (
      this.store
        .all<SocialProfile>("social_profile")
        .some((p) => p.tongzhouId === tongzhouId)
    );
    return this.store.put<SocialProfile>("social_profile", {
      id: id(),
      userId: actor,
      tongzhouId,
      nickname: user.username,
      createdAt: now(),
    });
  }
  updateProfile(actor: string, input: unknown): SocialProfile {
    const { nickname } = z
      .object({
        nickname: z
          .string()
          .max(128)
          .refine(
            (value) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),
            "昵称不能包含换行或控制字符",
          )
          .transform((value) => value.trim().normalize("NFC"))
          .refine(
            (value) =>
              Array.from(value).length >= 1 && Array.from(value).length <= 32,
            "昵称须为 1–32 个可见字符，不能包含换行或控制字符",
          ),
      })
      .strict()
      .parse(input);
    const current = this.profile(actor);
    if (current.nickname === nickname) return current;
    const saved = this.store.put<SocialProfile>("social_profile", {
      ...current,
      nickname,
    });
    // Names also appear in incoming invitations and existing conversation headers.
    this.notify(
      this.auth
        .users()
        .filter((u) => !u.disabledAt)
        .map((u) => u.id),
    );
    return saved;
  }
  findProfile(actor: string, tongzhouId: string) {
    this.user(actor);
    const key = z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^TZ[0-9A-F]{12}$/)
      .parse(tongzhouId);
    // Legacy accounts obtain a profile without changing their ID or authentication.
    for (const user of this.auth.users())
      if (!user.disabledAt) this.profile(user.id);
    const p = this.store
      .all<SocialProfile>("social_profile")
      .find((p) => p.tongzhouId === key);
    if (!p || !this.userExists(p.userId)) throw denied();
    return this.profile(p.userId);
  }
  notify(userIds: string[]) {
    for (const actor of new Set(userIds))
      this.bus.emit("social-event", { userId: actor });
  }
  private blocked(a: string, b: string) {
    return this.store
      .all<SocialBlock>("social_block")
      .some(
        (x) =>
          (x.userId === a && x.targetUserId === b) ||
          (x.userId === b && x.targetUserId === a),
      );
  }
  isFriend(a: string, b: string) {
    return (
      this.userExists(a) &&
      this.userExists(b) &&
      !this.blocked(a, b) &&
      this.store
        .all<SocialFriendship>("friendship")
        .some((x) => !x.removedAt && samePair(x.userIds, a, b))
    );
  }
  private receipt(
    actorId: string,
    scope: string,
    client: string,
    inputHash: string,
  ): SocialReceipt | undefined {
    const old = this.store
      .all<SocialReceipt>("social_receipt")
      .find(
        (r) =>
          r.actorId === actorId && r.scope === scope && r.clientId === client,
      );
    if (old && old.inputHash !== inputHash)
      throw conflict("同一发送标识的内容不能改变");
    return old;
  }
  private remember(
    actorId: string,
    scope: string,
    client: string,
    inputHash: string,
    resultId: string,
  ) {
    if (!this.receipt(actorId, scope, client, inputHash))
      this.store.put<SocialReceipt>("social_receipt", {
        id: id(),
        actorId,
        scope,
        clientId: client,
        inputHash,
        resultId,
      });
  }
  private creation<T extends { id: string }>(
    actor: string,
    scope: string,
    client: string,
    inputHash: string,
    action: () => T,
  ): T {
    return this.store.transaction(() => {
      const result = action();
      this.remember(actor, scope, client, inputHash, result.id);
      return result;
    });
  }
  private requestView(x: SocialFriendRequest): SocialFriendRequestView {
    return {
      ...x,
      from: this.profile(x.fromUserId),
      to: this.profile(x.toUserId),
    };
  }
  friends(actor: string): SocialFriends {
    this.user(actor);
    const requests = this.store
      .all<SocialFriendRequest>("friend_request")
      .filter(
        (x) =>
          x.state === "pending" &&
          this.userExists(x.fromUserId) &&
          this.userExists(x.toUserId),
      );
    return {
      friends: this.store
        .all<SocialFriendship>("friendship")
        .filter((x) => !x.removedAt && x.userIds.includes(actor))
        .map((x) => x.userIds.find((k) => k !== actor)!)
        .filter((k) => this.isFriend(actor, k))
        .map((k) => this.profile(k)),
      incoming: requests
        .filter((x) => x.toUserId === actor)
        .map((x) => this.requestView(x)),
      outgoing: requests
        .filter((x) => x.fromUserId === actor)
        .map((x) => this.requestView(x)),
      blocked: this.store
        .all<SocialBlock>("social_block")
        .filter((x) => x.userId === actor && this.userExists(x.targetUserId))
        .map((x) => this.profile(x.targetUserId)),
    };
  }
  createFriendRequest(actor: string, input: unknown) {
    const data = z
        .object({ targetUserId: userId, clientId })
        .strict()
        .parse(input),
      inputHash = digest(data);
    this.user(actor);
    this.user(data.targetUserId);
    if (actor === data.targetUserId) throw conflict("不能添加自己为好友");
    const result = this.creation(
      actor,
      "friend-request",
      data.clientId,
      inputHash,
      () => {
        const receipt = this.receipt(
          actor,
          "friend-request",
          data.clientId,
          inputHash,
        );
        if (receipt)
          return this.store.get<SocialFriendRequest>(
            "friend_request",
            receipt.resultId,
          );
        const old = this.store
          .all<SocialFriendRequest>("friend_request")
          .find((x) => x.fromUserId === actor && x.clientId === data.clientId);
        if (old) {
          if (old.inputHash !== inputHash)
            throw conflict("同一发送标识的内容不能改变");
          return old;
        }
        if (this.blocked(actor, data.targetUserId))
          throw conflict("当前不能发送好友申请");
        if (this.isFriend(actor, data.targetUserId))
          throw conflict("你们已经是好友");
        const pending = this.store
          .all<SocialFriendRequest>("friend_request")
          .find(
            (x) =>
              x.state === "pending" &&
              x.fromUserId === actor &&
              x.toUserId === data.targetUserId,
          );
        if (pending) return pending;
        return this.store.put<SocialFriendRequest>("friend_request", {
          id: id(),
          fromUserId: actor,
          toUserId: data.targetUserId,
          ...data,
          inputHash,
          state: "pending",
          createdAt: now(),
        });
      },
    );
    this.notify([actor, data.targetUserId]);
    return this.requestView(result);
  }
  decideFriendRequest(
    requestId: string,
    actor: string,
    action: "accept" | "reject" | "cancel",
  ) {
    this.user(actor);
    const result = this.store.transaction(() => {
      const req = this.store.get<SocialFriendRequest>(
        "friend_request",
        requestId,
      );
      if ((action === "cancel" ? req.fromUserId : req.toUserId) !== actor)
        throw denied();
      const state =
        action === "accept"
          ? "accepted"
          : action === "reject"
            ? "rejected"
            : "cancelled";
      if (req.state === state) return req;
      if (req.state !== "pending") throw conflict("该申请已经处理");
      if (action === "accept") {
        this.user(req.fromUserId);
        this.user(req.toUserId);
        if (this.blocked(req.fromUserId, req.toUserId))
          throw conflict("当前不能接受好友申请");
        if (!this.isFriend(req.fromUserId, req.toUserId))
          this.store.put<SocialFriendship>("friendship", {
            id: id(),
            userIds: pair(req.fromUserId, req.toUserId),
            createdAt: now(),
          });
        // An opposite pending request becomes redundant, not silently accepted.
        for (const reverse of this.store.all<SocialFriendRequest>(
          "friend_request",
        ))
          if (
            reverse.id !== req.id &&
            reverse.state === "pending" &&
            samePair(
              [reverse.fromUserId, reverse.toUserId],
              req.fromUserId,
              req.toUserId,
            )
          )
            this.store.put("friend_request", {
              ...reverse,
              state: "cancelled",
              decidedAt: now(),
            });
      }
      return this.store.put<SocialFriendRequest>("friend_request", {
        ...req,
        state,
        decidedAt: now(),
      });
    });
    this.notify([result.fromUserId, result.toUserId]);
    return this.requestView(result);
  }
  removeFriend(actor: string, target: string) {
    this.user(actor);
    this.user(target);
    this.store.transaction(() => {
      for (const f of this.store.all<SocialFriendship>("friendship"))
        if (!f.removedAt && samePair(f.userIds, actor, target))
          this.store.put("friendship", { ...f, removedAt: now() });
      for (const invitation of this.store.all<SocialInvitation>(
        "social_invitation",
      ))
        if (
          invitation.state === "pending" &&
          samePair([invitation.fromUserId, invitation.toUserId], actor, target)
        )
          this.store.put("social_invitation", {
            ...invitation,
            state: "cancelled",
            decidedAt: now(),
          });
    });
    this.notify([actor, target]);
    return { ok: true };
  }
  setBlock(actor: string, target: string, blocked: boolean) {
    this.user(actor);
    this.user(target);
    if (actor === target) throw conflict("不能拉黑自己");
    this.store.transaction(() => {
      const old = this.store
        .all<SocialBlock>("social_block")
        .find((x) => x.userId === actor && x.targetUserId === target);
      if (blocked && !old)
        this.store.put<SocialBlock>("social_block", {
          id: id(),
          userId: actor,
          targetUserId: target,
          createdAt: now(),
        });
      if (!blocked && old) this.store.delete("social_block", old.id);
      if (blocked) {
        for (const invitation of this.store.all<SocialInvitation>(
          "social_invitation",
        ))
          if (
            invitation.state === "pending" &&
            samePair(
              [invitation.fromUserId, invitation.toUserId],
              actor,
              target,
            )
          )
            this.store.put("social_invitation", {
              ...invitation,
              state: "cancelled",
              decidedAt: now(),
            });
        for (const f of this.store.all<SocialFriendship>("friendship"))
          if (!f.removedAt && samePair(f.userIds, actor, target))
            this.store.put("friendship", { ...f, removedAt: now() });
        for (const r of this.store.all<SocialFriendRequest>("friend_request"))
          if (
            r.state === "pending" &&
            samePair([r.fromUserId, r.toUserId], actor, target)
          )
            this.store.put("friend_request", {
              ...r,
              state: "cancelled",
              decidedAt: now(),
            });
      }
    });
    this.notify([actor, target]);
    return { ok: true };
  }
  member(conversationId: string, actor: string): SocialMembership {
    this.user(actor);
    const member = this.store
      .all<SocialMembership>("social_membership")
      .find(
        (x) =>
          x.conversationId === conversationId &&
          x.userId === actor &&
          !x.leftAt,
      );
    if (!member) throw denied();
    return member;
  }
  conversation(conversationId: string, actor: string): SocialConversation {
    this.member(conversationId, actor);
    return this.store.get<SocialConversation>(
      "social_conversation",
      conversationId,
    );
  }
  private activeMembers(cid: string) {
    return this.store
      .all<SocialMembership>("social_membership")
      .filter(
        (m) =>
          m.conversationId === cid && !m.leftAt && this.userExists(m.userId),
      );
  }
  private mutable(cid: string, actor: string) {
    const c = this.conversation(cid, actor);
    if (c.dissolvedAt) throw conflict("群聊已解散，只能查看原有记录");
    return c;
  }
  private manager(cid: string, actor: string, ownerOnly = false) {
    const c = this.mutable(cid, actor),
      m = this.member(cid, actor);
    if (
      c.kind !== "group" ||
      (ownerOnly ? m.role !== "owner" : m.role === "member")
    )
      throw denied();
    return m;
  }
  private allHistory(m: SocialMembership) {
    return (
      m.role === "owner" ||
      this.store
        .all<SocialHistoryGrant>("social_history_grant")
        .some((g) => g.membershipId === m.id && !g.revokedAt)
    );
  }
  private memberView(m: SocialMembership): SocialMembershipView {
    return {
      ...m,
      profile: this.profile(m.userId),
      history: this.allHistory(m) ? "all" : "since-join",
      historyRequest: this.store
        .all<SocialHistoryRequest>("social_history_request")
        .find((x) => x.membershipId === m.id && x.state === "pending"),
    };
  }
  members(cid: string, actor: string) {
    this.conversation(cid, actor);
    return this.activeMembers(cid).map((x) => this.memberView(x));
  }
  canReadMessage(actor: string, message: SocialMessage): boolean {
    try {
      const c = this.conversation(message.conversationId, actor),
        m = this.member(c.id, actor);
      return (
        c.kind === "direct" || message.seq > m.joinedSeq || this.allHistory(m)
      );
    } catch {
      return false;
    }
  }
  message(messageId: string, actor: string): SocialMessage {
    const m = this.store.get<SocialMessage>("social_message", messageId);
    if (!this.canReadMessage(actor, m)) throw denied();
    return m;
  }
  messageAuthor(messageId: string, actor: string): SocialProfile {
    const message = this.message(messageId, actor);
    return this.historicalProfile(message.authorId, message.createdAt);
  }
  private rawMessages(cid: string, actor: string) {
    const conversation = this.conversation(cid, actor),
      member = this.member(cid, actor),
      all = conversation.kind === "direct" || this.allHistory(member);
    return this.store
      .all<SocialMessage>("social_message")
      .filter(
        (m) => m.conversationId === cid && (all || m.seq > member.joinedSeq),
      )
      .sort((a, b) => a.seq - b.seq);
  }
  private historicalProfile(actor: string, at: string): SocialProfile {
    if (this.userExists(actor)) return this.profile(actor);
    return (
      this.store
        .all<SocialProfile>("social_profile")
        .find((p) => p.userId === actor) ?? {
        id: "unavailable",
        userId: actor,
        tongzhouId: "",
        nickname: "已停用账号",
        createdAt: at,
      }
    );
  }
  private cardView(actor: string, card: SocialWorkCard) {
    try {
      return (
        this.workCards?.view?.(actor, card) ?? {
          ...card,
          title: "工作内容（暂无访问权限）",
        }
      );
    } catch {
      return { ...card, title: "工作内容（暂无访问权限）" };
    }
  }
  private messageView(m: SocialMessage, actor: string): SocialMessageView {
    let reply: SocialMessageView["reply"];
    if (m.replyToId) {
      const raw = this.store
        .all<SocialMessage>("social_message")
        .find(
          (x) => x.id === m.replyToId && x.conversationId === m.conversationId,
        );
      reply =
        raw && this.canReadMessage(actor, raw)
          ? {
              id: raw.id,
              hidden: false,
              text: raw.text.slice(0, 300),
              author: this.historicalProfile(raw.authorId, raw.createdAt),
            }
          : { hidden: true };
    }
    // Historical authors may be disabled; their existing public profile stays readable.
    const author = this.historicalProfile(m.authorId, m.createdAt);
    return {
      id: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      author,
      text: m.text,
      createdAt: m.createdAt,
      clientId: m.clientId,
      reply,
      attachments: this.attachments?.visible(m.id, actor) ?? [],
      workCard: m.workCard ? this.cardView(actor, m.workCard) : undefined,
    };
  }
  detail(cid: string, actor: string): SocialConversationView {
    const c = this.conversation(cid, actor),
      m = this.member(cid, actor),
      messages = this.rawMessages(cid, actor);
    const read =
      this.store
        .all<SocialRead>("social_read")
        .find((x) => x.membershipId === m.id)?.seq ?? m.joinedSeq;
    const muted =
      this.store
        .all<SocialPreference>("social_preference")
        .find((x) => x.conversationId === cid && x.userId === actor)?.muted ??
      false;
    const lastMessage = messages.at(-1);
    return {
      ...c,
      title:
        c.kind === "direct"
          ? this.historicalProfile(
              c.userIds!.find((u) => u !== actor)!,
              c.createdAt,
            ).nickname
          : c.title,
      membership: this.memberView(m),
      members: this.members(cid, actor),
      muted,
      unread: messages.filter((x) => x.seq > read && x.authorId !== actor)
        .length,
      canSend:
        !c.dissolvedAt &&
        (c.kind === "group" ||
          this.isFriend(
            actor,
            c.userIds!.find((x) => x !== actor)!,
          )),
      lastMessage: lastMessage
        ? this.messageView(lastMessage, actor)
        : undefined,
    };
  }
  conversations(actor: string) {
    this.user(actor);
    return this.store
      .all<SocialConversation>("social_conversation")
      .filter((c) => this.activeMembers(c.id).some((m) => m.userId === actor))
      .map((c) => this.detail(c.id, actor))
      .sort((a, b) =>
        (b.lastMessage?.createdAt ?? b.createdAt).localeCompare(
          a.lastMessage?.createdAt ?? a.createdAt,
        ),
      );
  }
  createConversation(actor: string, input: unknown): SocialConversationView {
    const data = z
        .discriminatedUnion("kind", [
          z.object({ kind: z.literal("direct"), userId, clientId }).strict(),
          z
            .object({
              kind: z.literal("group"),
              title: z.string().trim().min(1).max(100),
              inviteeIds: z
                .array(userId)
                .max(this.maxGroupMembers - 1)
                .default([]),
              clientId,
            })
            .strict(),
        ])
        .parse(input),
      inputHash = digest(data);
    this.user(actor);
    const c = this.creation(
      actor,
      "conversation",
      data.clientId,
      inputHash,
      () => {
        const receipt = this.receipt(
          actor,
          "conversation",
          data.clientId,
          inputHash,
        );
        if (receipt) {
          this.conversation(receipt.resultId, actor);
          return this.store.get<SocialConversation>(
            "social_conversation",
            receipt.resultId,
          );
        }
        const old = this.store
          .all<SocialConversation>("social_conversation")
          .find((c) => c.ownerId === actor && c.clientId === data.clientId);
        if (old) {
          if (old.inputHash !== inputHash)
            throw conflict("同一创建标识的内容不能改变");
          this.conversation(old.id, actor);
          return old;
        }
        if (data.kind === "direct") {
          if (!this.isFriend(actor, data.userId))
            throw conflict("先成为好友才能开始私聊");
          const existing = this.store
            .all<SocialConversation>("social_conversation")
            .find(
              (c) =>
                c.kind === "direct" && samePair(c.userIds, actor, data.userId),
            );
          if (existing) return existing;
        } else if (
          new Set(data.inviteeIds).size !== data.inviteeIds.length ||
          data.inviteeIds.some((u) => !this.isFriend(actor, u))
        )
          throw conflict("只能邀请自己的好友，请勿重复选择");
        const c = this.store.put<SocialConversation>("social_conversation", {
          id: id(),
          kind: data.kind,
          title: data.kind === "group" ? data.title : "",
          ownerId: actor,
          userIds:
            data.kind === "direct" ? pair(actor, data.userId) : undefined,
          createdAt: now(),
          lastSeq: 0,
          clientId: data.clientId,
          inputHash,
        });
        for (const uid of data.kind === "direct" ? c.userIds! : [actor])
          this.store.put<SocialMembership>("social_membership", {
            id: id(),
            conversationId: c.id,
            userId: uid,
            role: data.kind === "group" ? "owner" : "member",
            joinedAt: now(),
            joinedSeq: 0,
          });
        if (data.kind === "group")
          for (const target of data.inviteeIds)
            this.createInvitationRaw(
              c,
              actor,
              target,
              `${data.clientId}_${target}`,
            );
        return c;
      },
    );
    this.notify([
      ...this.activeMembers(c.id).map((m) => m.userId),
      ...(data.kind === "group" ? data.inviteeIds : []),
    ]);
    return this.detail(c.id, actor);
  }
  messages(cid: string, actor: string, input: unknown = {}): SocialMessages {
    this.conversation(cid, actor);
    const data = z
      .object({
        before: z.coerce.number().int().positive().optional(),
        after: z.coerce.number().int().min(0).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        q: z.string().trim().max(200).optional(),
      })
      .strict()
      .parse(input);
    if (data.before !== undefined && data.after !== undefined)
      throw conflict("请只使用一个分页方向");
    let items = this.rawMessages(cid, actor).filter(
      (m) =>
        (data.before === undefined || m.seq < data.before) &&
        (data.after === undefined || m.seq > data.after) &&
        (!data.q ||
          m.text.toLocaleLowerCase().includes(data.q.toLocaleLowerCase())),
    );
    const hasMore = items.length > data.limit;
    items =
      data.after !== undefined
        ? items.slice(0, data.limit)
        : items.slice(-data.limit);
    return { items: items.map((m) => this.messageView(m, actor)), hasMore };
  }
  sendMessage(cid: string, actor: string, input: unknown): SocialMessageView {
    const data = z
      .object({
        clientId,
        text: z.string().trim().max(20000).default(""),
        replyToId: z.guid().optional(),
        attachmentIds: z.array(z.guid()).max(5).default([]),
        workCard: workCardSchema.optional(),
      })
      .strict()
      .parse(input);
    if (!data.text && !data.attachmentIds.length && !data.workCard)
      throw conflict("消息不能为空");
    if (new Set(data.attachmentIds).size !== data.attachmentIds.length)
      throw conflict("附件不能重复");
    const inputHash = digest(data);
    const result = this.store.transaction(() => {
      const c = this.mutable(cid, actor),
        member = this.member(cid, actor);
      if (
        c.kind === "direct" &&
        !this.isFriend(
          actor,
          c.userIds!.find((x) => x !== actor)!,
        )
      )
        throw conflict("你们目前不是好友，已有记录仍可查看");
      const old = this.store
        .all<SocialMessage>("social_message")
        .find(
          (m) =>
            m.authorId === actor &&
            m.conversationId === cid &&
            m.clientId === data.clientId,
        );
      if (old) {
        if (old.inputHash !== inputHash)
          throw conflict("同一发送标识的内容不能改变");
        this.message(old.id, actor);
        return old;
      }
      if (data.replyToId) {
        const reply = this.message(data.replyToId, actor);
        if (reply.conversationId !== cid) throw denied();
      }
      if (data.attachmentIds.length && !this.attachments)
        throw conflict("附件功能尚未准备好");
      if (data.workCard && !this.workCards)
        throw conflict("工作分享功能尚未准备好");
      const workCard = data.workCard
        ? this.workCards!.validate(actor, data.workCard)
        : undefined;
      const message = this.store.put<SocialMessage>("social_message", {
        id: id(),
        conversationId: cid,
        membershipId: member.id,
        authorId: actor,
        clientId: data.clientId,
        inputHash,
        seq: c.lastSeq + 1,
        text: data.text,
        replyToId: data.replyToId,
        attachmentIds: data.attachmentIds,
        workCard,
        createdAt: now(),
      });
      this.attachments?.bind(cid, actor, message.id, data.attachmentIds);
      this.store.put("social_conversation", { ...c, lastSeq: message.seq });
      return message;
    });
    this.notify(this.activeMembers(cid).map((m) => m.userId));
    return this.messageView(result, actor);
  }
  read(cid: string, actor: string, input: unknown) {
    const seq = z
        .object({ seq: z.number().int().min(0) })
        .strict()
        .parse(input).seq,
      member = this.member(cid, actor),
      c = this.conversation(cid, actor);
    if (
      seq > c.lastSeq ||
      (seq > 0 && !this.rawMessages(cid, actor).some((m) => m.seq === seq))
    )
      throw denied();
    const old = this.store
      .all<SocialRead>("social_read")
      .find((x) => x.membershipId === member.id);
    const result = this.store.put<SocialRead>("social_read", {
      id: old?.id ?? id(),
      conversationId: cid,
      userId: actor,
      membershipId: member.id,
      seq: Math.max(old?.seq ?? member.joinedSeq, seq),
    });
    this.notify([actor]);
    return result;
  }
  preferences(cid: string, actor: string, input: unknown) {
    this.conversation(cid, actor);
    const data = z.object({ muted: z.boolean() }).strict().parse(input),
      old = this.store
        .all<SocialPreference>("social_preference")
        .find((x) => x.conversationId === cid && x.userId === actor);
    const p = this.store.put<SocialPreference>("social_preference", {
      id: old?.id ?? id(),
      conversationId: cid,
      userId: actor,
      ...data,
    });
    this.notify([actor]);
    return p;
  }
  private cancelPendingInvitations(invitations: SocialInvitation[]) {
    return invitations
      .filter((inv) => inv.state === "pending")
      .map((inv) =>
        this.store.put<SocialInvitation>("social_invitation", {
          ...inv,
          state: "cancelled",
          decidedAt: now(),
        }),
      );
  }
  private createInvitationRaw(
    c: SocialConversation,
    actor: string,
    target: string,
    client: string,
  ): { invitation: SocialInvitation; cancelled: SocialInvitation[] } {
    if (!this.isFriend(actor, target)) throw conflict("只能邀请自己的好友");
    if (this.activeMembers(c.id).some((m) => m.userId === target))
      throw conflict("对方已经在群里");
    const inputHash = digest({
      conversationId: c.id,
      targetUserId: target,
      clientId: client,
    });
    const receipt = this.receipt(actor, "group-invitation", client, inputHash);
    if (receipt)
      return {
        invitation: this.store.get<SocialInvitation>(
          "social_invitation",
          receipt.resultId,
        ),
        cancelled: [],
      };
    const old = this.store
      .all<SocialInvitation>("social_invitation")
      .find((x) => x.fromUserId === actor && x.clientId === client);
    if (old) {
      if (old.inputHash !== inputHash)
        throw conflict("同一邀请标识的内容不能改变");
      return { invitation: old, cancelled: [] };
    }
    const candidates = this.store
        .all<SocialInvitation>("social_invitation")
        .filter(
          (x) =>
            x.conversationId === c.id &&
            x.toUserId === target &&
            x.state === "pending",
        ),
      managers = new Set(
        this.activeMembers(c.id)
          .filter((m) => m.role === "owner" || m.role === "admin")
          .map((m) => m.userId),
      ),
      cancelled = this.cancelPendingInvitations(
        candidates.filter((inv) => !managers.has(inv.fromUserId)),
      ),
      pending = candidates.find((inv) => managers.has(inv.fromUserId));
    if (pending) {
      this.remember(actor, "group-invitation", client, inputHash, pending.id);
      return { invitation: pending, cancelled };
    }
    if (this.activeMembers(c.id).length >= this.maxGroupMembers)
      throw conflict("群聊成员已满");
    const result = this.store.put<SocialInvitation>("social_invitation", {
      id: id(),
      conversationId: c.id,
      fromUserId: actor,
      toUserId: target,
      clientId: client,
      inputHash,
      state: "pending",
      createdAt: now(),
    });
    this.remember(actor, "group-invitation", client, inputHash, result.id);
    return { invitation: result, cancelled };
  }
  private invitationView(inv: SocialInvitation): SocialInvitationView {
    const c = this.store.get<SocialConversation>(
      "social_conversation",
      inv.conversationId,
    );
    return {
      ...inv,
      title: c.title,
      from: this.profile(inv.fromUserId),
      to: this.profile(inv.toUserId),
    };
  }
  invitations(actor: string) {
    this.user(actor);
    return this.store
      .all<SocialInvitation>("social_invitation")
      .filter(
        (x) =>
          x.state === "pending" &&
          (x.toUserId === actor || x.fromUserId === actor) &&
          this.userExists(x.fromUserId) &&
          this.userExists(x.toUserId),
      )
      .map((x) => this.invitationView(x));
  }
  invite(cid: string, actor: string, input: unknown) {
    const data = z
      .object({ targetUserId: userId, clientId })
      .strict()
      .parse(input);
    const result = this.store.transaction(() => {
      this.manager(cid, actor);
      return this.createInvitationRaw(
        this.conversation(cid, actor),
        actor,
        data.targetUserId,
        data.clientId,
      );
    });
    this.notify([
      actor,
      data.targetUserId,
      ...result.cancelled.flatMap((inv) => [inv.fromUserId, inv.toUserId]),
    ]);
    return this.invitationView(result.invitation);
  }
  decideInvitation(
    inviteId: string,
    actor: string,
    action: "accept" | "reject" | "cancel",
  ) {
    this.user(actor);
    const result = this.store.transaction(() => {
      const inv = this.store.get<SocialInvitation>(
        "social_invitation",
        inviteId,
      );
      if ((action === "cancel" ? inv.fromUserId : inv.toUserId) !== actor)
        throw denied();
      const state =
        action === "accept"
          ? "accepted"
          : action === "reject"
            ? "rejected"
            : "cancelled";
      if (inv.state === state) return inv;
      if (inv.state !== "pending") throw conflict("该邀请已经处理");
      const c = this.store.get<SocialConversation>(
        "social_conversation",
        inv.conversationId,
      );
      if (action === "accept") {
        if (c.dissolvedAt) throw conflict("群聊已经解散");
        this.manager(c.id, inv.fromUserId);
        if (!this.isFriend(inv.fromUserId, actor))
          throw conflict("邀请者与您目前不是好友");
        if (this.activeMembers(c.id).some((m) => m.userId === actor))
          throw conflict("你已经在群里");
        if (this.activeMembers(c.id).length >= this.maxGroupMembers)
          throw conflict("群聊成员已满，请联系群管理员");
        this.store.put<SocialMembership>("social_membership", {
          id: id(),
          conversationId: c.id,
          userId: actor,
          role: "member",
          joinedAt: now(),
          joinedSeq: c.lastSeq,
        });
      }
      return this.store.put<SocialInvitation>("social_invitation", {
        ...inv,
        state,
        decidedAt: now(),
      });
    });
    this.notify([
      actor,
      result.fromUserId,
      ...this.activeMembers(result.conversationId).map((m) => m.userId),
    ]);
    return this.invitationView(result);
  }
  setRole(cid: string, actor: string, target: string, input: unknown) {
    const role = z
      .object({ role: z.enum(["admin", "member"]) })
      .strict()
      .parse(input).role;
    const result = this.store.transaction(() => {
      this.manager(cid, actor, true);
      const m = this.member(cid, target);
      if (m.role === "owner") throw conflict("群主身份请通过转让操作修改");
      const member = this.store.put<SocialMembership>("social_membership", {
          ...m,
          role,
        }),
        cancelled =
          role === "member"
            ? this.cancelPendingInvitations(
                this.store
                  .all<SocialInvitation>("social_invitation")
                  .filter(
                    (inv) =>
                      inv.conversationId === cid && inv.fromUserId === target,
                  ),
              )
            : [];
      return { member, cancelled };
    });
    this.notify([
      ...this.activeMembers(cid).map((m) => m.userId),
      ...result.cancelled.map((inv) => inv.toUserId),
    ]);
    return this.memberView(result.member);
  }
  transfer(cid: string, actor: string, input: unknown) {
    const target = z.object({ userId }).strict().parse(input).userId;
    this.store.transaction(() => {
      const owner = this.manager(cid, actor, true),
        m = this.member(cid, target);
      if (actor === target) throw conflict("请选择另一位群成员");
      this.store.put("social_membership", { ...owner, role: "admin" });
      this.store.put("social_membership", { ...m, role: "owner" });
      const c = this.conversation(cid, actor);
      this.store.put("social_conversation", { ...c, ownerId: target });
    });
    this.notify(this.activeMembers(cid).map((m) => m.userId));
    return this.detail(cid, actor);
  }
  leave(cid: string, actor: string) {
    return this.removeMember(cid, actor, actor);
  }
  removeMember(cid: string, actor: string, target: string) {
    const cancelled = this.store.transaction(() => {
      const c = this.mutable(cid, actor),
        self = this.member(cid, actor),
        member = this.member(cid, target);
      if (c.kind !== "group") throw conflict("私聊记录通过好友管理保留");
      if (actor !== target) {
        this.manager(cid, actor);
        if (
          member.role === "owner" ||
          (self.role === "admin" && member.role === "admin")
        )
          throw denied();
      }
      if (member.role === "owner") throw conflict("请先转让群主，或者解散群聊");
      this.store.put("social_membership", { ...member, leftAt: now() });
      for (const req of this.store.all<SocialHistoryRequest>(
        "social_history_request",
      ))
        if (req.membershipId === member.id && req.state === "pending")
          this.store.put("social_history_request", {
            ...req,
            state: "cancelled",
            decidedAt: now(),
          });
      return this.cancelPendingInvitations(
        this.store.all<SocialInvitation>("social_invitation").filter(
          (inv) => inv.conversationId === cid && inv.fromUserId === target,
        ),
      );
    });
    this.notify([
      target,
      ...this.activeMembers(cid).map((m) => m.userId),
      ...cancelled.map((inv) => inv.toUserId),
    ]);
    return { ok: true };
  }
  dissolve(cid: string, actor: string) {
    const cancelled = this.store.transaction(() => {
      this.manager(cid, actor, true);
      const c = this.conversation(cid, actor);
      this.store.put("social_conversation", { ...c, dissolvedAt: now() });
      const cancelled = this.cancelPendingInvitations(
        this.store.all<SocialInvitation>("social_invitation").filter(
          (inv) => inv.conversationId === cid,
        ),
      );
      for (const req of this.store.all<SocialHistoryRequest>(
        "social_history_request",
      ))
        if (req.conversationId === cid && req.state === "pending")
          this.store.put("social_history_request", {
            ...req,
            state: "cancelled",
            decidedAt: now(),
          });
      return cancelled;
    });
    this.notify([
      ...this.activeMembers(cid).map((m) => m.userId),
      ...cancelled.map((inv) => inv.toUserId),
    ]);
    return this.detail(cid, actor);
  }
  requestHistory(cid: string, actor: string) {
    const result = this.store.transaction(() => {
      const c = this.mutable(cid, actor),
        m = this.member(cid, actor);
      if (c.kind !== "group" || this.allHistory(m))
        throw conflict("你已经可以查看全部历史");
      const old = this.store
        .all<SocialHistoryRequest>("social_history_request")
        .find((r) => r.membershipId === m.id && r.state === "pending");
      if (old) return old;
      return this.store.put<SocialHistoryRequest>("social_history_request", {
        id: id(),
        conversationId: cid,
        membershipId: m.id,
        userId: actor,
        state: "pending",
        createdAt: now(),
      });
    });
    this.notify(
      this.activeMembers(cid)
        .filter((m) => m.role !== "member" || m.userId === actor)
        .map((m) => m.userId),
    );
    return result;
  }
  historyRequests(cid: string, actor: string) {
    this.conversation(cid, actor);
    const self = this.member(cid, actor);
    return this.store
      .all<SocialHistoryRequest>("social_history_request")
      .filter(
        (r) =>
          r.conversationId === cid &&
          (self.role !== "member" || r.membershipId === self.id) &&
          this.activeMembers(cid).some((m) => m.id === r.membershipId),
      );
  }
  decideHistory(
    cid: string,
    requestId: string,
    actor: string,
    action: "approve" | "reject" | "cancel",
  ) {
    const result = this.store.transaction(() => {
      const c = this.mutable(cid, actor),
        req = this.store.get<SocialHistoryRequest>(
          "social_history_request",
          requestId,
        );
      if (req.conversationId !== c.id) throw denied();
      const target = this.member(cid, req.userId);
      if (target.id !== req.membershipId) throw denied();
      if (action === "cancel") {
        if (req.userId !== actor) throw denied();
      } else this.manager(cid, actor);
      const state =
        action === "approve"
          ? "approved"
          : action === "reject"
            ? "rejected"
            : "cancelled";
      if (req.state === state) return req;
      if (req.state !== "pending") throw conflict("该申请已经处理");
      if (action === "approve" && !this.allHistory(target))
        this.store.put<SocialHistoryGrant>("social_history_grant", {
          id: id(),
          conversationId: cid,
          membershipId: target.id,
          userId: target.userId,
          grantedById: actor,
          createdAt: now(),
        });
      return this.store.put<SocialHistoryRequest>("social_history_request", {
        ...req,
        state,
        decidedAt: now(),
        decidedById: actor,
      });
    });
    this.notify([
      result.userId,
      ...this.activeMembers(cid)
        .filter((m) => m.role !== "member")
        .map((m) => m.userId),
    ]);
    return result;
  }
  setHistory(cid: string, actor: string, target: string, allow: boolean) {
    this.store.transaction(() => {
      this.manager(cid, actor);
      const m = this.member(cid, target);
      if (m.role === "owner") throw conflict("不能修改群主的历史范围");
      const grants = this.store
        .all<SocialHistoryGrant>("social_history_grant")
        .filter((g) => g.membershipId === m.id && !g.revokedAt);
      if (allow && !grants.length)
        this.store.put<SocialHistoryGrant>("social_history_grant", {
          id: id(),
          conversationId: cid,
          membershipId: m.id,
          userId: target,
          grantedById: actor,
          createdAt: now(),
        });
      if (!allow)
        for (const g of grants)
          this.store.put("social_history_grant", { ...g, revokedAt: now() });
      if (allow)
        for (const r of this.store.all<SocialHistoryRequest>(
          "social_history_request",
        ))
          if (r.membershipId === m.id && r.state === "pending")
            this.store.put("social_history_request", {
              ...r,
              state: "approved",
              decidedAt: now(),
              decidedById: actor,
            });
    });
    this.notify([
      target,
      ...this.activeMembers(cid)
        .filter((m) => m.role !== "member")
        .map((m) => m.userId),
    ]);
    return this.memberView(this.member(cid, target));
  }
}
