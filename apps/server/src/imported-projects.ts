import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { FileEntry, ImportedFile, ImportedSnapshot, Project, TestResult } from "../../../packages/contracts/src/index.js";
import type { Engine } from "./engine.js";
import type { Collab } from "./collab.js";
import { hash, redact, runTests, securePath } from "./files.js";
import { id, now } from "./store.js";

const MAX_FILES = 500;
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const MAX_ASSET = 2 * 1024 * 1024;
const MAX_SCOPE = 30;
const MAX_SCOPE_BYTES = 256 * 1024;
const blockedSegments = new Set(["node_modules", "dist", "build", "coverage", "target", "__pycache__", ".git"]);
const assetExt = /\.(?:png|jpe?g|webp|gif|ico|woff2?)$/i;
const secretName = /(?:^|\/)(?:\.env(?:\..*)?|id_(?:rsa|ed25519)|credentials(?:\.[^/]*)?|.*\.(?:pem|p12|pfx|key))$/i;
const secretBody = /-----BEGIN [^-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY)-----|(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[A-Za-z0-9_/-]{12,}/i;
const uploadSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000).default(""),
  files: z.array(z.object({ path: z.string().min(1).max(500), data: z.string() }).strict()).min(1).max(MAX_FILES),
}).strict();
type Upload = z.infer<typeof uploadSchema>;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const error = (message: string, code = 400) => Object.assign(Error(message), { statusCode: code });

/** Validate every path again at the server boundary; browser-provided paths are never filesystem authority. */
export function importedPath(path: string) {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes(":") || path.includes("\0") || path.length > 400)
    throw error("文件路径不安全");
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\x00-\x1f\x7f]/.test(part)))
    throw error("文件路径不安全");
  return path.normalize("NFC");
}
function assertChildPath(root: string, target: string) {
  const child = relative(root, target);
  if (!child || child === ".." || child.startsWith(".." + sep) || isAbsolute(child))
    throw error("文件路径越界");
}
function excludedPath(path: string) {
  const parts = path.split("/");
  if (parts.some((part) => part.startsWith(".") || blockedSegments.has(part))) return "隐藏文件或构建缓存";
  if (secretName.test(path)) return "疑似凭据文件";
  return undefined;
}
function assetLooksValid(path: string, bytes: Buffer) {
  if (/\.png$/i.test(path)) return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  if (/\.jpe?g$/i.test(path)) return bytes[0] === 0xff && bytes[1] === 0xd8;
  if (/\.gif$/i.test(path)) return bytes.subarray(0, 4).toString("ascii") === "GIF8";
  if (/\.webp$/i.test(path)) return bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  if (/\.ico$/i.test(path)) return bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]));
  if (/\.woff2$/i.test(path)) return bytes.subarray(0, 4).toString("ascii") === "wOF2";
  if (/\.woff$/i.test(path)) return bytes.subarray(0, 4).toString("ascii") === "wOFF";
  return false;
}
function decoded(data: string) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
    throw error("上传文件编码无效");
  return Buffer.from(data, "base64");
}
function classify(raw: unknown) {
  const input: Upload = uploadSchema.parse(raw);
  const accepted: { meta: ImportedFile; bytes: Buffer }[] = [];
  const excluded: { path: string; reason: string }[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const file of input.files) {
    const path = importedPath(file.path);
    if (seen.has(path)) throw error("文件夹包含重复文件路径");
    seen.add(path);
    const reason = excludedPath(path);
    if (reason) { excluded.push({ path, reason }); continue; }
    const bytes = decoded(file.data);
    if (assetExt.test(path)) {
      if (bytes.length > MAX_ASSET || !assetLooksValid(path, bytes)) {
        excluded.push({ path, reason: "静态资源超限或格式不符" });
        continue;
      }
      total += bytes.length;
      accepted.push({ meta: { path, hash: digest(bytes), size: bytes.length, kind: "asset" }, bytes });
      continue;
    }
    if (bytes.length > MAX_TEXT) { excluded.push({ path, reason: "文本文件超过 256 KiB" }); continue; }
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { excluded.push({ path, reason: "非 UTF-8 文本或不支持的二进制" }); continue; }
    if (content.includes("\0")) { excluded.push({ path, reason: "包含二进制内容" }); continue; }
    if (redact(content) !== content || secretBody.test(content)) {
      excluded.push({ path, reason: "疑似包含凭据" }); continue;
    }
    total += bytes.length;
    accepted.push({ meta: { path, hash: digest(bytes), size: bytes.length, kind: "text" }, bytes });
  }
  if (total > MAX_TOTAL) throw error("可导入文件合计超过 20 MiB，请选择较小工程");
  if (!accepted.length) throw error("没有可导入的安全文件");
  accepted.sort((a, b) => a.meta.path.localeCompare(b.meta.path));
  const files = accepted.map((x) => x.meta);
  const profiles: ImportedSnapshot["profiles"] = [];
  const pkg = accepted.find((x) => x.meta.path === "package.json");
  if (pkg && files.some((f) => f.path.startsWith("tests/") && f.path.endsWith(".test.mjs"))) {
    try {
      const json = JSON.parse(pkg.bytes.toString("utf8"));
      if (!Object.keys(json.dependencies ?? {}).length && !Object.keys(json.devDependencies ?? {}).length)
        profiles.push("node_test");
    } catch { /* Invalid package.json is not a runnable Node profile. */ }
  }
  if (files.some((f) => f.path === "index.html" && f.kind === "text")) profiles.push("static");
  const rootHash = hash(JSON.stringify(files.map(({ path, hash }) => ({ path, hash }))));
  const previewHash = hash(JSON.stringify({ rootHash, excluded: excluded.map(({ path, reason }) => ({ path, reason })), submitted: input.files.map((file) => ({ path: file.path, hash: hash(file.data) })) }));
  return { input, accepted, excluded, files, profiles, rootHash, previewHash, bytes: total };
}

