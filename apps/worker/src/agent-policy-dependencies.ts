import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type { AgentId } from "../../../packages/contracts/src/index.js";

export const AGENT_POLICY_CONTRACT = "agent-execution-policy-v2";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const coreRoots = ["apps/server/src/app.ts", "apps/server/src/engine.ts", "apps/server/src/collab.ts",
  "apps/server/src/files.ts", "apps/server/src/work-access.ts", "apps/server/src/runtime-integration.ts",
  "apps/server/src/runtime-releases.ts", "apps/server/src/runtime-acceptance.ts", "apps/worker/src/runtime-identity.ts",
  "apps/worker/src/agent-policy-dependencies.ts"];
const agentRoots: Record<AgentId, string[]> = {
  codex: ["apps/worker/src/connectors.ts", "apps/worker/src/codex-path.ts"],
  hermes: ["apps/worker/src/connectors.ts", "apps/worker/src/hermes_bridge.py", "apps/worker/src/hermes_models.py", "apps/worker/src/hermes_outcome.py"],
  "qoder-cn": ["apps/worker/src/qoder-runtime.ts", "apps/worker/src/qoder-process.ts", "apps/worker/src/qoder-proof.ts",
    "scripts/qoder-offline-inspection.ts", "scripts/qoder-bundle-audit.ts"],
  zcode: ["apps/worker/src/zcode-driver.ts", "apps/worker/src/zcode-deployment.ts", "scripts/zcode-host-transport-entry.ts", "scripts/build-zcode-transport.ts"],
  "model-api": ["apps/worker/src/model-api.ts", "apps/server/src/api-connections.ts"],
  "deepseek-harness": ["apps/worker/src/deepseek-driver.ts", "apps/worker/src/deepseek-native-launcher.ts",
    "apps/worker/src/deepseek-selected-provider.ts", "apps/worker/src/mcp-stdio.ts"],
};
const printer = ts.createPrinter({ removeComments: true });
const parse = (path: string, text: string) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

