import multipart from "@fastify/multipart";
import sharp from "sharp";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, openSync, fstatSync, readFileSync, closeSync, realpathSync } from "node:fs";
import { lstat, open, rm, readdir, realpath } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { dirname, join, extname } from "node:path";
import type { Readable } from "node:stream";
import type { Store } from "./store.js";
import type { SocialAttachmentView, SocialMembership, SocialMessage } from "../../../packages/contracts/src/social.js";
import { SOCIAL_FILE_LIMITS as LIMITS, socialAttachmentRecordSchema, type SocialAttachmentRecord } from "../../../packages/contracts/src/social-files.js";
import { assertDevicePrivateDirectory, assertDevicePrivateFile, ensureDevicePrivateDirectory } from "../../worker/src/device-private-storage.js";

interface SocialAccess {
  member(conversationId: string, actor: string): SocialMembership;
  conversation(conversationId: string, actor: string): { dissolvedAt?: string };
  message(messageId: string, actor: string): SocialMessage;
}
interface AttachmentOptions { root?: string; userQuota?: number; serverQuota?: number; now?: () => number }
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const failure = (text = "附件缺失或校验失败，未提供文件", statusCode = 409) => Object.assign(Error(text), { statusCode });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const mimeByExtension: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".pdf": "application/pdf",
  ".zip": "application/zip", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** ZIP central-directory inspection only: no extraction or code execution. */
function inspectZip(bytes: Buffer, extension: string) {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) throw failure("文件内容与扩展名不一致", 400);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--)
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) throw failure("不支持分卷或不完整的 ZIP 文件", 400);
  const count = bytes.readUInt16LE(end + 10), size = bytes.readUInt32LE(end + 12), start = bytes.readUInt32LE(end + 16);
  if (!count || count > 4096 || count !== bytes.readUInt16LE(end + 8) || start + size !== end) throw failure("ZIP 文件清单不完整", 400);
  let position = start;
  const names = new Set<string>();
  for (let i = 0; i < count; i++) {
    if (position + 46 > end || bytes.readUInt32LE(position) !== 0x02014b50) throw failure("ZIP 文件清单不完整", 400);
    const flags = bytes.readUInt16LE(position + 8), compressed = bytes.readUInt32LE(position + 20),
      nameLength = bytes.readUInt16LE(position + 28), extra = bytes.readUInt16LE(position + 30), comment = bytes.readUInt16LE(position + 32), offset = bytes.readUInt32LE(position + 42);
    const next = position + 46 + nameLength + extra + comment;
    if (flags & 1 || next > end || offset + 30 > start || bytes.readUInt32LE(offset) !== 0x04034b50) throw failure("不支持加密或不完整的 ZIP 文件", 400);
    const dataStart = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    if (dataStart + compressed > start) throw failure("ZIP 文件内容不完整", 400);
    const name = bytes.subarray(position + 46, position + 46 + nameLength).toString("utf8");
    if (!name || /[\x00-\x1f\\]/.test(name) || name.startsWith("/") || name.includes(":" ) || name.split("/").some(p => p === "..") || names.has(name)) throw failure("ZIP 文件含无效路径", 400);
    names.add(name); position = next;
  }
  if (position !== end) throw failure("ZIP 文件清单不完整", 400);
  const officePart = extension === ".docx" ? "word/document.xml" : extension === ".xlsx" ? "xl/workbook.xml" : extension === ".pptx" ? "ppt/presentation.xml" : undefined;
  if (officePart && (!names.has("[Content_Types].xml") || !names.has(officePart))) throw failure("Office 文件内容与扩展名不一致", 400);
}

