import { expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, symlink, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  qoderCliCases,
  qoderGuardAssertions,
  qoderProofBinding,
  qoderProofName,
  qoderSecuritySources,
  readQoderProof,
  validateQoderProof,
  type QoderProofBinding,
} from "../apps/worker/src/qoder-proof.js";
import { qoderBinaryHash } from "../apps/worker/src/qoder-process.js";
import {
  auditQoderBundle,
  exactFragment,
} from "../scripts/qoder-bundle-audit.js";

it('separates account/display changes from execution and authorization evidence',()=>{
 for(const p of ['apps/server/src/usage.ts','apps/worker/src/account-usage.ts','packages/contracts/src/index.ts','apps/server/src/qoder-acceptance.ts'])expect(qoderSecuritySources).not.toContain(p);
 for(const p of ['apps/server/src/engine.ts','apps/server/src/collab.ts','apps/server/src/connections.ts','apps/server/src/files.ts','apps/worker/src/tool-bridge.ts','apps/worker/src/windows-tool-pipe.ts','apps/worker/src/windows-powershell.ts','apps/worker/src/native-file-guard.ts','apps/worker/src/qoder-runtime.ts','apps/worker/src/qoder-proof.ts'])expect(qoderSecuritySources).toContain(p);
});

function fixture(binding: QoderProofBinding) {
  return {
    format: 1,
    kind: "offline-policy-check",
    ...binding,
    createdAt: new Date().toISOString(),
    realModelCalls: 0,
    simulated: true,
    network: "kernel-offline",
    cliCases: Object.fromEntries(qoderCliCases.map((name) => [name, true])),
    guardAssertions: Object.fromEntries(
      qoderGuardAssertions.map((name) => [name, true]),
    ),
    fragmentHashes: Object.fromEntries(
      ["prefix", "booleans", "flags", "workflows", "codebase", "dns"].map((name) => [
        name,
        "a".repeat(64),
      ]),
    ),
  };
}

it('scope migration preserves only exactly bound evidence and rejects stale or public attestations',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relay-proof-scope-'));
 await mkdir(join(root,'proofs'),{mode:0o700});
 const binding=await qoderProofBinding(qoderBinaryHash),record=fixture(binding);
 await writeFile(join(root,'proofs',qoderProofName),JSON.stringify(record),{mode:0o600});
 const fresh=validateQoderProof(record,binding);
 if(!fresh){expect(await readQoderProof(root,qoderBinaryHash)).toBeUndefined();return;}
 const path=join(root,'proofs','qoder-proof-compatibility.json');
 const link={kind:'audited-scope-only',currentDigest:fresh.digest,previousDigest:'b'.repeat(64),binaryFingerprint:qoderBinaryHash,criticalSourcesUnchanged:true,realModelCalls:0};
 await writeFile(path,JSON.stringify(link),{mode:0o600});
 expect((await readQoderProof(root,qoderBinaryHash))?.digest).toBe(link.previousDigest);
 for(const patch of [{currentDigest:'stale'},{binaryFingerprint:'other'},{criticalSourcesUnchanged:false},{realModelCalls:1}]){
  await writeFile(path,JSON.stringify({...link,...patch}));
  expect(await readQoderProof(root,qoderBinaryHash)).toEqual(fresh);
 }
 await writeFile(path,JSON.stringify(link));await chmod(path,0o644);
 expect(await readQoderProof(root,qoderBinaryHash)).toEqual(fresh);
});

