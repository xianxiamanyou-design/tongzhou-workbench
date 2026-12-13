import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync } from "node:fs";
import { readFile, writeFile, symlink, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import sharp from "sharp";
import { Store } from "../apps/server/src/store.js";
import { Auth } from "../apps/server/src/auth.js";
import { AccountInvitations } from "../apps/server/src/account-invitations.js";
import { Social } from "../apps/server/src/social.js";
import { SocialAttachments } from "../apps/server/src/social-attachments.js";
import { backup, restore } from "../scripts/backup.js";
import { assertDevicePrivateDirectory, assertDevicePrivateFile, ensureDevicePrivateDirectory } from "../apps/worker/src/device-private-storage.js";
import { SOCIAL_FILE_LIMITS } from "../packages/contracts/src/social-files.js";
import { DEFAULT_SOCIAL_LIMITS } from "../apps/server/src/social-limits.js";
import { setFixtureMode } from "./private-storage-fixture.js";
vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, copyFile: vi.fn(original.copyFile), writeFile: vi.fn(original.writeFile) };
});
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const restoreStageCodes = Object.freeze({
  legacy_mode_refused: "TZ_SOCIAL_RESTORE_LEGACY_MODE_REFUSED",
  root_acl: "TZ_SOCIAL_RESTORE_ROOT_ACL", id_acl: "TZ_SOCIAL_RESTORE_ID_ACL", file_acl: "TZ_SOCIAL_RESTORE_FILE_ACL",
  original_read: "TZ_SOCIAL_RESTORE_ORIGINAL_READ", preview_read: "TZ_SOCIAL_RESTORE_PREVIEW_READ",
});
async function restoreStage<T>(stage: keyof typeof restoreStageCodes, action: () => T | Promise<T>): Promise<T> {
  try { return await action(); }
  catch { throw Error(restoreStageCodes[stage]); } // Never forward an exception, path, bytes or dynamic detail.
}