// Only these exact reviewed statements have no Agent execution or permission
// authority. Changed arguments, new hooks, registrations or other code take the
// conservative path and participate. This is AST equality, not text filtering.
const socialStatements = [
  "const social = new Social(engine.store, auth, engine.bus, limits);",
  "const socialAttachments = new SocialAttachments(engine.store, social);",
  "social.attachments = socialAttachments;",
  "const socialWork = new SocialWork(collab, social, socialAttachments);",
  "social.workCards = { validate: socialWork.card.bind(socialWork), view: socialWork.cardView.bind(socialWork) };",
  "socialRoutes(app, social, userId, req => identity(req)?.user.id);",
  "socialWorkRoutes(app, socialWork, userId);",
  "await registerSocialAttachmentRoutes(app, socialAttachments, userId);",
];
const print = (node: ts.Node, source: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, source);
const ignoredSocialStatements = new Set(socialStatements.map(text => {
  const file = parse("reviewed-social.js", text); return print(file.statements[0], file);
}));
function referencedBindings(node: ts.Node) {
  const names = new Set<string>();
  const visit = (current: ts.Node) => {
    if (ts.isIdentifier(current)) {
      const parent = current.parent;
      if (!(ts.isPropertyAccessExpression(parent) && parent.name === current) &&
          !(ts.isPropertyAssignment(parent) && parent.name === current) &&
          !(ts.isMethodDeclaration(parent) && parent.name === current)) names.add(current.text);
    }
    ts.forEachChild(current, visit);
  };
  visit(node); return names;
}
function bindingHas(name:ts.BindingName, symbol:string):boolean {
  return ts.isIdentifier(name) ? name.text===symbol : name.elements.some(element=>ts.isBindingElement(element) && bindingHas(element.name,symbol));
}
function literalIterable(loop:ts.ForOfStatement):ts.ArrayLiteralExpression | undefined {
  if (ts.isArrayLiteralExpression(loop.expression)) return loop.expression;
  if (!ts.isIdentifier(loop.expression)) return;
  const name=loop.expression.text,source=loop.getSourceFile();
  const declaration=source.statements.flatMap(statement=>ts.isVariableStatement(statement) &&
    statement.declarationList.flags & ts.NodeFlags.Const ? [...statement.declarationList.declarations] : [])
    .find(d=>ts.isIdentifier(d.name) && d.name.text===name && d.initializer && ts.isArrayLiteralExpression(d.initializer));
  if (!declaration) return;
  let bound=true;
  const inspect=(node:ts.Node) => {
    if (ts.isIdentifier(node) && node.text===name && node!==declaration.name &&
        !(ts.isForOfStatement(node.parent) && node.parent.expression===node)) bound=false;
    ts.forEachChild(node,inspect);
  };
  inspect(source);
  return bound ? declaration.initializer as ts.ArrayLiteralExpression : undefined;
}
function staticallyBoundUrls(node:ts.NewExpression):string[] {
  const argument=node.arguments![0];
  if (ts.isStringLiteral(argument)) return [argument.text];
  if (ts.isIdentifier(argument)) {
    // Existing release receipt lookup uses a const loop over literal paths.
    // Follow those exact values. A function boundary or a shadow declaration
    // prevents treating a different binding as the reviewed loop variable.
    for (let at:ts.Node | undefined=node.parent;at;at=at.parent) {
      if (ts.isFunctionLike(at)) break;
      if (ts.isBlock(at) && at.statements.some(statement=>ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some(d=>bindingHas(d.name,argument.text)) ||
          (ts.isFunctionDeclaration(statement)||ts.isClassDeclaration(statement)) && statement.name?.text===argument.text)) break;
      if (ts.isCatchClause(at) && at.variableDeclaration && bindingHas(at.variableDeclaration.name,argument.text) || ts.isWithStatement(at)) break;
      if ((ts.isForOfStatement(at)||ts.isForInStatement(at)||ts.isForStatement(at)) &&
          at.initializer && ts.isVariableDeclarationList(at.initializer) && at.initializer.declarations.some(d=>bindingHas(d.name,argument.text))) {
        const iterable=ts.isForOfStatement(at) ? literalIterable(at) : undefined;
        if (ts.isForOfStatement(at) && at.initializer.flags & ts.NodeFlags.Const && at.initializer.declarations.length===1 &&
            ts.isIdentifier(at.initializer.declarations[0].name) && iterable && iterable.elements.every(ts.isStringLiteral))
          return iterable.elements.map(element=>(element as ts.StringLiteral).text);
        break;
      }
    }
  }
  throw Error("不支持未绑定的动态执行依赖");
}

/** Executable projection of actual application code. All security hooks,
 * identity/CSRF helpers and unknown additions remain covered. */
