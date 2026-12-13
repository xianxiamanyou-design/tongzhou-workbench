import { createHash } from "node:crypto";
import type { BrowserResource } from "./browser-session.js";
import type { BrowserPreflight } from "../../../packages/contracts/src/project-work.js";
/** Advisory dependency discovery, not an HTML sanitizer or an execution boundary. */
export function browserPreflight(
  resources: BrowserResource[],
): BrowserPreflight {
  if (resources.length > 500) throw Error("网页超过 500 个文件");
  const paths = new Set<string>();
  let totalBytes = 0;
  const issues: BrowserPreflight["issues"] = [];
  const seen = new Set<string>();
  const issue = (
    kind: BrowserPreflight["issues"][number]["kind"],
    file: string,
    value: string,
  ) => {
    const key = JSON.stringify([kind, file, value]);
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ kind, file, value: value.slice(0, 500) });
    if (issues.length > 500)
      throw Error("依赖提示超过 500 项，请先精简网页后重新检查");
  };
  for (const r of resources) {
    if (paths.has(r.path)) throw Error("网页包含重复文件");
    paths.add(r.path);
    const text = /\.(html?|css|m?js|json|txt|md)$/i.test(r.path);
    if (r.bytes.length > (text ? 256 * 1024 : 2 * 1024 * 1024))
      throw Error(`文件超限：${r.path}`);
    totalBytes += r.bytes.length;
    if (totalBytes > 20 * 1024 * 1024) throw Error("网页超过 20 MiB");
    if (createHash("sha256").update(r.bytes).digest("hex") !== r.hash)
      throw Error("网页资源哈希不一致");
  }
  const origin = "https://relay-preview.invalid";
  const inspect = (file: string, raw: string) => {
    if (!raw || raw.startsWith("#") || raw.startsWith("data:")) return;
    try {
      const u = new URL(raw, `${origin}/${file}`);
      if (!["http:", "https:"].includes(u.protocol))
        return issue("unsupported", file, raw);
      if (u.origin !== origin)
        return issue("external", file, `${u.protocol}//${u.host}${u.pathname}`);
      const path = decodeURIComponent(u.pathname.slice(1));
      if (!paths.has(path)) issue("missing", file, path);
    } catch {
      issue("unsupported", file, raw);
    }
  };
  for (const r of resources) {
    if (!/\.(html?|css|m?js)$/i.test(r.path)) continue;
    const text = r.bytes.toString("utf8");
    const patterns = /\.html?$/i.test(r.path)
      ? [
          /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi,
          /url\(\s*["']?([^\s)'";]+)["']?\s*\)/gi,
        ]
      : /\.css$/i.test(r.path)
        ? [
            /url\(\s*["']?([^\s)'";]+)["']?\s*\)/gi,
            /@import\s+["']([^"']+)["']/gi,
          ]
        : [
            /\b(?:fetch|import)\s*\(\s*["']([^"']+)["']/g,
            /\bfrom\s+["']([^"']+)["']/g,
          ];
    for (const re of patterns)
      for (const match of text.matchAll(re)) inspect(r.path, match[1]);
  }
  return {
    entries: resources
      .filter((r) => /\.html?$/i.test(r.path))
      .map((r) => r.path),
    files: resources.map((r) => ({
      path: r.path,
      bytes: r.bytes.length,
      hash: r.hash,
    })),
    totalBytes,
    issues,
    note: "静态扫描仅提供依赖提示，不能发现全部动态请求；执行时仍按固定清单拒绝越界与外网访问。",
  };
}
