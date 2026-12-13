import {
  lstat,
  readFile,
  writeFile,
  mkdir,
  readdir,
  realpath,
  rename,
  open,
} from "node:fs/promises";
import { join, resolve, relative, isAbsolute, dirname, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { createTwoFilesPatch } from "diff";
import type {
  FileEntry,
  TestResult,
} from "../../../packages/contracts/src/index.js";
export const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export const redact = (text: string) =>
  text
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]+)\b/g,
      "[已脱敏]",
    )
    .replace(/(Authorization\s*[:=]\s*(?:Bearer\s+)?)[^\s"']+/gi, "$1[已脱敏]");
export type FilePolicy = "code" | "document" | "imported";
export function validPath(path: string, policy: FilePolicy = "code", scope?: readonly string[]) {
  if (policy === "document") {
    if (path !== "document.md") throw Error("文稿任务仅允许 document.md");
    return path;
  }
  if (policy === "imported") {
    if (!scope?.includes(path) || !path || isAbsolute(path) || path.includes("\\") || path.length > 400 ||
      path.split("/").some((x) => !x || x === "." || x === ".." || x.startsWith(".") || /[\x00-\x1f\x7f]/.test(x)))
      throw Error("文件不在本次任务允许范围内");
    return path;
  }
  if (
    !path ||
    isAbsolute(path) ||
    path.includes("\\") ||
    path
      .split("/")
      .some((x) => !x || x === "." || x === ".." || x.startsWith(".")) ||
    path.length > 200
  )
    throw Error("路径超出示例范围");
  if (
    !/^(package\.json|README\.md|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(
      path,
    )
  )
    throw Error("首版只处理示例源码、测试和说明文件");
  return path;
}
export async function securePath(root: string, path: string, policy: FilePolicy = "code", scope?: readonly string[]) {
  validPath(path, policy, scope);
  const base = await realpath(root);
  const target = resolve(base, path);
  if (relative(base, target).startsWith("..")) throw Error("路径越界");
  let current = base;
  for (const part of path.split("/")) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw Error("禁止符号链接");
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return target;
}
export async function collect(
  root: string,
  skipDelivery = false,
  policy: FilePolicy = "code",
  scope?: readonly string[],
): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  let totalBytes = 0;
  async function walk(dir: string, prefix = "") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (skipDelivery && !prefix && entry.name === "delivery") continue;
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) throw Error("禁止符号链接");
      if (entry.isDirectory()) await walk(join(dir, entry.name), path + "/");
      else {
        validPath(path, policy, scope);
        const data = await readFile(await securePath(root, path, policy, scope));
        if (data.length > (policy === "imported" ? 256 * 1024 : 200000)) throw Error("文件过大");
        totalBytes += data.length;
        if (policy === "imported" && totalBytes > 256 * 1024) throw Error("本次工程成果超过 256 KiB 文件范围");
        const content = data.toString("utf8");
        if (content.includes("\0") || redact(content) !== content)
          throw Error("不允许二进制或疑似凭据进入成果");
        out.push({ path, content, hash: hash(content) });
        if (out.length > (policy === "imported" ? 30 : 100)) throw Error("文件数过多");
      }
    }
  }
  await walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