function validateContent(bytes: Buffer, extension: string) {
  if (extension === ".png") { if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw failure("图片内容与扩展名不一致", 400); }
  else if (extension === ".jpg" || extension === ".jpeg") { if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) throw failure("图片内容与扩展名不一致", 400); }
  else if (extension === ".webp") { if (bytes.length < 12 || bytes.subarray(0, 4).toString() !== "RIFF" || bytes.subarray(8, 12).toString() !== "WEBP" || bytes.readUInt32LE(4) + 8 !== bytes.length) throw failure("图片内容与扩展名不一致", 400); }
  else if (extension === ".pdf") { if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString("latin1"))) throw failure("PDF 文件内容不完整", 400); }
  else if ([".zip", ".docx", ".xlsx", ".pptx"].includes(extension)) inspectZip(bytes, extension);
  else {
    let text: string;
    try { text = new TextDecoder("utf8", { fatal: true }).decode(bytes); } catch { throw failure("文字文件须使用 UTF-8 编码", 400); }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw failure("文件不是支持的纯文本内容", 400);
  }
}

export class SocialAttachments {
  readonly root: string;
  private reservations = new Map<string, { actor: string; bytes: number }>();
  private cleanupPending?: Promise<void>;
  private clock: () => number;
  constructor(public store: Store, public social: SocialAccess, private options: AttachmentOptions = {}) {
    this.root = options.root ?? join(realpathSync(dirname(store.root)), "social-attachments"); this.clock = options.now ?? Date.now;
  }
  private record(key: string) {
    if (!uuid.test(key)) throw failure("附件不存在", 404);
    const parsed = socialAttachmentRecordSchema.safeParse(this.store.get("social_attachment", key));
    if (!parsed.success) throw failure();
    return parsed.data;
  }
  private currentMember(conversationId: string, actor: string, membershipId?: string) {
    const member = this.social.member(conversationId, actor);
    if (membershipId && member.id !== membershipId) throw failure("入群身份已变化，请重新上传", 409);
    return member;
  }
  private writable(conversationId: string, actor: string, membershipId?: string) {
    const member = this.currentMember(conversationId, actor, membershipId);
    if (this.social.conversation(conversationId, actor).dissolvedAt) throw failure("会话已解散，不能上传附件", 409);
    return member;
  }
  private authorize(record: SocialAttachmentRecord, actor: string) {
    if (record.state === "bound" && record.messageId) {
      const message = this.social.message(record.messageId, actor);
      if (message.conversationId !== record.conversationId || message.membershipId !== record.membershipId ||
          message.authorId !== record.uploaderId || !message.attachmentIds.includes(record.id)) throw failure();
    } else {
      if (record.state !== "ready" || actor !== record.uploaderId || Date.parse(record.expiresAt) <= this.clock()) throw failure("附件不存在", 404);
      this.currentMember(record.conversationId, actor, record.membershipId);
    }
  }
  private view(record: SocialAttachmentRecord): SocialAttachmentView {
    return { id: record.id, name: record.name, mime: record.mime, size: record.size, hash: record.hash, kind: record.kind,
      downloadUrl: `/api/social/attachments/${record.id}/download`,
      ...(record.previewHash ? { thumbnailUrl: `/api/social/attachments/${record.id}/preview` } : {}) };
  }
  private checkedDirectorySync(key: string) {
    if (!uuid.test(key)) throw failure();
    for (const path of [this.root, join(this.root, key)]) { const st = lstatSync(path); if (!st.isDirectory() || st.isSymbolicLink()) throw failure(); assertDevicePrivateDirectory(path); }
    return join(this.root, key);
  }
  private readSync(record: SocialAttachmentRecord, preview = false) {
    const directory = this.checkedDirectorySync(record.id), file = join(directory, preview ? "preview" : "original"),
      size = preview ? record.previewSize : record.size, expectedHash = preview ? record.previewHash : record.hash;
    if (!size || !expectedHash) throw failure("预览不存在", 404);
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== size) throw failure();
    assertDevicePrivateFile(file, before, LIMITS.file);
    const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(descriptor);
      if (!opened.isFile() || opened.nlink !== 1 || opened.size !== size || opened.ino !== before.ino || opened.dev !== before.dev) throw failure();
      const bytes = readFileSync(descriptor), after = lstatSync(file);
      if (bytes.length !== size || sha(bytes) !== expectedHash || after.ino !== before.ino || after.dev !== before.dev || after.isSymbolicLink() || after.nlink !== 1) throw failure();
      this.checkedDirectorySync(record.id); return bytes;
    } finally { closeSync(descriptor); }
  }
  private async checkedDirectory(key?: string) {
    await realpath(dirname(this.root));
    ensureDevicePrivateDirectory(this.root);
    const paths = key ? [this.root, join(this.root, key)] : [this.root];
    for (const path of paths) { const st = await lstat(path); if (!st.isDirectory() || st.isSymbolicLink()) throw failure(); assertDevicePrivateDirectory(path); }
    return key ? join(this.root, key) : this.root;
  }
  private reservedBytes(actor?: string) { return [...this.reservations.values()].filter(r => !actor || r.actor === actor).reduce((n, r) => n + r.bytes, 0); }
  private usedBytes(actor?: string) {
    const completed = this.store.all<SocialAttachmentRecord>("social_attachment").filter(r => !actor || r.uploaderId === actor).reduce((n, r) => n + r.size + (r.previewSize ?? 0), 0);
    const interrupted = this.store.all<{ id: string; uploaderId: string; bytes: number }>("social_attachment_upload")
      .filter(r => !this.reservations.has(r.id) && (!actor || r.uploaderId === actor)).reduce((n, r) => n + r.bytes, 0);
    return completed + interrupted;
  }
  private reserve(key: string, bytes: number) {
    const reserved = this.reservations.get(key); if (!reserved) throw failure();
    if (this.usedBytes(reserved.actor) + this.reservedBytes(reserved.actor) + bytes > (this.options.userQuota ?? LIMITS.user) ||
        this.usedBytes() + this.reservedBytes() + bytes > (this.options.serverQuota ?? LIMITS.server)) throw failure("附件存储空间不足，请先清理或联系负责人", 413);
    reserved.bytes += bytes;
    const upload = this.store.get<any>("social_attachment_upload", key);
    this.store.put("social_attachment_upload", { ...upload, bytes: reserved.bytes });
  }

  /** Streams to a private staging file; an incomplete upload never creates a message-visible record. */
  async upload(conversationId: string, actor: string, name: string, stream: Readable): Promise<SocialAttachmentView> {
    try { return await this.uploadChecked(conversationId, actor, name, stream); }
    catch (error) { stream.destroy(); throw error; }
  }
  private async uploadChecked(conversationId: string, actor: string, name: string, stream: Readable): Promise<SocialAttachmentView> {
    const member = this.writable(conversationId, actor), cleanName = name.normalize("NFC");
    if (!cleanName || cleanName.length > 180 || /[\x00-\x1f\x7f\/\\]/.test(cleanName) || cleanName === "." || cleanName === "..") throw failure("文件名无效", 400);
    const extension = extname(cleanName).toLowerCase(), mime = mimeByExtension[extension];
    if (!mime) throw failure("暂不支持这种文件类型", 400);
    const image = mime.startsWith("image/"), max = image ? LIMITS.image : LIMITS.file;
    await this.cleanup();
    // No await between quota check and reservation: all simultaneous requests see reserved bytes.
    if (this.reservations.size >= LIMITS.concurrent || [...this.reservations.values()].filter(r => r.actor === actor).length >= LIMITS.concurrent) throw failure("同时上传过多，请等待当前上传结束", 429);
    const key = randomUUID(); this.reservations.set(key, { actor, bytes: 0 });
    this.store.put("social_attachment_upload", { id: key, uploaderId: actor, conversationId, membershipId: member.id,
      bytes: 0, createdAt: new Date(this.clock()).toISOString(), expiresAt: new Date(this.clock() + LIMITS.ttl).toISOString() });
    let directory: string | undefined;
    try {
      await this.checkedDirectory(); directory = join(this.root, key);
      ensureDevicePrivateDirectory(directory); await this.checkedDirectory(key);
      const handle = await open(join(directory, "original"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      let size = 0;
      const digest = createHash("sha256");
      const timeout = setTimeout(() => stream.destroy(failure("上传超时，请手动重试", 408)), 60_000); timeout.unref();
      try {
        for await (const raw of stream) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw); size += chunk.length;
          if (size > max) throw failure(image ? "图片超过 10 MiB" : "文件超过 20 MiB", 413);
          this.reserve(key, chunk.length); digest.update(chunk);
          let offset = 0;
          while (offset < chunk.length) { const written = await handle.write(chunk, offset); if (!written.bytesWritten) throw failure(); offset += written.bytesWritten; }
        }
        if (!size || (stream as Readable & { truncated?: boolean }).truncated) throw failure("上传未完成或文件超出大小限制", 413);
        await handle.sync();
      } finally { clearTimeout(timeout); await handle.close(); }
      let record: SocialAttachmentRecord = { id: key, conversationId, uploaderId: actor, membershipId: member.id, state: "ready", name: cleanName,
        mime, size, hash: digest.digest("hex"), kind: image ? "image" : "file", createdAt: new Date(this.clock()).toISOString(), expiresAt: new Date(this.clock() + LIMITS.ttl).toISOString() };
      // Original bytes are read under the same bounded no-follow checks used at download time.
      const bytes = this.readSync({ ...record, kind: "file" }); validateContent(bytes, extension);
      if (image) {
        let preview: Buffer;
        try {
          const decoder = sharp(bytes, { limitInputPixels: LIMITS.pixels, failOn: "warning", sequentialRead: true });
          const metadata = await decoder.metadata();
          if ((metadata.pages ?? 1) !== 1 || !metadata.width || !metadata.height || metadata.width * metadata.height > LIMITS.pixels) throw failure("图片尺寸过大或为多帧图片", 400);
          // Decode all source pixels before resizing, catching corrupt tails and incomplete image streams.
          const decoded = await decoder.rotate().timeout({ seconds: 10 }).raw().toBuffer({ resolveWithObject: true });
          preview = await sharp(decoded.data, { raw: { width: decoded.info.width, height: decoded.info.height, channels: decoded.info.channels } })
            .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).timeout({ seconds: 10 }).toBuffer();
        } catch (error: any) { if (error.statusCode) throw error; throw failure("图片无法完整解码，请选择有效图片", 400); }
        if (preview.length > LIMITS.preview) throw failure("图片预览超出大小限制", 413);
        this.reserve(key, preview.length);
        const previewHandle = await open(join(directory, "preview"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try { await previewHandle.writeFile(preview); await previewHandle.sync(); } finally { await previewHandle.close(); }
        record = { ...record, previewSize: preview.length, previewHash: sha(preview) };
      }
      this.writable(conversationId, actor, member.id); this.checkedDirectorySync(key);
      // Re-read on completion: records never claim an unverified or substituted on-disk image.
      this.readSync(record); if (record.previewSize) this.readSync(record, true);
      socialAttachmentRecordSchema.parse(record);
      this.store.transaction(() => { this.store.delete("social_attachment_upload", key); this.store.put("social_attachment", record); });
      return this.view(record);
    } catch (error: any) {
      stream.destroy();
      let cleared = !directory;
      if (directory) try { await this.removeDirectory(key); cleared = true; } catch (cleanup: any) { if (cleanup.code === "ENOENT") cleared = true; }
      if (cleared) this.store.delete("social_attachment_upload", key);
      if (error.statusCode) throw error; throw failure("上传未完成，未发布附件", 400);
    } finally { this.reservations.delete(key); }
  }
  bind(conversationId: string, actor: string, messageId: string, ids: string[]) {
    if (ids.length > LIMITS.messageFiles || new Set(ids).size !== ids.length) throw failure("每条消息最多 5 个附件，不能重复", 400);
    if (!ids.length) return;
    const member = this.writable(conversationId, actor), message = this.store.get<SocialMessage>("social_message", messageId);
    if (message.conversationId !== conversationId || message.authorId !== actor || message.membershipId !== member.id || JSON.stringify(message.attachmentIds) !== JSON.stringify(ids)) throw failure();
    const records = ids.map(key => this.record(key));
    if (records.reduce((n, r) => n + r.size, 0) > LIMITS.messageBytes) throw failure("消息附件总计超过 50 MiB", 400);
    for (const record of records) {
      if (record.state !== "ready" || record.uploaderId !== actor || record.conversationId !== conversationId || record.membershipId !== member.id || Date.parse(record.expiresAt) <= this.clock()) throw failure("附件已失效或不属于当前会话", 409);
      try { this.readSync(record); if (record.previewHash) this.readSync(record, true); } catch { throw failure(); }
    }
    for (const record of records) this.store.put("social_attachment", { ...record, state: "bound", messageId });
  }
  visible(messageId: string, actor: string) {
    const message = this.social.message(messageId, actor);
    return message.attachmentIds.map(key => { const record = this.record(key); this.authorize(record, actor); return this.view(record); });
  }
  async read(key: string, actor: string, preview = false) {
    const record = this.record(key); this.authorize(record, actor);
    let bytes: Buffer;
    try {
      const directory = await this.checkedDirectory(key), path = join(directory, preview ? "preview" : "original"),
        size = preview ? record.previewSize : record.size, expectedHash = preview ? record.previewHash : record.hash;
      if (!size || !expectedHash) throw failure("预览不存在", 404);
      const before = await lstat(path);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== size) throw failure();
      assertDevicePrivateFile(path, before, LIMITS.file);
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== size || opened.ino !== before.ino || opened.dev !== before.dev) throw failure();
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      const after = await lstat(path);
      if (bytes.length !== size || sha(bytes) !== expectedHash || after.isSymbolicLink() || after.nlink !== 1 || after.ino !== before.ino || after.dev !== before.dev) throw failure();
      await this.checkedDirectory(key);
    } catch (error: any) { if (error.statusCode) throw error; throw failure(); }
    // Revocation or a membership change during disk reads must invalidate the prepared response.
    const current = this.record(key); this.authorize(current, actor);
    if (JSON.stringify(current) !== JSON.stringify(record)) throw failure();
    return { bytes, record };
  }
  async readPlainText(key: string, actor: string) {
    const initial = this.record(key);
    if (initial.state !== "bound" || ![".txt", ".md", ".csv"].includes(extname(initial.name).toLowerCase()) ||
        initial.mime !== mimeByExtension[extname(initial.name).toLowerCase()] || initial.size > 200 * 1024)
      throw failure("只能选择已发送的 TXT、Markdown 或 CSV 纯文本，最多 200 KiB", 400);
    const { bytes, record } = await this.read(key, actor);
    let content: string;
    try { content = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw failure("文字文件须使用 UTF-8 编码", 400); }
    if (content.includes("\0")) throw failure("文件不是支持的纯文本内容", 400);
    return { name: record.name, content, hash: record.hash };
  }
  private async removeDirectory(key: string) {
    if (!uuid.test(key)) throw failure();
    const directory = await this.checkedDirectory(key);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!["original", "preview"].includes(entry.name) || !entry.isFile() || entry.isSymbolicLink()) throw failure();
      const path = join(directory, entry.name), st = await lstat(path);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw failure();
    }
    await rm(directory, { recursive: true });
  }
  async cancel(key: string, actor: string) {
    let record: SocialAttachmentRecord;
    try { record = this.record(key); } catch (error: any) {
      // Repeated cancel is safe; a missing record cannot expose a file or create a message.
      if (error.statusCode === 404) return { cancelled: true };
      throw error;
    }
    if (record.uploaderId !== actor) throw failure("附件不存在", 404);
    if (record.state === "bound") throw failure("已发送的附件不能作为草稿取消", 409);
    if (record.state === "cancelled") return { cancelled: true };
    // Close synchronously before asynchronous removal, so a concurrent send cannot bind this record.
    this.store.put("social_attachment", { ...record, state: "cancelled" });
    try { await this.removeDirectory(key); } catch (error: any) { if (error.code !== "ENOENT") throw failure("附件已取消，文件清理待检查", 409); }
    this.store.delete("social_attachment", key);
    return { cancelled: true };
  }
  async cleanup() {
    if (this.cleanupPending) return this.cleanupPending;
    const pending = this.cleanupExpired(); this.cleanupPending = pending;
    try { await pending; } finally { if (this.cleanupPending === pending) this.cleanupPending = undefined; }
  }
  private async cleanupExpired() {
    for (const upload of this.store.all<{ id: string; expiresAt: string }>("social_attachment_upload")) {
      if (!uuid.test(upload.id) || this.reservations.has(upload.id) || Date.parse(upload.expiresAt) > this.clock()) continue;
      try { await this.removeDirectory(upload.id); } catch (error: any) { if (error.code !== "ENOENT") continue; }
      this.store.delete("social_attachment_upload", upload.id);
    }
    for (const record of this.store.all<SocialAttachmentRecord>("social_attachment")) {
      if (record.state === "bound" || record.messageId || (record.state === "ready" && Date.parse(record.expiresAt) > this.clock())) continue;
      const parsed = socialAttachmentRecordSchema.safeParse(record); if (!parsed.success) continue;
      this.store.put("social_attachment", { ...record, state: "cancelled" });
      try { await this.removeDirectory(record.id); } catch (error: any) { if (error.code !== "ENOENT") continue; }
      this.store.delete("social_attachment", record.id);
    }
  }
}

