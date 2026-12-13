import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CodeVersion } from "../../../packages/contracts/src/index.js";
import { collect, fileHash, hash, materialize, runTests } from "./files.js";

export const todoContractPolicy = "todo-status-v1";
// Platform-owned harness, never placed in an Agent workspace or taken from its tests.
// VM gets no Node objects, process, filesystem or imports; outer runner is sandboxed.
const harness = `import test from 'node:test';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
test('platform Todo contract v1', async () => {
  const context = vm.createContext(Object.create(null), {codeGeneration:{strings:false,wasm:false}});
  const source = await readFile(new URL('../src/todo.mjs', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, {context});
  await module.link(() => { throw Error('此固定 Todo 验收不允许外部依赖'); });
  await module.evaluate({timeout:1000});
  context.api = module.namespace;
  vm.runInContext(\`
    const check = (ok, label) => { if (!ok) throw Error(label); };
    const todos = [{id:1,title:'a',completed:false},{id:2,title:'b',completed:true}];
    const before = JSON.stringify(todos);
    for (const [status, ids] of [[undefined,[1,2]],['all',[1,2]],['completed',[2]],['pending',[1]]]) {
      const result = api.listTodos(todos,status);
      check(JSON.stringify(result.map(t=>t.id))===JSON.stringify(ids),'筛选/默认行为错误');
      check(result !== todos,'必须返回新数组');
      check(api.listTodos([],status).length===0,'空列表错误');
    }
    for (const bad of ['invalid','',null,0,{},[]]) {
      let raised=false; try { api.listTodos(todos,bad); } catch { raised=true; }
      check(raised,'非法状态未报错');
    }
    check(JSON.stringify(todos)===before,'筛选修改了输入');
    check(api.addTodo([], 'hello')[0].title==='hello','添加 API 回归');
    check(api.completeTodo(todos,1)[0].completed===true,'完成 API 回归');
    check(JSON.stringify(todos)===before,'完成操作修改了输入');
  \`,context,{timeout:1000});
});
`;

export async function checkTodoContract(root: string, version: CodeVersion) {
  if (fileHash(version.files) !== version.hash) throw Error("固定版本内容校验失败");
  const original = await collect(join(root, "artifacts", version.id), true);
  if (fileHash(original) !== version.hash) throw Error("固定源码文件已变化");
  const source = version.files.find(f => f.path === "src/todo.mjs");
  if (!source) throw Error("缺少 src/todo.mjs");
  await mkdir(join(root, "tmp"), {recursive:true});
  const target = await mkdtemp(join(root, "tmp", "qoder-contract-"));
  try {
    await materialize(target, [source, {path:"tests/platform.test.mjs",content:harness,hash:hash(harness)}]);
    const result = await runTests(target, undefined, true);
    if (fileHash(await collect(join(root,"artifacts",version.id),true)) !== version.hash)
      throw Error("功能核验期间固定源码发生变化");
    return {...result, codeHash:version.hash, afterCodeHash:version.hash};
  } finally { await rm(target,{recursive:true,force:true}); }
}