export async function materialize(root: string, files: FileEntry[], policy: FilePolicy = "code", scope?: readonly string[]) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const f of files) {
    const target = await securePath(root, f.path, policy, scope);
    await mkdir(dirname(target), { recursive: true });
    const handle = await open(target, "wx", 0o600);
    try {
      await handle.writeFile(f.content);
    } finally {
      await handle.close();
    }
  }
}
export async function writeSource(root: string, path: string, content: string, policy: FilePolicy = "code", scope?: readonly string[]) {
  if (
    Buffer.byteLength(content) > (policy === "imported" ? 256 * 1024 : 200000) ||
    content.includes("\0") ||
    redact(content) !== content
  )
    throw Error("内容超限或包含疑似凭据");
  const target = await securePath(root, path, policy, scope);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, { mode: 0o600 });
}
export function diffFiles(before: FileEntry[], after: FileEntry[]) {
  const keys = new Set([...before, ...after].map((x) => x.path));
  return [...keys]
    .sort()
    .map((key) => {
      const a = before.find((x) => x.path === key)?.content ?? "";
      const b = after.find((x) => x.path === key)?.content ?? "";
      return a === b
        ? ""
        : createTwoFilesPatch(key, key, a, b, "原版本", "新版本");
    })
    .filter(Boolean)
    .join("\n");
}
export const fileHash = (files: readonly {path:string;hash:string}[]) =>
  hash(
    JSON.stringify(
      files
        .map(({ path, hash }) => ({ path, hash }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    ),
  );
export async function saveSnapshot(
  base: string,
  versionId: string,
  files: FileEntry[],
  policy: FilePolicy = "code",
  scope?: readonly string[],
) {
  const staged = join(base, `stage-${randomUUID()}`);
  await materialize(staged, files, policy, scope);
  await rename(staged, join(base, versionId));
}
export async function runTests(cwd: string, scope?: readonly string[], trustedVm = false): Promise<TestResult> {
  cwd = await realpath(cwd);
  const checkedFiles = async () => scope
    ? Promise.all(scope.map(async (path) => {
        const target = await securePath(cwd, path, "imported", scope);
        const content = await readFile(target, "utf8");
        return { path, content, hash: hash(content) };
      }))
    : collect(cwd, true);
  const result: TestResult = {
    codeHash: fileHash(await checkedFiles()),
    command: "node --test tests/*.test.mjs",
    cwd,
    exitCode: null,
    output: "",
    at: new Date().toISOString(),
    source: "platform",
    status: "not_run",
  };
  if (process.platform !== "darwin") {
    result.output = "首版测试隔离仅实现 macOS，未执行代码";
    return result;
  }
  const paths: string[] = [];
  async function walkTests(dir: string, prefix = "tests/") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) throw Error("测试文件禁止符号链接");
      if (entry.isDirectory())
        await walkTests(join(dir, entry.name), path + "/");
      else if (entry.name.endsWith(".test.mjs")) {
        await securePath(cwd, path, scope ? "imported" : "code", scope ? [path] : undefined);
        paths.push(path);
      }
    }
  }
  try {
    await walkTests(join(cwd, "tests"));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  if (!paths.length) {
    result.output = "没有找到测试文件";
    return result;
  }
  result.command = `node ${trustedVm ? "--experimental-vm-modules " : ""}--test ${paths.join(" ")}`;
  const quote = (value: string) => JSON.stringify(value);
  const ancestors: string[] = [];
  for (
    let parent = dirname(cwd);
    parent.startsWith(homedir());
    parent = dirname(parent)
  ) {
    if (parent === homedir() || parent.startsWith(homedir() + sep))
      ancestors.push(parent);
    if (parent === homedir()) break;
  }
  const metadata = ancestors.length
    ? `(allow file-read-metadata ${ancestors.map((path) => `(literal ${quote(path)})`).join(" ")})`
    : "";
  const profile = `(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read* (subpath ${quote(homedir())}))${metadata}(allow file-read* (subpath ${quote(cwd)}) (literal ${quote(process.execPath)}))(allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/private/var/db"))`;
  await new Promise<void>((resolveDone) => {
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-p", profile, process.execPath, ...(trustedVm ? ["--experimental-vm-modules"] : []), "--test", ...paths],
      {
        cwd,
        env: { PATH: "/usr/bin:/bin", HOME: cwd, TMPDIR: tmpdir() },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    let truncated = false;
    const append = (data: Buffer) => {
      if (result.output.length + data.length > 100000) {
        truncated = true;
        kill();
      } else result.output += data.toString();
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(kill, 60000);
    child.on("error", (e) => {
      result.output += e.message;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      kill(); // Do not leave a test's background descendants alive.
      result.output = redact(result.output);
      result.exitCode = code;
      result.status = code === 0 && !truncated ? "passed" : "failed";
      if (result.output.includes("sandbox_apply")) result.status = "not_run";
      resolveDone();
    });
  });
  try {
    const afterCodeHash = fileHash(await checkedFiles());
    result.afterCodeHash = afterCodeHash;
    if (afterCodeHash !== result.codeHash) {
      result.status = "not_run";
      result.output =
        "测试运行时修改了源码；结果不能证明原版本通过。\n" + result.output;
    }
  } catch (e: any) {
    result.status = "not_run";
    result.output =
      `测试后文件校验失败：${redact(e.message)}\n` + result.output;
  }
  return result;
}
export const example: FileEntry[] = [
  {
    path: "package.json",
    content:
      JSON.stringify(
        {
          name: "todo-example",
          version: "1.0.0",
          type: "module",
          scripts: { test: "node --test tests/*.test.mjs" },
        },
        null,
        2,
      ) + "\n",
    hash: "",
  },
  {
    path: "src/todo.mjs",
    content:
      'export function addTodo(todos, title) {\n  if (!title.trim()) throw new Error("Title required");\n  return [...todos, { id: todos.length + 1, title, completed: false }];\n}\nexport function listTodos(todos) { return [...todos]; }\nexport function completeTodo(todos, id) {\n  return todos.map(todo => todo.id === id ? { ...todo, completed: true } : todo);\n}\n',
    hash: "",
  },
  {
    path: "tests/todo.test.mjs",
    content:
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { addTodo, listTodos, completeTodo } from "../src/todo.mjs";\ntest("add and list", () => {\n  const todos = addTodo([], "Study");\n  assert.equal(listTodos(todos)[0].title, "Study");\n});\ntest("complete without mutating", () => {\n  const todos = addTodo([], "Study");\n  assert.equal(completeTodo(todos, 1)[0].completed, true);\n  assert.equal(todos[0].completed, false);\n});\n',
    hash: "",
  },
  {
    path: "README.md",
    content:
      "# Todo 示例\n\nNode.js 22，无第三方依赖。运行 `npm test`。\n\n`addTodo(todos, title)` 添加，`listTodos(todos)` 列出，`completeTodo(todos, id)` 完成待办；返回新数组。\n",
    hash: "",
  },
].map((f) => ({ ...f, hash: hash(f.content) }));
