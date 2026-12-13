import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { archivePath, deliveryZip, readExportPackage } from "../apps/server/src/export-download.js";
import { hash } from "../apps/server/src/files.js";
import type { ExportManifest } from "../packages/contracts/src/index.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-download-"));
  const engine = new Engine(root, () => new MockRuntime(), true), auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "交付负责人", "sample-password");
  const collab = new Collab(engine, auth), project = collab.createProject(owner.user.id, { name: "交付测试" });
  const member = collab.acceptInvite(collab.createInvite(project.id, owner.user.id).token, undefined, "交付成员", "sample-password");
  const task = engine.createTask({ title: "文稿交付", goal: "写清楚", criteria: "可下载", kind: "document", developer: "codex", reviewer: "hermes" }, project.id, owner.user.id);
  const version = await engine.manualVersion(task.id, "# 固定成果\n\n中文内容。\n", owner.user.id);
  engine.adopt(task.id, version.id, owner.user.id, null);
  const result = await engine.export(task.id);
  const manifest = engine.store.all<ExportManifest>("export")[0]!;
  return { root, engine, auth, owner, member, collab, project, task, version, result, manifest, close: () => engine.shutdown() };
}

describe("固定交付包下载，零模型调用", () => {
  it("旧相对导出路径绑定数据目录，包字节及历史记录不变，撤权和篡改仍拒绝", async () => {
    const f = await fixture();
    try {
      const original = await readExportPackage(f.engine, f.collab, f.manifest.id, f.member.user.id);
      const legacy = { ...f.manifest, path: `.local/exports/${basename(f.manifest.path)}` };
      f.engine.store.put("export", legacy);
      expect(await readExportPackage(f.engine, f.collab, legacy.id, f.member.user.id)).toEqual(original);
      expect(f.engine.store.get("export", legacy.id)).toEqual(legacy);
      await f.collab.removeMember(f.project.id, f.member.user.id, f.owner.user.id);
      await expect(readExportPackage(f.engine, f.collab, legacy.id, f.member.user.id)).rejects.toThrow();
      await writeFile(join(f.manifest.path, "document.md"), "changed");
      await expect(readExportPackage(f.engine, f.collab, legacy.id, f.owner.user.id)).rejects.toThrow("校验失败");
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally { await f.close(); }
  });
  it.each(["../exports/folder", ".local/exports/../folder", ".local/exports/folder/nested", ".local/exports/folder/", ".local\\exports\\folder", "exports/folder", ".local/exports/.hidden"])("旧导出记录不接受任意相对路径 %s", async path => {
    const f = await fixture();
    try {
      f.engine.store.put("export", { ...f.manifest, path });
      await expect(readExportPackage(f.engine, f.collab, f.manifest.id, f.owner.user.id)).rejects.toThrow("路径无效");
    } finally { await f.close(); }
  });
  it("标准ZIP可独立解压，UTF-8文件和清单哈希正确，历史导出保持不变", async () => {
    const f = await fixture();
    try {
      expect(f.result).toMatchObject({ exportId: f.manifest.id, downloadUrl: `/api/exports/${f.manifest.id}/download` });
      const path = "delivery/证据截图.png", bytes = Buffer.from([137, 80, 78, 71, 0, 255, 17]);
      await mkdir(join(f.manifest.path, "delivery"), { recursive: true });
      await writeFile(join(f.manifest.path, path), bytes);
      const { createHash } = await import("node:crypto");
      f.engine.store.put("export", { ...f.manifest, files: [...f.manifest.files!, { path, hash: createHash("sha256").update(bytes).digest("hex") }] });
      const archive = await readExportPackage(f.engine, f.collab, f.manifest.id, f.member.user.id);
      const target = join(f.root, "交付包.zip"); await writeFile(target, archive);
      const check = spawnSync(process.platform === 'win32' ? "python.exe" : "python3", ["-I", "-B", "-X", "utf8", "-c", "import sys,zipfile,json,hashlib\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n m=json.loads(z.read('delivery/file-manifest.json'))\n assert all(hashlib.sha256(z.read(f['path'])).hexdigest()==f['hash'] for f in m['files'])\n print(json.dumps({'names':z.namelist(),'version':m['versionId'],'body':z.read('document.md').decode('utf-8')},ensure_ascii=True))", target], { encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
      const data = JSON.parse(check.stdout);
      expect(data.names).toContain(path); expect(data.version).toBe(f.version.id); expect(data.body).toBe(f.version.files[0]!.content);
      expect(await readFile(join(f.manifest.path, "document.md"), "utf8")).toBe(data.body);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally { await f.close(); }
  });
  it("下载接口需要登录及当前成员权限，撤权后旧下载链接失效", async () => {
    const f = await fixture(), app = await createApp(f.engine);
    try {
      const url = `/api/exports/${f.manifest.id}/download`;
      const request = (actor?: any) => app.inject({ url, headers: { host: "127.0.0.1:4317", ...(actor ? { cookie: `relay_session=${actor.token}` } : {}) } });
      expect((await request()).statusCode).toBe(401);
      const response = await request(f.member);
      expect(response.statusCode, response.body).toBe(200); expect(response.headers["content-type"]).toContain("application/zip");
      expect(response.headers["content-disposition"]).toContain("attachment");
      await f.collab.removeMember(f.project.id, f.member.user.id, f.owner.user.id);
      expect((await request(f.member)).statusCode).toBe(404);
      expect((await request(f.owner)).statusCode).toBe(200);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally { await app.close(); await f.close(); }
  });
  it("拒绝篡改、缺失文件、符号链接及越界导出记录", async () => {
    const f = await fixture();
    try {
      const file = join(f.manifest.path, "document.md");
      await writeFile(file, "被篡改");
      await expect(readExportPackage(f.engine, f.collab, f.manifest.id, f.owner.user.id)).rejects.toThrow("校验失败");
      await unlink(file);
      await expect(readExportPackage(f.engine, f.collab, f.manifest.id, f.owner.user.id)).rejects.toThrow("校验失败");
      const outside = join(f.root, "outside.md"); await writeFile(outside, f.version.files[0]!.content); await symlink(outside, file);
      await expect(readExportPackage(f.engine, f.collab, f.manifest.id, f.owner.user.id)).rejects.toThrow("校验失败");
      f.engine.store.put("export", { ...f.manifest, path: f.root, files: [{ path: "outside.md", hash: hash(f.version.files[0]!.content) }] });
      await expect(readExportPackage(f.engine, f.collab, f.manifest.id, f.owner.user.id)).rejects.toThrow("路径无效");
    } finally { await f.close(); }
  });
  it("异步读取后再次授权，撤权不能取得已准备的包", async () => {
    const f = await fixture();
    try {
      const real = f.collab.task.bind(f.collab); let count = 0;
      vi.spyOn(f.collab, "task").mockImplementation((...args) => { if (++count > 1) throw Object.assign(Error("无权访问"), { statusCode: 404 }); return real(...args); });
      await expect(readExportPackage(f.engine, f.collab, f.manifest.id, f.member.user.id)).rejects.toThrow("无权访问");
      expect(count).toBe(2);
    } finally { await f.close(); }
  });
  it.each(["../secret", "/absolute", "dir\\name", "C:/name", "CON.txt", "dir/name.", "dir/name ", "name\0.txt"])("拒绝跨系统无效路径 %s", path => {
    expect(() => archivePath(path)).toThrow();
  });
  it("拒绝Windows大小写冲突的重复路径", () => {
    expect(() => deliveryZip([{ path: "Readme.md", bytes: Buffer.from("a") }, { path: "README.md", bytes: Buffer.from("b") }], new Date().toISOString())).toThrow();
  });
});
