import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { z } from "zod";
import { Store, id, now } from "./store.js";
import { DEFAULT_WORKSPACE_NAMES, type User } from "../../../packages/contracts/src/index.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const safeEqual = (left: string, right: string) =>
  left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const normalizeUsername = (value: string) => value.trim().normalize("NFC");
const usernameKey = (value: string) => normalizeUsername(value).toLowerCase();
const usernameSchema = z.string().max(128).transform(normalizeUsername).refine(
  (value) => {
    const length = Array.from(value).length;
    return length >= 2 && length <= 32 && /^[\p{Script=Han}a-zA-Z0-9_-]+$/u.test(value);
  },
  "用户名须为 2–32 位中文、英文、数字、_ 或 -",
);
const passwordSchema = z.string().max(256).refine(
  (value) => {
    const length = Array.from(value).length;
    return length >= 6 && length <= 128;
  },
  "密码须为 6–128 位",
);
const workspaceNameSchema = z.string().max(80).transform((value) => value.trim().normalize("NFC")).refine(
  (value) => Array.from(value).length >= 1 && Array.from(value).length <= 20 && !/[\p{Cc}\p{Cf}]/u.test(value),
  "入口名称须为 1–20 个可见字符，不能包含换行或控制字符",
);
const workspaceNamesSchema = z.object({ personal: workspaceNameSchema, shared: workspaceNameSchema }).strict();
interface Session {
  id: string;
  userId: string;
  csrf: string;
  expiresAt: string;
}
interface Bootstrap { id: string; tokenHash: string; createdAt: string }

export class Auth {
  private failures = new Map<string, { count: number; until: number; expiresAt: number }>();
  constructor(public store: Store, private clock = Date.now, private maxFailureKeys = 10000, public maxAccounts = 20) {}
  users() { return this.store.all<User>("user"); }
  findUserByUsername(username: string) { return this.users().find((user) => usernameKey(user.username) === usernameKey(username)); }
  publicUser(user: User) { return { id: user.id, username: user.username, createdAt: user.createdAt }; }
  selfUser(user: User) { return { ...this.publicUser(user), workspaceNames: { ...DEFAULT_WORKSPACE_NAMES, ...user.workspaceNames } }; }
  updateWorkspaceNames(userId: string, names: unknown) {
    const parsed = workspaceNamesSchema.parse(names);
    const user = this.store.get<User>("user", userId);
    return this.selfUser(this.store.put<User>("user", { ...user, workspaceNames: parsed }));
  }
  bootstrapNeeded() { return this.users().length === 0; }
  prepareBootstrap(testToken?: string) {
    if (!this.bootstrapNeeded()) return undefined;
    const token = testToken && testToken.length >= 32 ? testToken : randomBytes(24).toString("hex");
    this.store.put<Bootstrap>("bootstrap", { id: "owner", tokenHash: digest(token), createdAt: now() });
    return token;
  }
  bootstrap(token: string, username: string, password: string) {
    username = usernameSchema.parse(username);
    passwordSchema.parse(password);
    return this.store.transaction(() => {
      if (!this.bootstrapNeeded()) throw Object.assign(Error("初始化已完成"), { statusCode: 409 });
      const expected = this.store.get<Bootstrap>("bootstrap", "owner");
      if (!safeEqual(digest(token), expected.tokenHash)) throw Object.assign(Error("初始化凭证无效"), { statusCode: 403 });
      const salt = randomBytes(16).toString("hex");
      const user = this.store.put<User>("user", {
        id: "local-owner", username, salt,
        passwordHash: scryptSync(password, salt, 64).toString("hex"),
        createdAt: now(),
      });
      this.store.delete("bootstrap", "owner");
      return { user: this.selfUser(user), ...this.createSession(user.id) };
    });
  }
  registerInvited(username: string, password: string) {
    username = usernameSchema.parse(username);
    passwordSchema.parse(password);
    if (this.users().length >= this.maxAccounts) throw Object.assign(Error(`内测账号已满（最多 ${this.maxAccounts} 人）`), { statusCode: 409 });
    if (this.findUserByUsername(username))
      throw Object.assign(Error("用户名已存在"), { statusCode: 409 });
    const salt = randomBytes(16).toString("hex");
    return this.store.put<User>("user", {
      id: id(), username, salt,
      passwordHash: scryptSync(password, salt, 64).toString("hex"),
      createdAt: now(),
    });
  }
  login(username: string, password: string, remote = "local") {
    if (typeof username !== "string" || typeof password !== "string" || username.length > 100 || password.length > 256)
      throw Object.assign(Error("用户名或密码不正确"), { statusCode: 401 });
    const key = `${remote}:${usernameKey(username)}`;
    const now = this.clock();
    for (const [key, entry] of this.failures) if (entry.expiresAt <= now) this.failures.delete(key);
    const state = this.failures.get(key);
    if ((state && state.until > now) || (!state && this.failures.size >= this.maxFailureKeys)) throw Object.assign(Error("尝试过多，请稍后再试"), { statusCode: 429 });
    const user = this.findUserByUsername(username);
    const computed = scryptSync(String(password), user?.salt ?? "unlisted", 64).toString("hex");
    if (!user || user.disabledAt || !safeEqual(computed, user.passwordHash)) {
      const count = (state?.count ?? 0) + 1;
      this.failures.set(key, { count, until: count >= 5 ? now + 15 * 60_000 : 0, expiresAt: now + 15 * 60_000 });
      throw Object.assign(Error("用户名或密码不正确"), { statusCode: 401 });
    }
    this.failures.delete(key);
    return { user: this.selfUser(user), ...this.createSession(user.id) };
  }
  createSession(userId: string) {
    const token = randomBytes(32).toString("hex");
    const csrf = randomBytes(24).toString("hex");
    this.store.put<Session>("session", {
      id: digest(token), userId, csrf,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    return { token, csrf };
  }
  session(token: unknown) {
    if (typeof token !== "string" || token.length !== 64) return undefined;
    const record = this.store.all<Session>("session").find((s) => safeEqual(s.id, digest(token)));
    if (!record || Date.parse(record.expiresAt) <= Date.now()) return undefined;
    const user = this.users().find((u) => u.id === record.userId && !u.disabledAt);
    return user ? { user, record } : undefined;
  }
  revoke(token: unknown) {
    if (typeof token === "string" && token.length === 64) this.store.delete("session", digest(token));
  }
  revokeUser(userId: string) {
    for (const s of this.store.all<Session>("session")) if (s.userId === userId) this.store.delete("session", s.id);
  }
  csrfValid(session: Session, given: unknown) {
    return typeof given === "string" && safeEqual(session.csrf, given);
  }
  resetPassword(userId: string, password: string) {
    passwordSchema.parse(password);
    const user = this.store.get<User>("user", userId);
    const salt = randomBytes(16).toString("hex");
    this.store.put<User>("user", {
      ...user, salt, passwordHash: scryptSync(password, salt, 64).toString("hex"),
    });
    this.revokeUser(userId);
  }
}