export function agentPolicySource(path: string, text: string) {
  if (!/\.(?:ts|js|mjs|cjs)$/.test(path)) return { text, imports: [] as string[] };
  const transpiled = ts.transpileModule(text, { fileName: path, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } });
  if (transpiled.diagnostics?.some(d => d.category === ts.DiagnosticCategory.Error))
    throw Error("执行策略源码无法解析，未沿用旧许可");
  let file = parse(path, transpiled.outputText);
  if (path === "apps/server/src/app.ts") {
    const entries = file.statements.map(statement => {
      if (!ts.isFunctionDeclaration(statement) || statement.name?.text !== "createApp" || !statement.body) return statement;
      const body = ts.factory.updateBlock(statement.body, statement.body.statements.filter(node => !ignoredSocialStatements.has(print(node, file))));
      return ts.factory.updateFunctionDeclaration(statement, statement.modifiers, statement.asteriskToken,
        statement.name, statement.typeParameters, statement.parameters, statement.type, body);
    });
    file = parse(path, printer.printFile(ts.factory.updateSourceFile(file, entries)));
  }
  const used = new Set<string>();
  for (const statement of file.statements) if (!ts.isImportDeclaration(statement))
    for (const name of referencedBindings(statement)) used.add(name);
  const statements: ts.Statement[] = [], imports = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) { statements.push(statement); continue; }
    if (!ts.isStringLiteral(statement.moduleSpecifier)) throw Error("不支持动态执行依赖");
    const clause = statement.importClause;
    if (!clause) { imports.add(statement.moduleSpecifier.text); statements.push(statement); continue; }
    const defaultName = clause.name && used.has(clause.name.text) ? clause.name : undefined;
    let bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      const elements = bindings.elements.filter(element => used.has(element.name.text));
      bindings = elements.length ? ts.factory.updateNamedImports(bindings, elements) : undefined;
    } else if (bindings && !used.has(bindings.name.text)) bindings = undefined;
    if (!defaultName && !bindings) continue;
    imports.add(statement.moduleSpecifier.text);
    statements.push(ts.factory.updateImportDeclaration(statement, statement.modifiers,
      ts.factory.updateImportClause(clause, false, defaultName, bindings), statement.moduleSpecifier, statement.attributes));
  }
  const projected = printer.printFile(ts.factory.updateSourceFile(file, statements));
  // Static imports, re-exports, require and literal dynamic imports all expand
  // the closure. Computed loading cannot silently inherit a prior proof.
  const scan = (node: ts.Node) => {
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (!ts.isStringLiteral(node.moduleSpecifier)) throw Error("不支持动态执行依赖");
      imports.add(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]))
        throw Error("不支持未绑定的动态执行依赖");
      imports.add(node.arguments[0].text);
    }
    // Native adapters launch the controlled MCP entry through an import.meta
    // URL rather than a module import. Its executable bytes also belong to the
    // closure. Directory roots and release receipts are not executable modules.
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" &&
        node.arguments?.length === 2 && ts.isPropertyAccessExpression(node.arguments[1]) && node.arguments[1].name.text==="url" &&
        ts.isMetaProperty(node.arguments[1].expression) && node.arguments[1].expression.keywordToken===ts.SyntaxKind.ImportKeyword &&
        node.arguments[1].expression.name.text==="meta") {
      for (const specifier of staticallyBoundUrls(node))
        if (/\.(?:ts|js|mjs|cjs|py)$/.test(specifier))
          imports.add(specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":") ? specifier : `./${specifier}`);
    }
    ts.forEachChild(node, scan);
  };
  scan(parse(path, projected));
  return { text: projected, imports: [...imports].sort() };
}

async function sourceFile(root: string, path: string) {
  const full = resolve(root, path), within = relative(root, full);
  if (!within || within.startsWith(`..${sep}`) || within === ".." || within.split(sep).includes("node_modules") || await realpath(full) !== full)
    throw Error("执行依赖路径不受支持");
  const before = await lstat(full);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 4 * 1024 * 1024 ||
      process.platform !== "win32" && before.mode & 0o022)
    throw Error("执行策略文件类型或权限不受支持");
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = await file.readFile(), after = await file.stat();
    if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      throw Error("执行策略在读取期间改变");
    return bytes.toString("utf8");
  } finally { await file.close(); }
}
// Source files contain no credentials. Windows mode bits are not NTFS ACLs;
// keep the existing Windows reader's byte/link guarantees, while private device
// data and controlled tools continue their separate actual ACL checks.
function sourceFileSync(root: string, path: string) {
  const full = resolve(root,path), within = relative(root,full);
  if (!within || within.startsWith(`..${sep}`) || within === ".." || within.split(sep).includes("node_modules") || realpathSync(full) !== full)
    throw Error("执行依赖路径不受支持");
  const before = lstatSync(full);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 4 * 1024 * 1024 ||
      process.platform !== "win32" && before.mode & 0o022) throw Error("执行策略文件类型或权限不受支持");
  const file = openSync(full,constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes=readFileSync(file), after=fstatSync(file);
    if (before.ino!==after.ino || before.dev!==after.dev || before.size!==after.size || before.mtimeMs!==after.mtimeMs)
      throw Error("执行策略在读取期间改变");
    return bytes.toString("utf8");
  } finally { closeSync(file); }
}
const nativeModules = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
// These two build-time aliases are provided by the independent official Host,
// not installed from the platform lock. The v2 deployment verifier binds their
// actual bundled executable bytes; the entry and exact build recipe remain in
// this source closure. No other file or newly introduced import is exempt.
const bundledDependencies = [{source:"scripts/zcode-host-transport-entry.ts",specifier:"@relay/zcode-official-client",
  artifact:"relay-host-client.mjs",boundary:"zcode-deployment-v2"},
  {source:"scripts/zcode-host-transport-entry.ts",specifier:"ws",artifact:"relay-host-client.mjs",boundary:"zcode-deployment-v2"}] as const;
