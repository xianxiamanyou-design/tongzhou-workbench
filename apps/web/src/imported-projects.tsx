import { useEffect, useRef, useState } from "react";
import { api } from "./main.js";
import type { ImportedSnapshot, Project } from "../../../packages/contracts/src/index.js";

type Upload = { name: string; description: string; files: { path: string; data: string }[] };
type Preflight = { hash: string; sourceHash: string; accepted: ImportedSnapshot["files"]; excluded: { path: string; reason: string }[]; profiles: ImportedSnapshot["profiles"]; bytes: number; warning: string };
const ignoredDirectories = new Set(["node_modules", "dist", "build", "coverage", "target", "__pycache__", ".git"]);
const assetName = /\.(?:png|jpe?g|webp|gif|ico|woff2?)$/i;
function localExclusion(path: string, size: number) {
  if (path.split("/").some((part) => part.startsWith(".") || ignoredDirectories.has(part))) return "隐藏文件或构建缓存（未上传）";
  if (size > (assetName.test(path) ? 2 * 1024 * 1024 : 256 * 1024)) return "超过单文件大小限制（未上传）";
  return undefined;
}

async function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error(`无法读取 ${file.name}`));
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
    reader.readAsDataURL(file);
  });
}

export function ImportProjectForm({ onImported }: { onImported: (project: Project) => void }) {
  const [upload, setUpload] = useState<Upload>();
  const [preflight, setPreflight] = useState<Preflight>();
  const [localExcluded, setLocalExcluded] = useState<{ path: string; reason: string }[]>([]);
  const [exclusionPages, setExclusionPages] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef(crypto.randomUUID());
  async function choose(files: FileList | null) {
    setError(""); setUpload(undefined); setPreflight(undefined); setLocalExcluded([]); setExclusionPages(1);
    if (!files?.length) return;
    const list = Array.from(files);
    const root = list[0].webkitRelativePath.split("/")[0];
    if (!root || list.some((file) => !file.webkitRelativePath.startsWith(root + "/"))) { setError("浏览器没有提供完整的所选文件夹，请换用支持文件夹选择的浏览器。"); return; }
    const excluded: { path: string; reason: string }[] = [];
    const candidates: File[] = [];
    for (const file of list) {
      const path = file.webkitRelativePath.slice(root.length + 1);
      const reason = localExclusion(path, file.size);
      if (reason) excluded.push({ path, reason }); else candidates.push(file);
    }
    setLocalExcluded(excluded);
    if (!candidates.length) { setError("此文件夹没有可发送给服务端预检的文件；排除清单如下。"); return; }
    if (candidates.length > 500) { setError(`排除缓存和超限文件后仍有 ${candidates.length} 个待检查文件；上限 500 个。请缩小文件夹范围。`); return; }
    const bytes = candidates.reduce((sum, file) => sum + file.size, 0);
    if (bytes > 20 * 1024 * 1024) { setError(`待检查文件共 ${(bytes / 1024 / 1024).toFixed(1)} MiB；上限 20 MiB。请缩小范围。`); return; }
    setBusy(true);
    try {
      const submitted: Upload = { name: root, description: "从本机文件夹导入的独立工程副本", files: [] };
      for (const file of candidates) submitted.files.push({ path: file.webkitRelativePath.slice(root.length + 1), data: await base64(file) });
      const result = await api<Preflight>("/imports/preview", submitted);
      setUpload(submitted); setPreflight({ ...result, excluded: [...excluded, ...result.excluded], warning: `${result.warning} 标注“未上传”的条目只按浏览器看到的路径或大小预先排除。` }); requestId.current = crypto.randomUUID();
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function confirm() {
    if (!upload || !preflight || busy) return;
    setBusy(true); setError("");
    try {
      const result = await api<{ project: Project }>("/imports/confirm", { requestId: requestId.current, previewHash: preflight.hash, upload });
      setUpload(undefined); setPreflight(undefined); setLocalExcluded([]); onImported(result.project);
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  return <div className="import-form">
    <strong>从本机文件夹建立私人工程</strong>
    <p>只上传你选择的文件夹，预检后才生成副本；原文件夹不会被平台修改。</p>
    <input aria-label="选择本机工程文件夹" type="file" multiple {...{ webkitdirectory: "", directory: "" }} disabled={busy} onChange={(event) => void choose(event.currentTarget.files)} />
    {busy && <p role="status">正在检查文件，请稍候…</p>}
    {error && <p role="alert">{error}</p>}
    {!preflight && localExcluded.length > 0 && <details open><summary>本机预先排除的文件（{localExcluded.length}）；尚未生成服务端预检</summary><ul>{localExcluded.slice(0, exclusionPages * 100).map((file) => <li key={file.path}>{file.path} — {file.reason}</li>)}</ul>{localExcluded.length > exclusionPages * 100 && <button type="button" onClick={() => setExclusionPages((page) => page + 1)}>显示更多排除项（剩余 {localExcluded.length - exclusionPages * 100}）</button>}</details>}
    {preflight && <div className="import-preflight">
      <p><strong>{preflight.accepted.length}</strong> 个可导入文件 · {(preflight.bytes / 1024).toFixed(0)} KiB · 来源校验 {preflight.sourceHash.slice(0, 12)}</p>
      <p>可用验证：{preflight.profiles.includes("node_test") ? "Node 自带测试" : "代码测试暂不支持"}；{preflight.profiles.includes("static") ? "静态网页隔离预览" : "无静态网页预览"}</p>
      <small>{preflight.warning}</small>
      <details open><summary>将复制的文件（{preflight.accepted.length}）</summary><ul>{preflight.accepted.map((file) => <li key={file.path}>{file.path} · {file.kind} · {file.size} 字节</li>)}</ul></details>
      <details open={preflight.excluded.length > 0}><summary>被排除的文件（{preflight.excluded.length}）</summary><ul>{preflight.excluded.slice(0, exclusionPages * 100).map((file) => <li key={file.path}>{file.path} — {file.reason}</li>)}</ul>{preflight.excluded.length > exclusionPages * 100 && <button type="button" onClick={() => setExclusionPages((page) => page + 1)}>显示更多排除项（剩余 {preflight.excluded.length - exclusionPages * 100}）</button>}</details>
      <button type="button" className="primary" disabled={busy} onClick={() => void confirm()}>确认导入为私人工程</button>
    </div>}
  </div>;
}

export function ImportedProjectPanel({ project, snapshot, selected, onSelected }: {
  project: Project; snapshot: ImportedSnapshot; selected: string[];
  onSelected: (paths: string[]) => void;
}) {
  const [opened, setOpened] = useState<{ path: string; content?: string }>();
  const [preview, setPreview] = useState(false);
  const [verifications, setVerifications] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setOpened(undefined); setPreview(false); setError("");
    void api<any[]>(`/projects/${project.id}/import/verifications`).then(setVerifications).catch((e) => setError(e.message));
  }, [project.id]);
  const textFiles = snapshot.files.filter((file) => file.kind === "text");
  function toggle(path: string) {
    const next = selected.includes(path) ? selected.filter((item) => item !== path) : [...selected, path];
    if (next.length > 30 || textFiles.filter((file) => next.includes(file.path)).reduce((sum, file) => sum + file.size, 0) > 256 * 1024) {
      setError("本次最多选择 30 个文本文件，合计 256 KiB；请缩小范围。");
      return;
    }
    setError(""); onSelected(next);
  }
  async function action(fn: () => Promise<void>) { setBusy(true); setError(""); try { await fn(); } catch (e: any) { setError(e.message); } finally { setBusy(false); } }
  return <section className="imported-project-panel">
    <div className="imported-project-heading"><div><h2>工程副本 · {project.name}</h2><p>来源快照 {snapshot.id.slice(0, 8)} · {snapshot.files.length} 个文件 · 校验 {snapshot.rootHash.slice(0, 12)}</p></div><span>{project.visibility === "private" ? "仅自己可见" : "已共享"}</span></div>
    <p>任务只会接触下方勾选的文本文件；静态资源保留在导出副本中，但 AI 不能修改。原文件夹不会被写入。</p>
    {error && <p role="alert">{error}</p>}
    <div className="import-file-tree" aria-label="导入工程文件树">{snapshot.files.map((file) => <div key={file.path} className="import-file-row">
      <label><input type="checkbox" disabled={file.kind !== "text"} checked={selected.includes(file.path)} onChange={() => toggle(file.path)} /><span>{file.path}</span></label>
      <small>{file.kind === "asset" ? "静态资源 · 只保留" : `${file.size} B`}</small>
      {file.kind === "text" && <button type="button" disabled={busy} onClick={() => void action(async () => setOpened(await api(`/projects/${project.id}/import/file?path=${encodeURIComponent(file.path)}`)))}>查看</button>}
    </div>)}</div>
    <p>已选 {selected.length} / 30 个文本文件，合计 {textFiles.filter((file) => selected.includes(file.path)).reduce((sum, file) => sum + file.size, 0)} / 262144 字节。</p>
    {opened && <details open><summary>来源文件 · {opened.path}</summary><pre>{opened.content}</pre></details>}
    <div className="import-actions">
      {snapshot.profiles.includes("node_test") ? <button disabled={busy} onClick={() => void action(async () => { const result = await api(`/projects/${project.id}/import/verify`, {}); setVerifications((items) => [...items, result]); })}>运行受限测试 · node --test</button> : <span>运行方式暂不支持；可编辑选定文本，但不显示测试通过。</span>}
      {snapshot.profiles.includes("static") && <button disabled={busy} onClick={() => setPreview(true)}>打开隔离静态预览</button>}
    </div>
    {snapshot.profiles.includes("node_test") && <small>点击测试会在临时副本中执行工程的 tests/*.test.mjs；限制网络、私人目录读取与写入，但这不是运行陌生代码的通用安全沙箱。请先确认工程来源可信。</small>}
    {verifications.at(-1) && <details><summary>最近一次来源测试：{verifications.at(-1).result.status} · 退出码 {String(verifications.at(-1).result.exitCode)}</summary><pre>{JSON.stringify(verifications.at(-1).result, null, 2)}</pre></details>}
    {preview && <div><p>隔离预览仅显示 HTML、CSS 和本地图片，不运行工程自带 JavaScript，也不提供网络或平台接口；预览不等于测试通过。</p><iframe title="隔离静态网页预览" sandbox="" referrerPolicy="no-referrer" src={`/api/projects/${project.id}/import/preview`} /><button onClick={() => setPreview(false)}>关闭预览</button></div>}
  </section>;
}
