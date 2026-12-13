import { setFixtureMode, fixtureSymlink, fixtureNativePermissions } from './private-storage-fixture.js';
import { it, expect } from "vitest";
import { mkdtemp, mkdir, writeFile, chmod, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compatibleNativeDigest as defaultCompatible, createNativeDigestCompatibility } from "../apps/worker/src/native-proof-compatibility.js";

const compatibleNativeDigest=process.platform==='win32'?createNativeDigestCompatibility(fixtureNativePermissions):defaultCompatible;
it("维护证据仅对应准确新保护哈希；陈旧、伪造产品和公开文件不能延续历史身份", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-native-compat-"));
  setFixtureMode(root,0o700);
  await mkdir(join(root, "proofs"), { mode: 0o700 });
  const path = join(root, "proofs/qoder-cn-local-maintenance.json"), current = "a".repeat(64), previous = "b".repeat(64);
  const record = { kind: "audited-compatible-local-update", product: "qoder-cn", currentDigest: current,
    previousDigest: previous, nativeRuntimeSourcesUnchanged: true, realModelCalls: 0,
    reviewedAuthorityChanges: "restrictive-or-device-isolated", reviewArchiveHash: "c".repeat(64),
    reviewedFiles: ["apps/server/src/engine.ts"], checkedAt: new Date().toISOString() };
  const save = (patch = {}) => writeFile(path, JSON.stringify({ ...record, ...patch }), { mode: 0o600 });
  expect(await compatibleNativeDigest(root, "qoder-cn", current)).toBe(current);
  await save(); expect(await compatibleNativeDigest(root, "qoder-cn", current)).toBe(previous);
  expect(await compatibleNativeDigest(root, "qoder-cn", "d".repeat(64))).toBe("d".repeat(64));
  expect(await compatibleNativeDigest(root, "zcode", current)).toBe(current);
  for (const patch of [{ nativeRuntimeSourcesUnchanged: false }, { realModelCalls: 1 }, { product: "zcode" },
    { reviewArchiveHash: "missing" }, { reviewedFiles: [] }, { checkedAt: "invalid" }, { previousDigest: "bad" }]) {
    await save(patch); expect(await compatibleNativeDigest(root, "qoder-cn", current)).toBe(current);
  }
  await save(); setFixtureMode(path, 0o644); expect(await compatibleNativeDigest(root, "qoder-cn", current)).toBe(current);
  const linked = await mkdtemp(join(tmpdir(), "relay-native-linked-"));
  fixtureSymlink(join(root, "proofs"), join(linked, "proofs"));
  expect(await compatibleNativeDigest(linked, "qoder-cn", current)).toBe(current);
});

it("ZCode仅允许字节相同CLI与供应商文件的审阅后路径迁移，不外推到Qoder或新版CLI",async()=>{
  const root=await mkdtemp(join(tmpdir(),"relay-native-relocation-"));setFixtureMode(root,0o700);await mkdir(join(root,"proofs"),{mode:0o700});
  const path=join(root,"proofs/zcode-local-maintenance.json"),current="a".repeat(64),previous="b".repeat(64);
  const relocation={cliHash:"b1df2ef3e5bd76c4af3ecb296bc003a10d3f13191a26610bd0ba940feadad529",providerHash:"8bd8070d529732900d6bc067a4aa27fef5e06c50b00a32321aa4c3ae6e6b9d20",onlyStartupPathsChanged:true};
  const record={kind:"audited-compatible-local-update",product:"zcode",currentDigest:current,previousDigest:previous,nativeRuntimeSourcesUnchanged:false,verifiedRuntimeRelocation:relocation,realModelCalls:0,reviewedAuthorityChanges:"restrictive-or-device-isolated",reviewArchiveHash:"c".repeat(64),reviewedFiles:["apps/worker/src/zcode-driver.ts"],checkedAt:new Date().toISOString()};
  await writeFile(path,JSON.stringify(record),{mode:0o600});expect(await compatibleNativeDigest(root,"zcode",current)).toBe(previous);
  await writeFile(path,JSON.stringify({...record,verifiedRuntimeRelocation:{...relocation,cliHash:"d".repeat(64)}}));expect(await compatibleNativeDigest(root,"zcode",current)).toBe(current);
});

it('default Windows compatibility never transfers a Mac maintenance identity',async()=>{
 const current='a'.repeat(64); expect(await defaultCompatible('missing','zcode',current)).toBe(current);
 if(process.platform==='win32') {
  const root=await mkdtemp(join(tmpdir(),'relay-default-proof-'));setFixtureMode(root,0o700);
  await mkdir(join(root,'proofs'));
  const previous='b'.repeat(64),record={kind:'audited-compatible-local-update',product:'qoder-cn',currentDigest:current,
   previousDigest:previous,nativeRuntimeSourcesUnchanged:true,realModelCalls:0,reviewedAuthorityChanges:'restrictive-or-device-isolated',
   reviewArchiveHash:'c'.repeat(64),reviewedFiles:['apps/server/src/engine.ts'],checkedAt:new Date().toISOString()};
  await writeFile(join(root,'proofs/qoder-cn-local-maintenance.json'),JSON.stringify(record));
  expect(await compatibleNativeDigest(root,'qoder-cn',current)).toBe(previous);
  expect(await defaultCompatible(root,'qoder-cn',current)).toBe(current);
 }
});
