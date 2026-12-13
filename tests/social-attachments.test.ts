import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, writeFile, unlink, symlink, link, stat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import Fastify from "fastify";
import sharp from "sharp";
import { Store } from "../apps/server/src/store.js";
import { SocialAttachments, registerSocialAttachmentRoutes } from "../apps/server/src/social-attachments.js";
import { SOCIAL_FILE_LIMITS } from "../packages/contracts/src/social-files.js";
import type { SocialAttachmentRecord } from "../packages/contracts/src/social-files.js";
import type { SocialMembership, SocialMessage } from "../packages/contracts/src/social.js";
import { deliveryZip } from "../apps/server/src/export-download.js";

// Ordered multi-file fixtures perform repeated real PowerShell 5.1 ACL audits.
// Only the fixture budget changes; upload/decode deadlines stay in production.
const multiFileFixtureBudget = process.platform === "win32" ? 120_000 : 20_000;
const attachmentFixtureStageCodes = Object.freeze({
  limit_rejection: "TZ_SOCIAL_ATTACHMENT_LIMIT_REJECTION",
  bind_ownership: "TZ_SOCIAL_ATTACHMENT_BIND_OWNERSHIP",
  reservation_wait: "TZ_SOCIAL_ATTACHMENT_RESERVATION_WAIT",
  parallel_limit: "TZ_SOCIAL_ATTACHMENT_PARALLEL_LIMIT",
  parallel_finish: "TZ_SOCIAL_ATTACHMENT_PARALLEL_FINISH",
  continue_upload: "TZ_SOCIAL_ATTACHMENT_CONTINUE_UPLOAD",
});
async function attachmentFixtureStage<T>(stage: keyof typeof attachmentFixtureStageCodes, action: () => T | Promise<T>): Promise<T> {
  try { return await action(); }
  catch { throw Error(attachmentFixtureStageCodes[stage]); } // Publish only this fixed stage; never forward the original exception.
}

