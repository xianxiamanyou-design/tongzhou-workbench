import type { FastifyInstance } from "fastify";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Engine } from "./engine.js";
import type { Collab } from "./collab.js";
import type { ExportManifest, CodeVersion } from "../../../packages/contracts/src/index.js";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 2048;
const fail = () => Object.assign(Error("交付文件缺失、路径无效或校验失败，未提供下载"), { statusCode: 409 });
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function archivePath(path: string) {
  if (!path || path.length > 500 || isAbsolute(path) || /[\\\x00-\x1f\x7f:<>"|?*]/.test(path) ||
      path.split("/").some(p => !p || p === "." || p === ".." || p.startsWith(".") || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw fail();
  return path;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let i = 0; i < 8; i++) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});
const crc32 = (bytes: Buffer) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** Bounded, uncompressed standard ZIP. No shell, temporary files or dependencies. */
export function deliveryZip(entries: { path: string; bytes: Buffer }[], at: string) {
  if (!entries.length || entries.length > MAX_FILES || entries.reduce((n, e) => n + e.bytes.length, 0) > MAX_BYTES) throw fail();
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) throw fail();
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const local: Buffer[] = [], central: Buffer[] = [], names = new Set<string>();
  let offset = 0;
  for (const entry of entries) {
    const path = archivePath(entry.path), key = path.normalize("NFC").toLowerCase();
    if (names.has(key)) throw fail();
    names.add(key);
    const name = Buffer.from(path, "utf8"), crc = crc32(entry.bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 filename; stored method 0.
    header.writeUInt16LE(dosTime, 10); header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(entry.bytes.length, 18);
    header.writeUInt32LE(entry.bytes.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, entry.bytes);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8); directory.writeUInt16LE(dosTime, 12); directory.writeUInt16LE(dosDate, 14);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(entry.bytes.length, 20);
    directory.writeUInt32LE(entry.bytes.length, 24); directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42); central.push(directory, name);
    offset += header.length + name.length + entry.bytes.length;
  }
  const directoryBytes = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directoryBytes, end]);
}

export async function readExportPackage(engine: Engine, collab: Collab, exportId: string, actor: string) {
  const manifest = engine.store.get<ExportManifest>("export", exportId);
  collab.task(manifest.taskId, actor);
  const version = engine.store.get<CodeVersion>("version", manifest.versionId);
  if (version.taskId !== manifest.taskId || manifest.available === false || !manifest.files?.length || manifest.files.length >= MAX_FILES) throw fail();
  const base = await realpath(engine.root), exportsRoot = join(base, "exports");
  const exportStat = await lstat(exportsRoot);
  if (!exportStat.isDirectory() || exportStat.isSymbolicLink()) throw fail();
  // Early local releases stored this exact relative form. Resolve it against
  // the current private data root, never the selected program's working directory.
  let location: string;
  if (!isAbsolute(manifest.path)) {
    const legacy = /^\.local\/exports\/([^/]+)$/.exec(manifest.path);
    if (!legacy) throw fail();
    archivePath(legacy[1]!);
    location = legacy[1]!;
  } else location = relative(resolve(engine.root, "exports"), resolve(manifest.path));
  if (!location || isAbsolute(location) || location.split(/[\\/]/).length !== 1 || location === ".." || location.startsWith(".")) throw fail();
  const root = join(exportsRoot, location), rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw fail();
  // Recovery may rebuild manifest records in directory traversal order. Canonical
  // UTF-8 path order keeps the same fixed delivery package byte-identical.
  const fixedFiles = [...manifest.files].sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  const entries: { path: string; bytes: Buffer }[] = [];
  let total = 0;
  try {
    for (const file of fixedFiles) {
      archivePath(file.path);
      if (!/^[a-f0-9]{64}$/.test(file.hash)) throw fail();
      let target = root;
      for (const part of file.path.split("/")) {
        target = join(target, part);
        const st = await lstat(target);
        if (st.isSymbolicLink()) throw fail();
      }
      const st = await lstat(target);
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BYTES || total + st.size > MAX_BYTES) throw fail();
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev || opened.nlink !== 1 || opened.size !== st.size) throw fail();
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      if (bytes.length !== st.size || sha(bytes) !== file.hash) throw fail();
      total += bytes.length; entries.push({ path: file.path, bytes });
    }
  } catch { throw fail(); }
  // Reauthorize after asynchronous reads, including a member removed during download preparation.
  collab.task(manifest.taskId, actor);
  const current = engine.store.get<ExportManifest>("export", exportId);
  if (current.available === false || JSON.stringify(current) !== JSON.stringify(manifest)) throw fail();
  entries.push({ path: "delivery/file-manifest.json", bytes: Buffer.from(JSON.stringify({
    format: "tongzhou-delivery", exportId, taskId: manifest.taskId, versionId: version.id,
    versionHash: version.hash, exportedAt: manifest.createdAt, files: fixedFiles,
  }, null, 2) + "\n") });
  return deliveryZip(entries, manifest.createdAt);
}

export function registerExportDownloadRoute(app: FastifyInstance, engine: Engine, collab: Collab, userId: (req: any) => string) {
  app.get<{ Params: { id: string } }>("/api/exports/:id/download", async (req, reply) => {
    let bytes: Buffer;
    try { bytes = await readExportPackage(engine, collab, req.params.id, userId(req)); }
    catch (error: any) { if (typeof error.code === "string") throw fail(); throw error; }
    return reply.header("Content-Disposition", `attachment; filename="delivery-${req.params.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 80)}.zip"`)
      .header("Cache-Control", "no-store").type("application/zip").send(bytes);
  });
}