export async function registerSocialAttachmentRoutes(app: FastifyInstance, manager: SocialAttachments, userId: (req: any) => string) {
  await app.register(multipart, { limits: { fileSize: LIMITS.file, files: 1, fields: 0, parts: 1, fieldNameSize: 100 }, throwFileSizeLimit: true });
  await manager.cleanup();
  let closing = false;
  const uploads = new Map<IncomingMessage, { file?: Readable; settled: Promise<void> }>();
  let cleaning: Promise<void> | undefined;
  const cleanup = setInterval(() => {
    if (cleaning) return;
    cleaning = manager.cleanup().catch(() => { /* Incomplete cleanup retains accounting and never publishes or repeats uploads. */ })
      .finally(() => { cleaning = undefined; });
  }, 60 * 60 * 1000);
  cleanup.unref(); app.addHook("onClose", async () => { clearInterval(cleanup); await cleaning; });
  app.addHook("preClose", async () => {
    closing = true; clearInterval(cleanup);
    // Fastify closes sockets after preClose. Abort ours first, then wait for
    // the whole multipart route, including cancellation of a ready draft.
    const pending = [...uploads.entries()];
    for (const [request, upload] of pending) { upload.file?.destroy(); request.destroy(); }
    await Promise.all(pending.map(([, upload]) => upload.settled));
  });
  app.post<{ Params: { id: string } }>("/api/social/conversations/:id/attachments", { bodyLimit: LIMITS.file + 32768 }, async (req) => {
    if (closing) throw failure("服务正在停止，请手动重试上传", 503);
    let settled!: () => void;
    const active: { file?: Readable; settled: Promise<void> } = { settled: new Promise<void>(resolve => { settled = resolve; }) };
    uploads.set(req.raw, active);
    try {
      const actor = userId(req), parts = req.parts(); let result: SocialAttachmentView | undefined;
      try {
        for await (const part of parts) {
          if (part.type !== "file" || part.fieldname !== "file" || result) throw failure("请选择一个文件上传", 400);
          active.file = part.file;
          result = await manager.upload(req.params.id, actor, part.filename, part.file);
          if (closing) throw failure("服务正在停止，请手动重试上传", 503);
        }
        if (closing) throw failure("服务正在停止，请手动重试上传", 503);
        if (!result) throw failure("请选择文件", 400);
        return result;
      } catch (error: any) {
        if (result) await manager.cancel(result.id, actor).catch(() => {});
        if (error.statusCode) throw error; throw failure("上传未完成，请手动重试", 400);
      }
    } finally {
      uploads.delete(req.raw); settled();
    }
  });
  app.post<{ Params: { id: string } }>("/api/social/attachments/:id/cancel", async req => manager.cancel(req.params.id, userId(req)));
  for (const action of ["download", "preview"] as const) app.get<{ Params: { id: string } }>(`/api/social/attachments/:id/${action}`, async (req, reply) => {
    const { bytes, record } = await manager.read(req.params.id, userId(req), action === "preview");
    return reply.header("Cache-Control", "no-store, private").header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Content-Disposition", action === "preview" ? "inline" : `attachment; filename="file-${record.id}"; filename*=UTF-8''${encodeURIComponent(record.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())}`)
      .type(action === "preview" ? "image/webp" : "application/octet-stream").send(bytes);
  });
}