function fixture(options: { userQuota?: number; serverQuota?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tz-social-files-")), store = new Store(join(root, "data"));
  let time = Date.now();
  const members = new Map<string, SocialMembership>(["a", "b", "c"].map((userId, i) => [userId, {
    id: `member-${userId}`, userId, conversationId: "group", joinedSeq: i === 2 ? 2 : 0,
    joinedAt: new Date(time).toISOString(), role: i === 0 ? "owner" : "member",
  }]));
  let dissolved = false; const history = new Set<string>();
  const access = {
    member(conversationId: string, actor: string) {
      const member = members.get(actor);
      if (!member || member.leftAt || conversationId !== "group") throw Object.assign(Error("会话不可访问"), { statusCode: 404 });
      return member;
    },
    conversation(conversationId: string, actor: string) { this.member(conversationId, actor); return dissolved ? { dissolvedAt: new Date(time).toISOString() } : {}; },
    message(messageId: string, actor: string) {
      const message = store.get<SocialMessage>("social_message", messageId), member = this.member(message.conversationId, actor);
      if (message.seq <= member.joinedSeq && !history.has(member.id)) throw Object.assign(Error("消息不可访问"), { statusCode: 404 });
      return message;
    },
  };
  const manager = new SocialAttachments(store, access, { ...options, now: () => time });
  const upload = (name = "中文 文件.txt", bytes: Buffer = Buffer.from("中文正文"), actor = "a") => manager.upload("group", actor, name, Readable.from([bytes]));
  const send = (ids: string[], actor = "a", seq?: number) => store.transaction(() => {
    const message: SocialMessage = { id: randomUUID(), conversationId: "group", membershipId: members.get(actor)!.id, authorId: actor,
      clientId: randomUUID(), inputHash: "a".repeat(64), seq: seq ?? (Math.max(0, ...store.all<SocialMessage>("social_message").map(m => m.seq)) + 1), text: "", attachmentIds: ids, createdAt: new Date(time).toISOString() };
    store.put("social_message", message); manager.bind("group", actor, message.id, ids); return message;
  });
  return { root, store, members, access, manager, history, upload, send, advance: (ms: number) => { time += ms; }, dissolve: () => { dissolved = true; },
    close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

describe("社交附件：独立私有存储，零模型", () => {
  it("中文名称及原字节哈希保存，未发送仅上传者可见，发送后成员可下载", async () => {
    const f = fixture(); try {
      const attachment = await f.upload();
      expect(attachment).toMatchObject({ name: "中文 文件.txt", mime: "text/plain", kind: "file" });
      expect((await f.manager.read(attachment.id, "a")).bytes.toString()).toBe("中文正文");
      await expect(f.manager.read(attachment.id, "b")).rejects.toMatchObject({ statusCode: 404 });
      expect(f.store.all("social_message")).toHaveLength(0);
      const message = f.send([attachment.id]);
      expect(f.manager.visible(message.id, "b")).toEqual([attachment]);
      expect((await f.manager.read(attachment.id, "b")).bytes.toString()).toBe("中文正文");
      expect(f.store.all("run")).toHaveLength(0);
      if (process.platform !== "win32") expect((await stat(join(f.manager.root, attachment.id, "original"))).mode & 0o777).toBe(0o600);
    } finally { f.close(); }
  });
  it("历史许可、退出与再次入群同一消息规则，旧下载地址立即失效", async () => {
    const f = fixture(); try {
      const attachment = await f.upload(); f.send([attachment.id]);
      await expect(f.manager.read(attachment.id, "c")).rejects.toMatchObject({ statusCode: 404 });
      f.history.add("member-c"); expect((await f.manager.read(attachment.id, "c")).bytes.length).toBeGreaterThan(0);
      f.history.delete("member-c"); await expect(f.manager.read(attachment.id, "c")).rejects.toMatchObject({ statusCode: 404 });
      f.members.get("b")!.leftAt = new Date().toISOString();
      await expect(f.manager.read(attachment.id, "b")).rejects.toMatchObject({ statusCode: 404 });
      f.members.set("c", { ...f.members.get("c")!, id: "new-membership-c" }); f.history.add("member-c");
      await expect(f.manager.read(attachment.id, "c")).rejects.toMatchObject({ statusCode: 404 });
    } finally { f.close(); }
  });
  it("读取期间撤权时不返回已准备的文件", async () => {
    const f = fixture(); try {
      const attachment = await f.upload(); f.send([attachment.id]); const original = f.access.message.bind(f.access); let count = 0;
      vi.spyOn(f.access, "message").mockImplementation((key, actor) => { const message = original(key, actor); if (++count === 1) f.members.get(actor)!.leftAt = new Date().toISOString(); return message; });
      await expect(f.manager.read(attachment.id, "b")).rejects.toMatchObject({ statusCode: 404 }); expect(count).toBe(1);
    } finally { f.close(); }
  });
  it("解码完整PNG生成去元数据WebP缩略图，普通文件不可预览", async () => {
    const f = fixture(); try {
      const image = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#447788" } }).png().toBuffer();
      const attachment = await f.upload("图片.png", image);
      expect(attachment.thumbnailUrl).toBe(`/api/social/attachments/${attachment.id}/preview`);
      const preview = await f.manager.read(attachment.id, "a", true), info = await sharp(preview.bytes).metadata();
      expect(info).toMatchObject({ format: "webp", width: 32, height: 24 }); expect(info.exif).toBeUndefined();
      const text = await f.upload(); await expect(f.manager.read(text.id, "a", true)).rejects.toMatchObject({ statusCode: 404 });
    } finally { f.close(); }
  });
  it.each([
    ["jpeg", "中文照片.jpg", "image/jpeg"],
    ["webp", "中文照片.webp", "image/webp"],
  ] as const)("真实 %s 图片原字节可下载，预览完整解码且不携带元数据", async (format, name, mime) => {
    const f = fixture(); try {
      const source = sharp({ create: { width: 64, height: 48, channels: 3, background: "#447788" } }).withMetadata();
      const bytes = await (format === "jpeg" ? source.jpeg() : source.webp()).toBuffer();
      expect((await sharp(bytes).metadata()).exif).toBeDefined();
      const attachment = await f.upload(name, bytes);
      expect(attachment).toMatchObject({ name, mime, kind: "image", hash: createHash("sha256").update(bytes).digest("hex") });
      expect((await f.manager.read(attachment.id, "a")).bytes.equals(bytes)).toBe(true);
      await expect(f.manager.read(attachment.id, "b")).rejects.toMatchObject({ statusCode: 404 });
      f.send([attachment.id]);
      expect((await f.manager.read(attachment.id, "b")).bytes.equals(bytes)).toBe(true);
      const preview = (await f.manager.read(attachment.id, "b", true)).bytes;
      const decoded = await sharp(preview).raw().toBuffer({ resolveWithObject: true });
      expect(decoded.info).toMatchObject({ width: 64, height: 48 });
      const info = await sharp(preview).metadata();
      expect(info.format).toBe("webp"); expect(info.exif).toBeUndefined(); expect(info.icc).toBeUndefined();
      expect(f.store.all("run")).toHaveLength(0);
    } finally { f.close(); }
  }, multiFileFixtureBudget);
  it("图片头和尺寸可识别但像素尾部损坏时拒绝，且没有可发送的半个附件", async () => {
    const f = fixture(); try {
      const complete = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#447788" } }).png().toBuffer();
      const damaged = complete.subarray(0, complete.length - 16);
      expect(await sharp(damaged, { failOn: "warning" }).metadata()).toMatchObject({ width: 32, height: 24 });
      await expect(f.upload("头有效尾损坏.png", damaged)).rejects.toMatchObject({ statusCode: 400 });
      expect(f.store.all("social_attachment")).toHaveLength(0);
      expect(f.store.all("social_attachment_upload")).toHaveLength(0);
      expect(f.store.all("social_message")).toHaveLength(0);
    } finally { f.close(); }
  }, multiFileFixtureBudget);
  it("压缩后很小但超过2000万像素的有效图片仍拒绝", async () => {
    const f = fixture(); try {
      const bytes = await sharp({ create: { width: 5001, height: 4000, channels: 3, background: "#ffffff" } }).png().toBuffer();
      expect(bytes.length).toBeLessThan(SOCIAL_FILE_LIMITS.image);
      expect(await sharp(bytes).metadata()).toMatchObject({ width: 5001, height: 4000 });
      await expect(f.upload("超像素限制.png", bytes)).rejects.toMatchObject({ statusCode: 400 });
      expect(f.store.all("social_attachment")).toHaveLength(0);
      expect(f.store.all("social_attachment_upload")).toHaveLength(0);
    } finally { f.close(); }
  }, multiFileFixtureBudget);
  it.each([
    ["fake.png", Buffer.from("not-an-image")], ["tail.png", Buffer.from([137,80,78,71,13,10,26,10])],
    ["fake.jpg", Buffer.from([255,216,255,0])], ["not.webp", Buffer.from("RIFF0000WEBP")],
    ["bad.pdf", Buffer.from("%PDF-1.4 no-eof")], ["binary.txt", Buffer.from([0,1,2])],
    ["bad.md", Buffer.from([0xff,0xfe])], ["script.exe", Buffer.from("MZ")], ["vector.svg", Buffer.from("<svg/>")],
    ["../path.txt", Buffer.from("text")], ["path\\file.txt", Buffer.from("text")],
  ])("拒绝错误类型、无效内容和危险名称 %s", async (name, bytes) => {
    const f = fixture(); try { await expect(f.upload(name as string, bytes as Buffer)).rejects.toMatchObject({ statusCode: 400 }); expect(f.store.all("social_attachment")).toHaveLength(0); expect(f.store.all("social_attachment_upload")).toHaveLength(0); }
    finally { f.close(); }
  });
  it("ZIP及Office只核验清单，不解压；伪Office和尾部篡改被拒绝", async () => {
    const f = fixture(); try {
      const zip = deliveryZip([{ path: "file.txt", bytes: Buffer.from("inside") }], new Date().toISOString());
      expect(await f.upload("资料.zip", zip)).toMatchObject({ mime: "application/zip" });
      await expect(f.upload("伪文稿.docx", zip)).rejects.toThrow("Office");
      const office = deliveryZip([{ path: "[Content_Types].xml", bytes: Buffer.from("<Types/>") }, { path: "word/document.xml", bytes: Buffer.from("<document/>") }], new Date().toISOString());
      expect(await f.upload("文稿.docx", office)).toMatchObject({ kind: "file" });
      await expect(f.upload("损坏.zip", Buffer.concat([zip, Buffer.from("tail")]))).rejects.toThrow("ZIP");
      expect(existsSync(join(f.root, "file.txt"))).toBe(false);
    } finally { f.close(); }
  }, multiFileFixtureBudget);
  it.each([
    ["中文表格.xlsx", "xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/></workbook>', "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["中文演示.pptx", "ppt/presentation.xml", '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst/></p:presentation>', "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ])("%s 通过结构核验并按原字节下载，不解压或执行内容", async (name, mainPart, content, mime) => {
    const f = fixture(); try {
      const bytes = deliveryZip([
        { path: "[Content_Types].xml", bytes: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
        { path: mainPart, bytes: Buffer.from(content) },
      ], new Date().toISOString());
      const attachment = await f.upload(name, bytes);
      expect(attachment).toMatchObject({ name, mime, kind: "file", hash: createHash("sha256").update(bytes).digest("hex") });
      expect(attachment.thumbnailUrl).toBeUndefined();
      f.send([attachment.id]);
      expect((await f.manager.read(attachment.id, "b")).bytes.equals(bytes)).toBe(true);
      await expect(f.manager.read(attachment.id, "b", true)).rejects.toMatchObject({ statusCode: 404 });
      expect(existsSync(join(f.root, mainPart))).toBe(false);
      expect(f.store.all("run")).toHaveLength(0);
    } finally { f.close(); }
  }, multiFileFixtureBudget);
  it("文件与图片严格限制大小，消息总量/重复/他人/错会话附件均不能绑定", async () => {
    const f = fixture(); try {
      await attachmentFixtureStage("limit_rejection", async () => {
        await expect(f.upload("large.txt", Buffer.alloc(SOCIAL_FILE_LIMITS.file + 1, 65))).rejects.toMatchObject({ statusCode: 413 });
        await expect(f.upload("large.png", Buffer.alloc(SOCIAL_FILE_LIMITS.image + 1, 65))).rejects.toMatchObject({ statusCode: 413 });
      });
      await attachmentFixtureStage("bind_ownership", async () => {
        const own = await f.upload(); expect(() => f.send([own.id, own.id])).toThrow("不能重复");
        const other = await f.upload("other.txt", Buffer.from("other"), "b"); expect(() => f.send([other.id])).toThrow("不属于");
        const wrong = f.store.get<SocialAttachmentRecord>("social_attachment", own.id); f.store.put("social_attachment", { ...wrong, conversationId: "wrong" });
        expect(() => f.send([own.id])).toThrow("不属于"); expect(f.store.all("social_message")).toHaveLength(0);
      });
    } finally { f.close(); }
  }, multiFileFixtureBudget);
  it("发送绑定校验失败回滚消息，已绑定附件不能再次发送或取消", async () => {
    const f = fixture(); try {
      const own = await f.upload(); const message = f.send([own.id]);
      expect(() => f.send([own.id])).toThrow("失效"); await expect(f.manager.cancel(own.id, "a")).rejects.toThrow("已发送");
      expect(f.store.all("social_message")).toHaveLength(1); expect(f.manager.visible(message.id, "a")).toHaveLength(1);
    } finally { f.close(); }
  });
  it("磁盘篡改、缺失、符号链接和硬链接不能下载或用于发送", async () => {
    const f = fixture(); try {
      const own = await f.upload(), file = join(f.manager.root, own.id, "original"), outside = join(f.root, "outside.txt");
      await writeFile(file, "同尺寸？"); await expect(f.manager.read(own.id, "a")).rejects.toThrow("校验失败");
      expect(() => f.send([own.id])).toThrow("校验失败");
      await unlink(file); await expect(f.manager.read(own.id, "a")).rejects.toThrow("校验失败");
      await writeFile(outside, "中文正文"); await symlink(outside, file, "file"); await expect(f.manager.read(own.id, "a")).rejects.toThrow("校验失败");
      await unlink(file); await link(outside, file); await expect(f.manager.read(own.id, "a")).rejects.toThrow("校验失败");
      expect(await readFile(outside, "utf8")).toBe("中文正文");
    } finally { f.close(); }
  });
  it("24小时只清理未发附件，已发文件保留；退群再加入不能发送旧草稿", async () => {
    const f = fixture(); try {
      const sent = await f.upload(), pending = await f.upload(); f.send([sent.id]);
      f.members.set("a", { ...f.members.get("a")!, id: "new-membership-a" });
      expect(() => f.send([pending.id])).toThrow("失效");
      f.advance(SOCIAL_FILE_LIMITS.ttl + 1); await f.manager.cleanup();
      expect(existsSync(join(f.manager.root, sent.id))).toBe(true); expect(existsSync(join(f.manager.root, pending.id))).toBe(false);
      expect(f.store.all("social_attachment")).toHaveLength(1);
    } finally { f.close(); }
  });
  it("并发清理共用一次删除，定时清理在服务关闭前结束", async () => {
    const f = fixture(), app = Fastify();
    try {
      const draft = await f.upload(); f.advance(SOCIAL_FILE_LIMITS.ttl + 1);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const remove = (f.manager as any).removeDirectory.bind(f.manager);
      const deleting = vi.spyOn(f.manager as any, "removeDirectory").mockImplementation(async (...args: unknown[]) => { await gate; return remove(...args); });
      const first = f.manager.cleanup(), second = f.manager.cleanup();
      await Promise.resolve(); expect(deleting).toHaveBeenCalledTimes(1);
      release(); await Promise.all([first, second]); expect(f.store.all("social_attachment")).toHaveLength(0);
      expect(existsSync(join(f.manager.root, draft.id))).toBe(false); deleting.mockRestore();

      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      await registerSocialAttachmentRoutes(app, f.manager, () => "a"); await app.ready();
      let finish!: () => void;
      const running = new Promise<void>(resolve => { finish = resolve; });
      const sweeping = vi.spyOn(f.manager, "cleanup").mockReturnValue(running);
      vi.advanceTimersByTime(60 * 60 * 1000); expect(sweeping).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60 * 60 * 1000); expect(sweeping).toHaveBeenCalledTimes(1);
      let closed = false; const closing = app.close().then(() => { closed = true; });
      await Promise.resolve(); expect(closed).toBe(false); finish(); await closing; expect(closed).toBe(true);
      vi.advanceTimersByTime(60 * 60 * 1000); expect(sweeping).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); await app.close(); f.close(); }
  });
  it.skipIf(process.platform === "win32")("已有公开附件目录或文件权限不能被接受为私有存储", async () => {
    const f = fixture(); try {
      const attachment = await f.upload(), directory = join(f.manager.root, attachment.id), original = join(directory, "original");
      await chmod(original, 0o644); await expect(f.manager.read(attachment.id, "a")).rejects.toThrow("校验失败");
      expect(() => f.send([attachment.id])).toThrow("校验失败"); await chmod(original, 0o600);
      await chmod(directory, 0o755); await expect(f.manager.read(attachment.id, "a")).rejects.toThrow("校验失败"); await chmod(directory, 0o700);
      await chmod(f.manager.root, 0o755); await expect(f.upload()).rejects.toThrow("上传未完成");
      expect(f.store.all("social_attachment_upload")).toHaveLength(0); await chmod(f.manager.root, 0o700);
    } finally { f.close(); }
  });
  it("取消与发送竞态先关闭记录，取消释放空间，配额按真实流入字节预留", async () => {
    const f = fixture({ userQuota: 12, serverQuota: 20 }); try {
      const own = await f.upload("tiny.txt", Buffer.from("1234567890"));
      await expect(f.upload("tiny.txt", Buffer.from("123"))).rejects.toMatchObject({ statusCode: 413 });
      expect((await f.manager.cancel(own.id, "a")).cancelled).toBe(true);
      expect(await f.upload("tiny.txt", Buffer.from("123"))).toMatchObject({ size: 3 });
      expect(() => f.send([own.id])).toThrow();
      expect((await f.manager.cancel(own.id, "a")).cancelled).toBe(true);
    } finally { f.close(); }
  });
  it("拒绝文件类型或成员权限时立即关闭输入流，不产生预留记录", async () => {
    const f = fixture(); try {
      for (const [name, actor] of [["script.exe", "a"], ["file.txt", "outsider"]]) {
        const stream = new PassThrough();
        await expect(f.manager.upload("group", actor!, name!, stream)).rejects.toMatchObject({ statusCode: actor === "a" ? 400 : 404 });
        expect(stream.destroyed).toBe(true); expect(f.store.all("social_attachment_upload")).toHaveLength(0);
      }
    } finally { f.close(); }
  });
  it("服务器配额跨用户汇总，图片缩略图也计入用户配额", async () => {
    const f = fixture({ userQuota: 8, serverQuota: 10 }); try {
      const own = await f.upload("a.txt", Buffer.from("123456"));
      await expect(f.upload("b.txt", Buffer.from("12345"), "b")).rejects.toMatchObject({ statusCode: 413 });
      expect(await f.upload("b.txt", Buffer.from("1234"), "b")).toMatchObject({ size: 4 });
      await f.manager.cancel(own.id, "a"); expect(await f.upload("a.txt", Buffer.from("123456"))).toMatchObject({ size: 6 });
    } finally { f.close(); }
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#224466" } }).png().toBuffer();
    const image = fixture({ userQuota: png.length, serverQuota: 1024 }); try {
      await expect(image.upload("image.png", png)).rejects.toMatchObject({ statusCode: 413 });
      expect(image.store.all("social_attachment")).toHaveLength(0); expect(image.store.all("social_attachment_upload")).toHaveLength(0);
    } finally { image.close(); }
  }, multiFileFixtureBudget);
  it("断流和完成前撤权不生成附件，清理预留和临时文件", async () => {
    const f = fixture(); try {
      async function* broken() { yield Buffer.from("partial"); throw Error("network disconnected"); }
      await expect(f.manager.upload("group", "a", "partial.txt", Readable.from(broken()))).rejects.toThrow("上传未完成");
      const stream = new PassThrough(), waiting = f.manager.upload("group", "a", "partial.txt", stream);
      stream.end("file"); f.members.get("a")!.leftAt = new Date().toISOString();
      await expect(waiting).rejects.toMatchObject({ statusCode: 404 });
      expect(f.store.all("social_attachment")).toHaveLength(0); expect(f.store.all("social_attachment_upload")).toHaveLength(0);
    } finally { f.close(); }
  });
  it.each(["文件正文未传完", "文件已完整但请求尾部未传完"] as const)("真实HTTP连接中断：%s，清理草稿并允许满配额重传", async stage => {
    const f = fixture({ userQuota: 16, serverQuota: 16 }), app = Fastify();
    const observedWithin = process.platform === "win32" ? 40_000 : 5_000;
    let incoming: IncomingMessage | undefined, interrupted: ClientRequest | undefined, retry: ClientRequest | undefined,
      retryResponse: IncomingMessage | undefined, responseReceived = false;
    const activeUploads: { stream: Readable; pending: Promise<unknown> }[] = [], upload = f.manager.upload.bind(f.manager);
    const observedUploads = vi.spyOn(f.manager, "upload").mockImplementation((...args) => {
      const pending = upload(...args); activeUploads.push({ stream: args[3], pending });
      void pending.catch(() => {}); return pending;
    });
    app.addHook("onRequest", async req => { incoming ??= req.raw; });
    try {
      await registerSocialAttachmentRoutes(app, f.manager, () => "a");
      const base = await app.listen({ host: "127.0.0.1", port: 0 });
      const boundary = "tongzhou-real-http-interruption";
      const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="interrupted.txt"\r\nContent-Type: text/plain\r\n\r\n`);
      const file = Buffer.from("partial"), ending = Buffer.from(`\r\n--${boundary}--\r\n`);
      // The second case ends the file stream but leaves multipart parsing
      // awaiting the rest of the boundary. It must cancel an already-ready draft.
      const sent = stage === "文件正文未传完" ? Buffer.concat([header, file])
        : Buffer.concat([header, file, Buffer.from(`\r\n--${boundary}`)]);
      interrupted = httpRequest(new URL("/api/social/conversations/group/attachments", base), {
        method: "POST", agent: false, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": header.length + file.length + ending.length },
      }, response => { responseReceived = true; response.resume(); });
      const clientClosed = new Promise<void>(resolve => interrupted!.once("close", resolve));
      interrupted.on("error", () => { /* The deliberate socket abort has no response to read. */ });
      interrupted.write(sent);
      let attachmentId = "";
      await vi.waitFor(() => {
        if (stage === "文件正文未传完") {
          const uploads = f.store.all<{ id: string; bytes: number }>("social_attachment_upload");
          expect(uploads).toHaveLength(1); expect(uploads[0]!.bytes).toBe(file.length); attachmentId = uploads[0]!.id;
        } else {
          const drafts = f.store.all<SocialAttachmentRecord>("social_attachment");
          expect(drafts).toHaveLength(1); expect(drafts[0]).toMatchObject({ state: "ready", size: file.length }); attachmentId = drafts[0]!.id;
        }
        expect(existsSync(join(f.manager.root, attachmentId, "original"))).toBe(true);
      }, { timeout: observedWithin, interval: 25 });
      expect(responseReceived).toBe(false); expect(incoming!.complete).toBe(false);
      interrupted.destroy(); await clientClosed;
      await vi.waitFor(() => {
        expect(incoming!.aborted).toBe(true);
        expect(f.store.all("social_attachment_upload")).toHaveLength(0);
        expect(f.store.all("social_attachment")).toHaveLength(0);
        expect(f.store.all("social_message")).toHaveLength(0);
        expect(readdirSync(f.manager.root)).toEqual([]);
      }, { timeout: observedWithin, interval: 25 });
      // A real subsequent request uses the entire fixture quota. Any retained
      // bytes from the aborted request would reject this upload.
      const retryFile = Buffer.from("1234567890abcdef"), retryBody = Buffer.concat([header, retryFile, ending]);
      const retried = await new Promise<{ status: number | undefined; body: Buffer }>((resolve, reject) => {
        retry = httpRequest(new URL("/api/social/conversations/group/attachments", base), {
          method: "POST", agent: false, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": retryBody.length },
        }, response => {
          retryResponse = response;
          const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(Buffer.from(chunk)));
          response.on("aborted", () => reject(Error("后续上传响应中断")));
          response.on("error", reject); response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
        });
        retry.setTimeout(observedWithin, () => retry!.destroy(Error("后续上传请求超时")));
        retry.on("error", reject); retry.end(retryBody);
      });
      expect(retried.status).toBe(200);
      const attachment = JSON.parse(retried.body.toString());
      expect(attachment).toMatchObject({ size: retryFile.length, hash: createHash("sha256").update(retryFile).digest("hex") });
      expect(attachment.id).not.toBe(attachmentId);
      expect((await f.manager.read(attachment.id, "a")).bytes.equals(retryFile)).toBe(true);
      await expect(f.manager.read(attachment.id, "b")).rejects.toMatchObject({ statusCode: 404 });
      expect(f.store.all("social_attachment_upload")).toHaveLength(0);
      expect(f.store.all("social_attachment")).toHaveLength(1);
      expect(f.store.all("social_message")).toHaveLength(0); expect(f.store.all("run")).toHaveLength(0);
      await f.manager.cancel(attachment.id, "a"); expect(readdirSync(f.manager.root)).toEqual([]);
    } finally {
      interrupted?.destroy(); retry?.destroy(); retryResponse?.destroy();
      for (const active of activeUploads) active.stream.destroy();
      await Promise.allSettled(activeUploads.map(active => active.pending));
      try { await app.close(); } finally { observedUploads.mockRestore(); f.close(); }
    }
  }, multiFileFixtureBudget);
  it.each(["文件头未传完", "文件正文未传完", "文件已完整但请求尾部未传完"] as const)("正常关闭真实HTTP半上传：%s，关闭等待清理完成", async stage => {
    const f = fixture(), app = Fastify({ forceCloseConnections: true });
    const observedWithin = process.platform === "win32" ? 40_000 : 5_000;
    let incoming: IncomingMessage | undefined, client: ClientRequest | undefined, response: IncomingMessage | undefined;
    let clientClosed = false, appClosed = false, removalStarted = false, partsStarted = false, receivedBodyBytes = 0, closing: Promise<void> | undefined;
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>(resolve => { releaseRemoval = resolve; });
    // Hold the real directory deletion so an early app.close() cannot pass merely
    // because request destruction happened to clean up quickly on this machine.
    const cleanupManager = f.manager as unknown as { removeDirectory(id: string): Promise<void> };
    const removeDirectory = cleanupManager.removeDirectory.bind(cleanupManager);
    const removals: Promise<void>[] = [];
    const observedRemoval = vi.spyOn(cleanupManager, "removeDirectory").mockImplementation(id => {
      removalStarted = true;
      const pending = removalGate.then(() => removeDirectory(id)); removals.push(pending); return pending;
    });
    const activeUploads: { stream: Readable; pending: Promise<unknown> }[] = [], upload = f.manager.upload.bind(f.manager);
    const observedUploads = vi.spyOn(f.manager, "upload").mockImplementation((...args) => {
      const pending = upload(...args); activeUploads.push({ stream: args[3], pending });
      void pending.catch(() => {}); return pending;
    });
    app.addHook("onRequest", async req => { incoming = req.raw; });
    app.addHook("preHandler", async req => {
      const parseParts = req.parts.bind(req);
      req.parts = options => {
        partsStarted = true;
        const parts = parseParts(options);
        req.raw.on("data", chunk => { receivedBodyBytes += chunk.length; });
        return parts;
      };
    });
    try {
      await registerSocialAttachmentRoutes(app, f.manager, () => "a");
      const base = await app.listen({ host: "127.0.0.1", port: 0 });
      const boundary = "tongzhou-real-http-normal-close";
      const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="partial.txt"\r\nContent-Type: text/plain\r\n\r\n`);
      const file = Buffer.alloc(64 * 1024, "a"), ending = Buffer.from(`\r\n--${boundary}--\r\n`);
      const expectedFileSize = stage === "文件已完整但请求尾部未传完" ? file.length : 1024 * 1024;
      const sent = stage === "文件头未传完" ? Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="partial`)
        : stage === "文件正文未传完" ? Buffer.concat([header, file])
        : Buffer.concat([header, file, Buffer.from(`\r\n--${boundary}`)]);
      client = httpRequest(new URL("/api/social/conversations/group/attachments", base), {
        method: "POST", agent: false, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": header.length + expectedFileSize + ending.length },
      }, received => { response = received; received.resume(); });
      client.on("error", () => { /* Normal server close ends this unfinished request. */ });
      client.once("close", () => { clientClosed = true; }); client.write(sent);
      let attachmentId = "";
      await vi.waitFor(async () => {
        expect(partsStarted).toBe(true); expect(receivedBodyBytes).toBe(sent.length);
        if (stage === "文件头未传完") {
          expect(activeUploads).toHaveLength(0);
          expect(f.store.all("social_attachment_upload")).toHaveLength(0);
          expect(f.store.all("social_attachment")).toHaveLength(0);
          expect(existsSync(f.manager.root) ? readdirSync(f.manager.root) : []).toEqual([]);
          return;
        } else if (stage === "文件正文未传完") {
          const uploads = f.store.all<{ id: string; bytes: number }>("social_attachment_upload");
          expect(uploads).toHaveLength(1); expect(uploads[0]!.bytes).toBe(file.length); attachmentId = uploads[0]!.id;
          expect(f.store.all("social_attachment")).toHaveLength(0);
        } else {
          const drafts = f.store.all<SocialAttachmentRecord>("social_attachment");
          expect(drafts).toHaveLength(1); expect(drafts[0]).toMatchObject({ state: "ready", size: file.length }); attachmentId = drafts[0]!.id;
        }
        expect((await stat(join(f.manager.root, attachmentId, "original"))).size).toBe(file.length);
      }, { timeout: observedWithin, interval: 25 });
      expect(incoming!.complete).toBe(false); expect(response).toBeUndefined();
      expect(f.store.all("social_message")).toHaveLength(0); expect(removalStarted).toBe(false);
      // No client destroy, fake time, or fixture cleanup is involved in closing.
      closing = app.close().then(() => { appClosed = true; });
      await vi.waitFor(() => {
        expect(clientClosed).toBe(true);
        if (stage === "文件头未传完") expect(appClosed).toBe(true);
        else expect(removalStarted).toBe(true);
      }, { timeout: observedWithin, interval: 25 });
      if (stage !== "文件头未传完") {
        expect(appClosed).toBe(false); expect(existsSync(join(f.manager.root, attachmentId, "original"))).toBe(true);
      }
      releaseRemoval(); await closing;
      expect(incoming!.aborted).toBe(true);
      expect(f.store.all("social_attachment_upload")).toHaveLength(0);
      expect(f.store.all("social_attachment")).toHaveLength(0);
      expect(f.store.all("social_message")).toHaveLength(0); expect(f.store.all("run")).toHaveLength(0);
      expect(existsSync(f.manager.root) ? readdirSync(f.manager.root) : []).toEqual([]);
    } finally {
      releaseRemoval(); client?.destroy(); response?.destroy();
      for (const active of activeUploads) active.stream.destroy();
      await Promise.allSettled(activeUploads.map(active => active.pending));
      await Promise.allSettled(removals);
      try { await (closing ?? app.close()); }
      finally { observedRemoval.mockRestore(); observedUploads.mockRestore(); f.close(); }
    }
  }, multiFileFixtureBudget);
  it("仅允许两条并发上传，流等待时配额可见，结束后可以继续", async () => {
    const f = fixture(); const first = new PassThrough(), second = new PassThrough();
    try {
      const a = f.manager.upload("group", "a", "1.txt", first), b = f.manager.upload("group", "b", "2.txt", second);
      await attachmentFixtureStage("reservation_wait", async () => {
        // Bound only fixture observation around real synchronous NTFS audits.
        if (process.platform === "win32") await vi.waitFor(() => expect(f.store.all("social_attachment_upload")).toHaveLength(2), { timeout: 40_000 });
        else await vi.waitFor(() => expect(f.store.all("social_attachment_upload")).toHaveLength(2));
      });
      await attachmentFixtureStage("parallel_limit", async () => {
        await expect(f.upload()).rejects.toMatchObject({ statusCode: 429 });
      });
      first.end("one"); second.end("two");
      await attachmentFixtureStage("parallel_finish", () => Promise.all([a,b]));
      await attachmentFixtureStage("continue_upload", async () => {
        expect(await f.upload()).toMatchObject({ kind: "file" });
      });
    } finally { first.destroy(); second.destroy(); f.close(); }
  }, multiFileFixtureBudget);
  it("HTTP使用附件下载及受限图片预览，响应不缓存、不执行内容", async () => {
    const f = fixture(), app = Fastify();
    await registerSocialAttachmentRoutes(app, f.manager, req => { const actor = req.headers["x-test-user"]; if (!actor) throw Object.assign(Error("请登录"), { statusCode: 401 }); return String(actor); });
    try {
      const body = Buffer.from('--test\r\nContent-Disposition: form-data; name="file"; filename="hello.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--test--\r\n');
      const posted = await app.inject({ method: "POST", url: "/api/social/conversations/group/attachments", headers: { "content-type": "multipart/form-data; boundary=test", "x-test-user": "a" }, payload: body });
      expect(posted.statusCode, posted.body).toBe(200); const attachment = posted.json();
      expect((await app.inject({ url: attachment.downloadUrl })).statusCode).toBe(401);
      expect((await app.inject({ url: attachment.downloadUrl, headers: { "x-test-user": "b" } })).statusCode).toBe(404);
      const downloaded = await app.inject({ url: attachment.downloadUrl, headers: { "x-test-user": "a" } });
      expect(downloaded.statusCode).toBe(200); expect(downloaded.body).toBe("hello");
      expect(downloaded.headers["content-type"]).toBe("application/octet-stream"); expect(downloaded.headers["content-disposition"]).toContain("attachment");
      expect(downloaded.headers["cache-control"]).toContain("no-store"); expect(downloaded.headers["content-security-policy"]).toContain("sandbox");
    } finally { await app.close(); f.close(); }
  });
});