export class ImportedProjects {
  private confirming = new Set<string>();
  constructor(public engine: Engine, public collab: Collab) {}
  get store() { return this.engine.store; }
  preview(raw: unknown) {
    const result = classify(raw);
    return { hash: result.previewHash, sourceHash: result.rootHash, accepted: result.files, excluded: result.excluded, profiles: result.profiles, bytes: result.bytes,
      warning: "只会复制列出的安全文件；原文件夹不会被修改。检测无法保证发现所有私人资料，请在确认前检查清单。" };
  }
  async confirm(actor: string, raw: unknown) {
    const d = z.object({ requestId: z.guid(), previewHash: z.string().length(64), upload: uploadSchema }).strict().parse(raw);
    const previous = this.store.all<any>("import_request").find((item) => item.id === d.requestId);
    if (previous) {
      if (previous.ownerId !== actor || previous.previewHash !== d.previewHash) throw error("导入请求标识已用于其他内容", 409);
      return { project: this.store.get<Project>("project", previous.projectId), snapshot: this.store.get<ImportedSnapshot>("import_snapshot", previous.snapshotId), excluded: previous.excluded };
    }
    if (this.confirming.has(d.requestId)) throw error("该工程正在导入，请稍后刷新", 409);
    this.confirming.add(d.requestId);
    try {
    const result = classify(d.upload);
    if (result.previewHash !== d.previewHash) throw error("文件内容或选择已变化，请重新预检", 409);
    const projectId = id(), snapshotId = id();
    const final = join(this.engine.root, "imports", snapshotId);
    const stage = join(this.engine.root, "imports", `.stage-${snapshotId}`);
    await mkdir(join(this.engine.root, "imports"), { recursive: true, mode: 0o700 });
    await mkdir(stage, { recursive: false, mode: 0o700 });
    try {
      for (const { meta, bytes } of result.accepted) {
        const target = resolve(stage, importedPath(meta.path));
        assertChildPath(stage, target);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const handle = await open(target, "wx", 0o600);
        try { await handle.writeFile(bytes); } finally { await handle.close(); }
      }
      await rename(stage, final);
      return this.store.transaction(() => {
        const project: Project = { id: projectId, ownerId: actor, name: d.upload.name,
          description: d.upload.description, visibility: "private", importSnapshotId: snapshotId, createdAt: now() };
        const snapshot: ImportedSnapshot = { id: snapshotId, projectId, ownerId: actor,
          createdAt: now(), rootHash: result.rootHash, files: result.files, profiles: result.profiles };
        this.store.put("project", project);
        this.store.put("import_snapshot", snapshot);
        this.store.put("import_request", { id: d.requestId, ownerId: actor, previewHash: d.previewHash, projectId, snapshotId, excluded: result.excluded });
        return { project, snapshot, excluded: result.excluded };
      });
    } catch (e) { await rm(stage, { recursive: true, force: true }); await rm(final, { recursive: true, force: true }); throw e; }
    } finally { this.confirming.delete(d.requestId); }
  }
  snapshot(projectId: string, actor: string) {
    const project = this.collab.project(projectId, actor);
    if (!project.importSnapshotId) throw error("项目没有导入工程", 404);
    const snapshot = this.store.get<ImportedSnapshot>("import_snapshot", project.importSnapshotId);
    if (snapshot.projectId !== project.id) throw error("工程归属校验失败");
    return snapshot;
  }
  async file(snapshot: ImportedSnapshot, path: string) {
    return readImportedFile(this.engine.root, snapshot, path);
  }
  async scope(snapshot: ImportedSnapshot, selected: string[]) {
    if (!selected.length || selected.length > MAX_SCOPE || new Set(selected).size !== selected.length)
      throw error("每个任务请选择 1–30 个不重复的文本文件");
    const files: FileEntry[] = [];
    let total = 0;
    for (const path of selected) {
      const { meta, bytes } = await this.file(snapshot, path);
      if (meta.kind !== "text") throw error("静态资源不能交给 AI 修改");
      total += bytes.length;
      if (total > MAX_SCOPE_BYTES) throw error("本次 AI 文件范围超过 256 KiB");
      const content = bytes.toString("utf8");
      files.push({ path, content, hash: hash(content) });
    }
    return files;
  }
  async materialize(snapshot: ImportedSnapshot, target: string) {
    return materializeImported(this.engine.root, snapshot, target);
  }
  async verify(projectId: string, actor: string) {
    const snapshot = this.snapshot(projectId, actor);
    if (!snapshot.profiles.includes("node_test")) throw error("此工程没有受支持的自动验证方式");
    if (this.engine.active) throw error("AI 正在执行，请完成后再验证", 409);
    const directory = join(this.engine.root, "tmp", `import-check-${id()}`);
    await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
    try {
      await this.materialize(snapshot, directory);
      const test = await runTests(directory, snapshot.files.filter((file) => file.kind === "text").map((file) => file.path));
      // Permission can change while the test runs; never publish results to a project the actor left.
      this.snapshot(projectId, actor);
      return this.store.put<{ id: string; projectId: string; snapshotId: string; actorId: string; createdAt: string; result: TestResult }>("import_verification", {
        id: id(), projectId, snapshotId: snapshot.id, actorId: actor, createdAt: now(), result: { ...test, cwd: "隔离测试副本（已清理）" },
      });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  verifications(projectId: string, actor: string) {
    this.snapshot(projectId, actor);
    return this.store.all<any>("import_verification").filter((item) => item.projectId === projectId);
  }
  async staticPreview(projectId: string, actor: string) {
    const snapshot = this.snapshot(projectId, actor);
    if (!snapshot.profiles.includes("static")) throw error("此工程没有 index.html 静态预览");
    let html = (await this.file(snapshot, "index.html")).bytes.toString("utf8");
    const resource = async (reference: string) => {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(reference) || reference.includes("?") || reference.includes("#")) return undefined;
      const path = reference.replace(/^\.\//, "");
      if (!snapshot.files.some((file) => file.path === path)) return undefined;
      return this.file(snapshot, path);
    };
    html = await replaceAsync(html, /<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi, async (all, reference) => {
      const file = await resource(reference);
      return file?.meta.kind === "text" ? `<style>${file.bytes.toString("utf8").replace(/<\/style/gi, "<\\/style")}</style>` : all;
    });
    // Imported scripts are untrusted. Even with connect-src disabled, scripts
    // could navigate the frame to an external URL and leak imported text.
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
    html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
    html = html.replace(/(<a\b[^>]*?)\s+href\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "$1");
    html = html.replace(/<area\b[^>]*>/gi, "");
    html = await replaceAsync(html, /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, async (all, reference) => {
      const file = await resource(reference);
      return file?.meta.kind === "asset" ? all.replace(reference, `data:${mime(file.meta.path)};base64,${file.bytes.toString("base64")}`) : all;
    });
    if (Buffer.byteLength(html, "utf8") > 4 * 1024 * 1024) throw error("静态预览内容过大，请只预览主页面");
    return { html };
  }
}
async function replaceAsync(value: string, pattern: RegExp, transform: (match: string, reference: string) => Promise<string>) {
  const matches = [...value.matchAll(pattern)];
  const replacements = await Promise.all(matches.map((match) => transform(match[0], match[1])));
  let index = 0;
  return value.replace(pattern, () => replacements[index++]);
}
function mime(path: string) {
  if (/\.png$/i.test(path)) return "image/png";
  if (/\.jpe?g$/i.test(path)) return "image/jpeg";
  if (/\.webp$/i.test(path)) return "image/webp";
  if (/\.gif$/i.test(path)) return "image/gif";
  if (/\.ico$/i.test(path)) return "image/x-icon";
  if (/\.woff2$/i.test(path)) return "font/woff2";
  return "font/woff";
}

export async function readImportedFile(dataRoot: string, snapshot: ImportedSnapshot, path: string) {
    importedPath(path);
    const meta = snapshot.files.find((f) => f.path === path);
    if (!meta) throw error("文件不属于该工程", 404);
    const relativePath = `imports/${snapshot.id}/${path}`;
    const target = await securePath(dataRoot, relativePath, "imported", [relativePath]);
    const bytes = await readFile(target);
    if (digest(bytes) !== meta.hash) throw error("工程文件已变化，请停止使用并核对备份");
    return { meta, bytes };
}
export async function materializeImported(dataRoot: string, snapshot: ImportedSnapshot, target: string) {
    await mkdir(target, { recursive: false, mode: 0o700 });
    for (const meta of snapshot.files) {
      const { bytes } = await readImportedFile(dataRoot, snapshot, meta.path);
      const dest = resolve(target, meta.path);
      assertChildPath(target, dest);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      const handle = await open(dest, "wx", 0o600);
      try { await handle.writeFile(bytes); } finally { await handle.close(); }
    }
}