function bundledDependency(path:string,specifier:string) {
  return bundledDependencies.find(entry=>entry.source===path && entry.specifier===specifier);
}
const packageName = (specifier: string) => specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
function lockedDependencies(packages: Record<string, any>, requested: Set<string>) {
  const selected = new Map<string, unknown>();
  const locate = (name: string, from = "") => {
    for (let directory = from;; directory = dirname(directory).replaceAll("\\", "/")) {
      const key = directory && directory !== "." ? `${directory}/node_modules/${name}` : `node_modules/${name}`;
      if (packages[key]) return key;
      if (!directory || directory === ".") break;
    }
    throw Error("执行依赖缺少准确锁定版本");
  };
  const visit = (key: string) => {
    if (selected.has(key)) return;
    const entry = packages[key];
    if (entry.link || typeof entry.version !== "string") throw Error("执行依赖锁定布局不受支持");
    const dependencies = { ...entry.dependencies, ...entry.optionalDependencies };
    selected.set(key, { version: entry.version, resolved: entry.resolved ?? null, integrity: entry.integrity ?? null,
      dependencies, peerDependencies: entry.peerDependencies ?? {}, os: entry.os ?? [], cpu: entry.cpu ?? [] });
    for (const name of Object.keys(dependencies).sort()) visit(locate(name, key));
    for (const name of Object.keys(entry.peerDependencies ?? {}).sort()) {
      // Optional peers that are absent are not executable dependencies. Present
      // peers still participate, including their transitive dependencies.
      let peer: string;
      try { peer = locate(name, key); }
      catch (error) { if (entry.peerDependenciesMeta?.[name]?.optional === true) continue; throw error; }
      visit(peer);
    }
  };
  for (const name of [...requested].sort()) visit(locate(name));
  return [...selected].sort(([a], [b]) => a.localeCompare(b));
}

