import { setFixtureMode, fixtureSymlink, fixtureNativePermissions } from './private-storage-fixture.js';
import { afterEach, it, expect } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkedZCodeBinary as defaultBinaryCheck, createZCodeBinaryCheck } from "../apps/worker/src/zcode-binary.js";

const checkedZCodeBinary=process.platform==='win32'?createZCodeBinaryCheck(fixtureNativePermissions):defaultBinaryCheck;
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
it("ZCode 固定 CLI 拒绝同版本的不同字节、符号链接与可写文件",async()=>{
  const root=await mkdtemp(join(tmpdir(),"relay-zcode-pin-check-"));roots.push(root);setFixtureMode(root,0o700);await mkdir(join(root,"runtime"));
  const cli=join(root,"runtime/zcode.cjs");
  await writeFile(cli,"CLI version 0.16.9",{mode:0o600});
  await expect(checkedZCodeBinary(root)).rejects.toThrow("已变化");
  setFixtureMode(cli,0o666);
  // The Windows authority reports the specific audited foreign-write right;
  // Unix retains the default native guard's owner/mode rejection.
  await expect(checkedZCodeBinary(root)).rejects.toThrow(process.platform==='win32'?'TZ_FIXTURE_NATIVE_WRITE':/不安全|本人/);
  const linkRoot=await mkdtemp(join(tmpdir(),"relay-zcode-pin-link-"));roots.push(linkRoot);setFixtureMode(linkRoot,0o700);await mkdir(join(linkRoot,"runtime"));
  fixtureSymlink(cli,join(linkRoot,"runtime/zcode.cjs"));await expect(checkedZCodeBinary(linkRoot)).rejects.toThrow(/不安全|本人/);
  expect(await readFile(cli,'utf8')).toBe('CLI version 0.16.9');
});

it('default Windows binary check rejects the Mac chain without running a version probe',async()=>{
 if(process.platform==='win32') await expect(defaultBinaryCheck('C:\\missing')).rejects.toThrow('尚未支持 Windows');
 else await expect(defaultBinaryCheck('/missing')).rejects.toThrow();
});