async function fixture(image = false) {
  const area = mkdtempSync(join(tmpdir(), "tz-social-restore-")), root = join(area, "source"), store = new Store(join(root, "data"));
  const auth = new Auth(store), owner = auth.bootstrap(auth.prepareBootstrap()!, "群主甲", "fixture-password").user.id;
  const b = auth.registerInvited("朋友乙", "fixture-password").id, c = auth.registerInvited("朋友丙", "fixture-password").id, d = auth.registerInvited("朋友丁", "fixture-password").id;
  const social = new Social(store, auth), attachments = new SocialAttachments(store, social); social.attachments = attachments;
  for (const target of [b,c,d]) { const request = social.createFriendRequest(owner, { targetUserId: target, clientId: randomUUID() }); social.decideFriendRequest(request.id, target, "accept"); }
  const group = social.createConversation(owner, { kind: "group", title: "备份群聊", clientId: randomUUID() });
  const bytes = image ? await sharp({ create: { width: 8, height: 8, channels: 3, background: "#669977" } }).png().toBuffer() : Buffer.from("固定附件正文");
  const sent = await attachments.upload(group.id, owner, image ? "图片.png" : "文稿.txt", Readable.from([bytes]));
  const message = social.sendMessage(group.id, owner, { clientId: randomUUID(), text: "最初历史", attachmentIds: [sent.id] });
  const add = (target: string) => { const invite = social.invite(group.id, owner, { targetUserId: target, clientId: randomUUID() }); social.decideInvitation(invite.id, target, "accept"); };
  add(b); const request = social.requestHistory(group.id, b), approvedHistory = social.decideHistory(group.id, request.id, owner, "approve"); add(c); const pendingHistory = social.requestHistory(group.id, c);
  social.invite(group.id, owner, { targetUserId: d, clientId: randomUUID() }); social.createFriendRequest(b, { targetUserId: c, clientId: randomUUID() });
  const unsent = await attachments.upload(group.id, owner, image ? "未发送.png" : "未发送.txt", Readable.from([image ? bytes : Buffer.from("未发草稿")]));
  const projectId = randomUUID(); store.put("project", { id: projectId, ownerId: owner, name: "恢复项目", visibility: "shared" });
  store.put("project_user_invitation", { id: randomUUID(), projectId, fromUserId: owner, toUserId: d, state: "pending" });
  const accountInvitations = new AccountInvitations(auth, DEFAULT_SOCIAL_LIMITS), admission = accountInvitations.create(owner, { label: "恢复前待接受邀请" });
  expect(accountInvitations.preview(admission.token).capacityAvailable).toBe(true);
  store.put("social_work_preview", { id: randomUUID(), actorId: owner });
  store.put("social_work_result", { id: randomUUID(), actorId: owner });
  const interruptedId = randomUUID(); store.put("social_attachment_upload", { id: interruptedId, uploaderId: owner, bytes: 7, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  mkdirSync(join(root, "social-attachments", interruptedId), { mode: 0o700 }); writeFileSync(join(root, "social-attachments", interruptedId, "original"), "partial", { mode: 0o600 });
  const sessionCount = store.all("session").length; store.close();
  return { area, root, owner, b,c,d, group, sent, unsent, message, bytes, approvedHistory, pendingHistory, admission, interruptedId, sessionCount, backupRoot: join(area, "backup"), recoveredRoot: join(area, "recovered"),
    close: () => rmSync(area, { recursive: true, force: true }) };
}
function rewriteDatabaseManifest(root: string, modify: (db: DatabaseSync) => void) {
  const path = join(root, "data/workbench.sqlite"), db = new DatabaseSync(path); try { modify(db); } finally { db.close(); }
  const manifestPath = join(root, "manifest.json"), manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files.find((file: any) => file.path === "data/workbench.sqlite").hash = hash(readFileSync(path));
  writeFileSync(manifestPath, JSON.stringify(manifest));
}

describe("社交备份与恢复：准确文件、成员身份和权限", () => {
  it.each([false, true])("已发附件与图片预览恢复一致，未发和中断文件不备份：图片=%s", async image => {
    const f = await fixture(image); let restored: Store | undefined;
    try {
      if (process.platform === "win32") {
        const legacy = join(f.area, "legacy-mode-only"); mkdirSync(legacy, { mode: 0o700 });
        await restoreStage("legacy_mode_refused", () => expect(() => ensureDevicePrivateDirectory(legacy)).toThrow());
      }
      expect(existsSync(join(f.root, "social-attachments", f.unsent.id, "original"))).toBe(true);
      if (image) expect(existsSync(join(f.root, "social-attachments", f.unsent.id, "preview"))).toBe(true);
      await backup(f.root, f.backupRoot);
      if (process.platform === "win32") await restoreStage("root_acl", () => {
        ensureDevicePrivateDirectory(f.backupRoot);
        ensureDevicePrivateDirectory(join(f.backupRoot, "social-attachments"));
      });
      const manifest = JSON.parse(await readFile(join(f.backupRoot, "manifest.json"), "utf8"));
      expect(manifest.version).toBe(15);
      expect(manifest.files.some((file: any) => file.path.includes(f.unsent.id))).toBe(false);
      expect(manifest.files.some((file: any) => file.path.includes(f.interruptedId))).toBe(false);
      const copied = new DatabaseSync(join(f.backupRoot, "data/workbench.sqlite"), { readOnly: true });
      try { expect(copied.prepare("SELECT id FROM objects WHERE kind='session'").all()).toHaveLength(0); } finally { copied.close(); }
      const original = new DatabaseSync(join(f.root, "data/workbench.sqlite"), { readOnly: true });
      try { expect(original.prepare("SELECT id FROM objects WHERE kind='session'").all()).toHaveLength(f.sessionCount); } finally { original.close(); }
      await restore(f.backupRoot, f.recoveredRoot); restored = new Store(join(f.recoveredRoot, "data"));
      const social = new Social(restored, new Auth(restored)), attachments = new SocialAttachments(restored, social); social.attachments = attachments;
      expect(social.isFriend(f.owner, f.b)).toBe(true); expect(social.messages(f.group.id, f.b).items).toHaveLength(1); expect(social.messages(f.group.id, f.c).items).toHaveLength(0);
      const directory = join(f.recoveredRoot, "social-attachments", f.sent.id), originalFile = join(directory, "original");
      await restoreStage("root_acl", () => {
        // Existing roots are audited, never repaired; Windows also requires the
        // protected ACL used by SocialAttachments.checkedDirectory.
        if (process.platform === "win32") ensureDevicePrivateDirectory(f.recoveredRoot);
        ensureDevicePrivateDirectory(attachments.root);
        assertDevicePrivateDirectory(attachments.root);
      });
      await restoreStage("id_acl", () => assertDevicePrivateDirectory(directory));
      await restoreStage("file_acl", () => {
        assertDevicePrivateFile(originalFile, lstatSync(originalFile), SOCIAL_FILE_LIMITS.file);
        if (image) { const preview = join(directory, "preview"); assertDevicePrivateFile(preview, lstatSync(preview), SOCIAL_FILE_LIMITS.preview); }
      });
      await restoreStage("original_read", async () => { expect((await attachments.read(f.sent.id, f.b)).bytes.equals(f.bytes)).toBe(true); });
      await expect(attachments.read(f.sent.id, f.c)).rejects.toMatchObject({ statusCode: 404 });
      if (image) await restoreStage("preview_read", async () => { expect((await attachments.read(f.sent.id, f.b, true)).bytes.equals(await readFile(join(f.root, "social-attachments", f.sent.id, "preview")))).toBe(true); });
      expect(restored.all("social_attachment")).toHaveLength(1); expect(restored.all("social_attachment_upload")).toHaveLength(0);
      expect(restored.all("social_work_preview")).toHaveLength(0); expect(restored.all("social_work_result")).toHaveLength(0); expect(restored.all("session")).toHaveLength(0);
      for (const kind of ["friend_request", "social_invitation", "social_history_request", "project_user_invitation"]) expect(restored.all<any>(kind).some(r => r.state === "pending")).toBe(false);
      expect(restored.all<any>("account_invitation")).toMatchObject([{ state: "revoked", tokenHash: "" }]);
      expect(restored.get("social_history_request", f.approvedHistory.id)).toEqual(f.approvedHistory);
      expect(restored.get("social_history_request", f.pendingHistory.id)).toEqual({ ...f.pendingHistory, state: "cancelled", decidedAt: expect.any(String) });
      expect(() => social.decideHistory(f.group.id, f.pendingHistory.id, f.owner, "approve")).toThrow("该申请已经处理");
      expect(social.messages(f.group.id, f.c).items).toHaveLength(0);
      const renewed = social.requestHistory(f.group.id, f.c);
      expect(renewed.id).not.toBe(f.pendingHistory.id); expect(renewed.membershipId).toBe(f.pendingHistory.membershipId); expect(renewed.state).toBe("pending");
      social.decideHistory(f.group.id, renewed.id, f.c, "cancel");
      const invitations = new AccountInvitations(new Auth(restored), DEFAULT_SOCIAL_LIMITS), usersBefore = restored.all("user").length;
      expect(() => invitations.preview(f.admission.token)).toThrow("邀请不存在、已失效或无权访问");
      expect(() => invitations.accept({ token: f.admission.token, username: "旧邀请不应建号", password: "fixture-password" })).toThrow("邀请不存在、已失效或无权访问");
      expect(restored.all("user")).toHaveLength(usersBefore);
      for (const id of [f.unsent.id, f.interruptedId]) expect(existsSync(join(f.recoveredRoot, "social-attachments", id))).toBe(false);
      await expect(attachments.read(f.unsent.id, f.owner)).rejects.toMatchObject({ statusCode: 404, message: "记录不存在" });
      await expect(attachments.read(f.interruptedId, f.owner)).rejects.toMatchObject({ statusCode: 404, message: "记录不存在" });
      expect(restored.all("run")).toHaveLength(0);
    } finally { restored?.close(); f.close(); }
  }, process.platform === "win32" ? 90_000 : 20_000); // Bound repeated real NTFS audits; production operation deadlines stay unchanged.
  it("退群后旧历史许可不赋予再次入群身份，恢复后仍不可见旧附件", async () => {
    const f = await fixture(); let source: Store | undefined, recovered: Store | undefined;
    try {
      source = new Store(join(f.root, "data")); const social = new Social(source, new Auth(source));
      const oldMember = social.member(f.group.id, f.b); social.leave(f.group.id, f.b);
      const invite = social.invite(f.group.id, f.owner, { targetUserId: f.b, clientId: randomUUID() }); social.decideInvitation(invite.id, f.b, "accept");
      expect(social.member(f.group.id, f.b).id).not.toBe(oldMember.id); source.close(); source = undefined;
      await backup(f.root, f.backupRoot); await restore(f.backupRoot, f.recoveredRoot); recovered = new Store(join(f.recoveredRoot, "data"));
      const recoveredSocial = new Social(recovered, new Auth(recovered)), attachments = new SocialAttachments(recovered, recoveredSocial);
      expect(recoveredSocial.messages(f.group.id, f.b).items).toHaveLength(0);
      await expect(attachments.read(f.sent.id, f.b)).rejects.toMatchObject({ statusCode: 404 });
    } finally { source?.close(); recovered?.close(); f.close(); }
  });
  it("即使重写备份清单，也拒绝附件与数据库固定哈希不符", async () => {
    const f = await fixture(); try {
      await backup(f.root, f.backupRoot); const path = `social-attachments/${f.sent.id}/original`, changed = Buffer.from("伪造相同文件");
      await writeFile(join(f.backupRoot, path), changed);
      const manifestPath = join(f.backupRoot, "manifest.json"), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.files.find((file: any) => file.path === path).hash = hash(changed); await writeFile(manifestPath, JSON.stringify(manifest));
      await expect(restore(f.backupRoot, f.recoveredRoot)).rejects.toThrow("社交记录");
    } finally { f.close(); }
  });
  it.each(["membership", "message", "history", "missing"])("拒绝成员/消息/历史许可/附件引用篡改：%s", async kind => {
    const f = await fixture(); try {
      await backup(f.root, f.backupRoot);
      rewriteDatabaseManifest(f.backupRoot, db => {
        const targetKind = kind === "membership" ? "social_attachment" : kind === "history" ? "social_history_grant" : "social_message";
        const row = db.prepare("SELECT id,body FROM objects WHERE kind=? LIMIT 1").get(targetKind) as { id: string; body: string };
        const value = JSON.parse(row.body);
        if (kind === "membership") value.membershipId = randomUUID();
        if (kind === "message") value.authorId = f.c;
        if (kind === "history") value.userId = f.c;
        if (kind === "missing") value.attachmentIds = [];
        db.prepare("UPDATE objects SET body=? WHERE id=?").run(JSON.stringify(value), row.id);
      });
      await expect(restore(f.backupRoot, f.recoveredRoot)).rejects.toThrow("社交记录");
    } finally { f.close(); }
  });
  it.each(["membership", "message", "history", "missing", "message-reference"])("源库社交引用损坏但附件字节完整时，备份在创建目标前拒绝：%s", async kind => {
    const f = await fixture();
    try {
      const sourcePath = join(f.root, "data/workbench.sqlite"), db = new DatabaseSync(sourcePath);
      try {
        const targetKind = kind === "membership" || kind === "message-reference" ? "social_attachment" : kind === "history" ? "social_history_grant" : "social_message";
        const row = (kind === "history"
          ? db.prepare("SELECT id,body FROM objects WHERE kind=? LIMIT 1").get(targetKind)
          : db.prepare("SELECT id,body FROM objects WHERE kind=? AND id=?").get(targetKind, targetKind === "social_attachment" ? f.sent.id : f.message.id)) as { id: string; body: string };
        const value = JSON.parse(row.body);
        if (kind === "membership") value.membershipId = randomUUID();
        if (kind === "message") value.authorId = f.c;
        if (kind === "history") value.userId = f.c;
        if (kind === "missing") value.attachmentIds = [];
        if (kind === "message-reference") value.messageId = randomUUID();
        db.prepare("UPDATE objects SET body=? WHERE id=?").run(JSON.stringify(value), row.id);
      } finally { db.close(); }
      const sourceBefore = readFileSync(sourcePath), attachmentPath = join(f.root, "social-attachments", f.sent.id, "original");
      expect(readFileSync(attachmentPath)).toEqual(f.bytes);
      await expect(backup(f.root, f.backupRoot)).rejects.toThrow("社交记录");
      expect(existsSync(f.backupRoot)).toBe(false);
      expect(readFileSync(sourcePath)).toEqual(sourceBefore);
      expect(readFileSync(attachmentPath)).toEqual(f.bytes);
    } finally { f.close(); }
  });
  it("源校验后复制出的数据库引用损坏时，备份不生成成功清单且保留原数据", async () => {
    const f = await fixture(), original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const sourcePath = join(f.root, "data/workbench.sqlite"), sourceBefore = readFileSync(sourcePath);
    let changedCopy = false;
    vi.mocked(copyFile).mockImplementation(async (from, to, mode) => {
      await original.copyFile(from, to, mode);
      if (from === sourcePath && to === join(f.backupRoot, "data/workbench.sqlite")) {
        const db = new DatabaseSync(to);
        try {
          const row = db.prepare("SELECT body FROM objects WHERE id=? AND kind='social_message'").get(f.message.id) as { body: string };
          const message = JSON.parse(row.body);
          db.prepare("UPDATE objects SET body=? WHERE id=?").run(JSON.stringify({ ...message, attachmentIds: [] }), f.message.id);
          changedCopy = true;
        } finally { db.close(); }
      }
    });
    try {
      await expect(backup(f.root, f.backupRoot)).rejects.toThrow("社交记录");
      expect(changedCopy).toBe(true);
      expect(existsSync(join(f.backupRoot, "data/workbench.sqlite"))).toBe(true);
      expect(existsSync(join(f.backupRoot, "manifest.json"))).toBe(false);
      expect(readFileSync(sourcePath)).toEqual(sourceBefore);
      expect(readFileSync(join(f.root, "social-attachments", f.sent.id, "original"))).toEqual(f.bytes);
    } finally { vi.mocked(copyFile).mockImplementation(original.copyFile); f.close(); }
  });
  it("副本关系仍合法但数据库在复制后改变时，不以旧哈希发布成功备份", async () => {
    const f = await fixture(), original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const sourcePath = join(f.root, "data/workbench.sqlite"), sourceBefore = readFileSync(sourcePath);
    let changedCopy = false;
    vi.mocked(writeFile).mockImplementation(async (...args) => {
      await original.writeFile(...args);
      if (args[0] === join(f.backupRoot, "social-attachments", f.sent.id, "original")) {
        const db = new DatabaseSync(join(f.backupRoot, "data/workbench.sqlite"));
        try {
          const row = db.prepare("SELECT body FROM objects WHERE id=? AND kind='social_message'").get(f.message.id) as { body: string };
          const message = JSON.parse(row.body);
          db.prepare("UPDATE objects SET body=? WHERE id=?").run(JSON.stringify({ ...message, text: message.text + "副本意外变化" }), f.message.id);
          changedCopy = true;
        } finally { db.close(); }
      }
    });
    try {
      await expect(backup(f.root, f.backupRoot)).rejects.toThrow("备份数据库在校验期间发生变化");
      expect(changedCopy).toBe(true);
      expect(existsSync(join(f.backupRoot, "manifest.json"))).toBe(false);
      expect(readFileSync(sourcePath)).toEqual(sourceBefore);
      expect(readFileSync(join(f.root, "social-attachments", f.sent.id, "original"))).toEqual(f.bytes);
    } finally { vi.mocked(writeFile).mockImplementation(original.writeFile); f.close(); }
  });
  it("原附件遭到篡改时备份即拒绝，保留原数据与原目录", async () => {
    const f = await fixture(); try {
      await writeFile(join(f.root, "social-attachments", f.sent.id, "original"), "changed");
      await expect(backup(f.root, f.backupRoot)).rejects.toThrow("社交附件");
      expect(existsSync(f.backupRoot)).toBe(false); expect(existsSync(join(f.root, "data/workbench.sqlite"))).toBe(true);
    } finally { f.close(); }
  });
  it("仍接受旧v12白名单备份，已有账号和数据无需重新创建", async () => {
    const area = mkdtempSync(join(tmpdir(), "tz-backup-old-")), root = join(area, "source"), store = new Store(join(root, "data")); let restored: Store | undefined;
    try {
      store.put("user", { id: "old-user", username: "旧账号" }); store.close();
      const backupRoot = join(area, "backup"); await backup(root, backupRoot);
      const manifest = JSON.parse(await readFile(join(backupRoot, "manifest.json"), "utf8")); manifest.version = 12; await writeFile(join(backupRoot, "manifest.json"), JSON.stringify(manifest));
      const target = join(area, "restored"); await restore(backupRoot, target); restored = new Store(join(target, "data"));
      expect(restored.get<any>("user", "old-user").username).toBe("旧账号");
    } finally { restored?.close(); rmSync(area, { recursive: true, force: true }); }
  });
  it("新备份目标保持私有，已有宽权限目录和断链目标均拒绝且不覆盖", async () => {
    const area = mkdtempSync(join(tmpdir(), "tz-backup-fresh-")), root = join(area, "source"), store = new Store(join(root, "data"));
    store.put("user", { id: "source-owner", username: "目标保护合成账号" }); store.close();
    try {
      const existing = join(area, "existing"), backupRoot = join(area, "backup"), broken = join(area, "broken"), marker = join(existing, "keep.txt");
      mkdirSync(existing); writeFileSync(marker, "existing-target-preserved"); setFixtureMode(existing, 0o755);
      const sourceBefore = readFileSync(join(root, "data/workbench.sqlite"));
      await expect(backup(root, existing)).rejects.toThrow("不存在的新目录");
      await backup(root, backupRoot); assertDevicePrivateDirectory(backupRoot);
      await expect(restore(backupRoot, existing)).rejects.toThrow("不存在的新目录");
      expect(() => assertDevicePrivateDirectory(existing)).toThrow(); expect(readFileSync(marker, "utf8")).toBe("existing-target-preserved");
      await symlink(join(area, "missing"), broken, process.platform === "win32" ? "junction" : "dir");
      await expect(restore(backupRoot, broken)).rejects.toThrow("不存在的新目录"); expect(lstatSync(broken).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(root, "data/workbench.sqlite"))).toEqual(sourceBefore);
    } finally { rmSync(area, { recursive: true, force: true }); }
  }, process.platform === "win32" ? 90_000 : 20_000);
});