function fixedPlatformConfiguration(configuration: any) {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  const fail = (): never => { throw Error('平台执行配置须独立固定；不支持外部 extends/references、路径映射或编译插件'); };
  if (!object(configuration) || ['extends', 'references'].some(key => Object.hasOwn(configuration, key))) fail();
  const options = configuration.compilerOptions;
  if (!object(options)) fail();
  if (['baseUrl', 'paths', 'rootDirs', 'plugins'].some(key => Object.hasOwn(options, key))) fail();
  const sorted = (value: any): any => Array.isArray(value) ? value.map(sorted) : object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  return sorted(configuration);
}
function policyResult(agent:AgentId, entries:Map<string,string>, lock:any, configuration:any, packages:Set<string>,bundles:Set<string>) {
  if (lock.lockfileVersion !== 3 || !lock.packages) throw Error("执行依赖锁格式不受支持");
  // tsx reads includes/excludes and config discovery fields as well as compiler
  // options. Bind the full fixed JSON semantics, never an unbound external file.
  // Sorting object keys ignores JSON layout without changing array order.
  configuration = fixedPlatformConfiguration(configuration);
  entries.set('tsconfig.json', hash(JSON.stringify(configuration)));
  const files=[...entries].sort(([a],[b])=>a.localeCompare(b));
  const dependencies=lockedDependencies(lock.packages,packages);
  const bundled=bundledDependencies.filter(entry=>bundles.has(`${entry.source}:${entry.specifier}`));
  return {contract:AGENT_POLICY_CONTRACT,agent,files,dependencies,bundled,compilerOptions:configuration.compilerOptions,
    policyHash:hash(JSON.stringify({contract:AGENT_POLICY_CONTRACT,agent,files,dependencies,bundled,compilerOptions:configuration.compilerOptions}))};
}
function validatePackage(specifier:string, packages:Set<string>) {
  if (specifier.startsWith("/") || specifier.includes(":") || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:\/[a-z0-9._/-]+)?$/i.test(specifier))
    throw Error("执行依赖来源不受支持");
  packages.add(packageName(specifier));
}
export async function agentPolicyDependencies(root: string, agent: AgentId, authorityRoots:readonly string[] = []) {
  const canonical = await realpath(root), paths = new Set<string>(), packages = new Set(["tsx", "typescript"]);
  const entries = new Map<string, string>(), bundles=new Set<string>();
  const visit = async (path: string) => {
    if (paths.has(path)) return;
    if (paths.size >= 500) throw Error("执行依赖清单超过范围");
    paths.add(path);
    const bytes = await sourceFile(canonical, path), projected = agentPolicySource(path, bytes);
    entries.set(path, hash(projected.text));
    for (const specifier of projected.imports) {
      if (nativeModules.has(specifier)) continue;
      if (bundledDependency(path,specifier)) { bundles.add(`${path}:${specifier}`); continue; }
      if (!specifier.startsWith(".")) {
        validatePackage(specifier,packages); continue;
      }
      const target = resolve(canonical, dirname(path), specifier), base = relative(canonical, target).replaceAll("\\", "/");
      if (base.startsWith("node_modules/")) { validatePackage(base.slice("node_modules/".length),packages); continue; }
      let candidate = base;
      if (base.endsWith(".js")) {
        const tsPath = base.slice(0, -3) + ".ts";
        try { await lstat(resolve(canonical, tsPath)); candidate = tsPath; }
        catch (error: any) { if (error.code !== "ENOENT") throw error; }
      }
      await visit(candidate);
    }
  };
  for (const path of [...coreRoots, ...agentRoots[agent], ...authorityRoots]) await visit(path);
  const lock = JSON.parse(await sourceFile(canonical, "package-lock.json"));
  const configuration = JSON.parse(await sourceFile(canonical, "tsconfig.json"));
  return policyResult(agent,entries,lock,configuration,packages,bundles);
}
/** The device policy API is synchronous. Both readers share projection, lock
 * closure and output contract; authorityRoots are fixed caller-owned code. */
export function agentPolicyDependenciesSync(root:string, agent:AgentId, authorityRoots:readonly string[] = []) {
  const canonical=realpathSync(root),paths=new Set<string>(),packages=new Set(["tsx","typescript"]),entries=new Map<string,string>(),bundles=new Set<string>();
  const visit=(path:string) => {
    if (paths.has(path)) return;
    if (paths.size>=500) throw Error("执行依赖清单超过范围");
    paths.add(path);
    const projected=agentPolicySource(path,sourceFileSync(canonical,path));entries.set(path,hash(projected.text));
    for (const specifier of projected.imports) {
      if (nativeModules.has(specifier)) continue;
      if (bundledDependency(path,specifier)) { bundles.add(`${path}:${specifier}`); continue; }
      if (!specifier.startsWith(".")) { validatePackage(specifier,packages); continue; }
      const base=relative(canonical,resolve(canonical,dirname(path),specifier)).replaceAll("\\","/");
      if (base.startsWith("node_modules/")) { validatePackage(base.slice("node_modules/".length),packages); continue; }
      let candidate=base;
      if (base.endsWith(".js")) {
        const tsPath=base.slice(0,-3)+".ts";
        try { lstatSync(resolve(canonical,tsPath)); candidate=tsPath; }
        catch (error:any) { if(error.code!=="ENOENT") throw error; }
      }
      visit(candidate);
    }
  };
  for (const path of [...coreRoots,...agentRoots[agent],...authorityRoots]) visit(path);
  return policyResult(agent,entries,JSON.parse(sourceFileSync(canonical,"package-lock.json")),
    JSON.parse(sourceFileSync(canonical,"tsconfig.json")),packages,bundles);
}