it("binds all passing evidence to current CLI, adapter, policy, source and OS; keeps real acceptance separate", async () => {
  const binding = await qoderProofBinding(qoderBinaryHash);
  // Pure test uses the explicitly supported environment; file-reader tests below
  // fail closed elsewhere and do not pretend another host was verified.
  const supported = {
    ...binding,
    platform: "darwin" as const,
    arch: "arm64" as const,
  };
  const record = fixture(supported);
  const {policyContract: omittedContract, ...legacyRecord}=record;
  expect(validateQoderProof(legacyRecord,supported)).toBeUndefined();
  expect(validateQoderProof(record, supported)).toMatchObject({
    kind: "local-offline-policy",
  });
  for (const key of Object.keys(supported)) {
    expect(
      validateQoderProof({ ...record, [key]: "stale" }, supported),
    ).toBeUndefined();
  }
  for (const patch of [
    { realModelCalls: 1 },
    { simulated: false },
    { network: "enabled" },
    { format: 2 },
    { createdAt: "invalid" },
    { createdAt: new Date(Date.now() + 300_000).toISOString() },
    { fragmentHashes: {} },
  ]) {
    expect(
      validateQoderProof({ ...record, ...patch }, supported),
    ).toBeUndefined();
  }
  for (const key of qoderCliCases) {
    expect(
      validateQoderProof(
        { ...record, cliCases: { ...record.cliCases, [key]: false } },
        supported,
      ),
    ).toBeUndefined();
    const { [key]: omitted, ...rest } = record.cliCases;
    expect(
      validateQoderProof({ ...record, cliCases: rest }, supported),
    ).toBeUndefined();
  }
  for (const key of qoderGuardAssertions)
    expect(
      validateQoderProof(
        {
          ...record,
          guardAssertions: { ...record.guardAssertions, [key]: false },
        },
        supported,
      ),
    ).toBeUndefined();
  // Rechecking the same content has stable identity; timestamps do not invalidate
  // successful real acceptance, but actual changes to code/guards do.
  expect(
    validateQoderProof(
      { ...record, createdAt: "2026-01-01T00:00:00Z" },
      supported,
    )?.digest,
  ).toBe(validateQoderProof(record, supported)?.digest);
});

it("rejects absent, unsafe, symlinked, oversized, incomplete and expired local evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-proof-"));
  const folder = join(root, "proofs"),
    path = join(folder, qoderProofName);
  expect(await readQoderProof(root, qoderBinaryHash)).toBeUndefined();
  await mkdir(folder, { mode: 0o700 });
  const binding = await qoderProofBinding(qoderBinaryHash),
    record = fixture(binding);
  await writeFile(path, JSON.stringify(record), { mode: 0o600 });
  const expected = validateQoderProof(record, binding);
  expect(await readQoderProof(root, qoderBinaryHash)).toEqual(expected);
  await chmod(path, 0o644);
  expect(await readQoderProof(root, qoderBinaryHash)).toBeUndefined();
  await chmod(path, 0o600);
  await chmod(folder, 0o755);
  expect(await readQoderProof(root, qoderBinaryHash)).toBeUndefined();
  await chmod(folder, 0o700);
  await writeFile(
    path,
    JSON.stringify({ ...record, sourceFingerprint: "b".repeat(64) }),
  );
  expect(await readQoderProof(root, qoderBinaryHash)).toBeUndefined();
  await writeFile(path, "x".repeat(32769));
  expect(await readQoderProof(root, qoderBinaryHash)).toBeUndefined();
  await writeFile(path, '{"verified":true}');
  expect(await readQoderProof(root, qoderBinaryHash)).toBeUndefined();
  const other = await mkdtemp(join(tmpdir(), "relay-qoder-linked-proof-"));
  await symlink(folder, join(other, "proofs"));
  expect(await readQoderProof(other, qoderBinaryHash)).toBeUndefined();
  const third = await mkdtemp(join(tmpdir(), "relay-qoder-linked-file-"));
  await mkdir(join(third, "proofs"), { mode: 0o700 });
  await writeFile(path, JSON.stringify(record));
  await symlink(path, join(third, "proofs", qoderProofName));
  expect(await readQoderProof(third, qoderBinaryHash)).toBeUndefined();
});

it("refuses missing, ambiguous or oversized source fragments and never evaluates an unknown binary", async () => {
  expect(exactFragment("prefix START one END tail", "START", "END")).toBe(
    "START one ",
  );
  expect(() =>
    exactFragment("START a END START b END", "START", "END"),
  ).toThrow("不唯一");
  expect(() => exactFragment("START a", "START", "END")).toThrow("缺失");
  expect(() =>
    exactFragment("START" + "x".repeat(12001) + "END", "START", "END"),
  ).toThrow();
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-audit-")),
    binary = join(root, "not-cli");
  await writeFile(binary, "throw Error('MUST NOT EVALUATE')");
  await expect(auditQoderBundle(binary)).rejects.toThrow("未核验");
});
