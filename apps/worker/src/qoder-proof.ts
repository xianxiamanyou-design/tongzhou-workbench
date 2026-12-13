// Local, explicit offline policy evidence. This is not model acceptance or a
// general OS sandbox. There is no HTTP writer; restored installs must rerun it.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { release } from "node:os";
import { compatibleNativeDigest } from "./native-proof-compatibility.js";
import { qoderAdapterVersion, qoderPolicyVersion } from "./qoder-policy.js";
import { agentPolicyDependencies, AGENT_POLICY_CONTRACT } from "./agent-policy-dependencies.js";

export const qoderProofName = "qoder-offline-policy.json";
export const qoderCliCases = [
  "old-attachment-control",
  "blocked-attachments",
  "native-tools",
  "controlled-mcp",
] as const;
export const qoderGuardAssertions = [
  "positiveControlReachesBackground",
  "positiveControlEnablesFlags",
  "nativeCallbacksStillRegistered",
  "remoteConfigurationCannotReenable",
  "noBackgroundPreparationOrExecution",
  "systemDnsOverrideCannotBeReenabled",
] as const;
// Execution/permission boundary only. Account telemetry, UI, acceptance reports
// and erased TS contracts do not grant tools and must not revoke real evidence.
export const qoderSecuritySources = [
  "apps/worker/src/qoder-policy.ts",
  "apps/worker/src/qoder-process.ts",
  "apps/worker/src/qoder-runtime.ts",
  "apps/worker/src/connectors.ts",
  "apps/worker/src/qoder-proof.ts",
  "apps/worker/src/native-proof-compatibility.ts",
  "apps/worker/src/native-file-guard.ts",
  "apps/worker/src/qoder-inspection.ts",
  "apps/worker/src/acp-client.ts",
  "apps/worker/src/tool-bridge.ts",
  "apps/worker/src/windows-tool-pipe.ts",
  "apps/worker/src/windows-powershell.ts",
  "apps/worker/src/mcp-stdio.ts",
  "apps/server/src/files.ts",
  "apps/server/src/engine.ts",
  "apps/server/src/goals.ts",
  "apps/server/src/plans.ts",
  "apps/server/src/skills.ts",
  "apps/server/src/collab.ts",
  "apps/server/src/work-access.ts",
  "apps/server/src/work-conversations.ts",
  "apps/server/src/connections.ts",
  "apps/server/src/qoder-access.ts",
  "apps/server/src/app.ts", "apps/server/src/store.ts", "apps/server/src/runtime-releases.ts",
  "apps/server/src/artifact-editing.ts", "scripts/backup.ts",
  "apps/server/src/runtime-integration.ts", "apps/server/src/runtime-acceptance.ts",
  "apps/worker/src/runtime-identity.ts", "apps/worker/src/plugins.ts", "packages/contracts/src/plugins.ts",
  "scripts/qoder-offline-inspection.ts",
  "scripts/qoder-bundle-audit.ts",
  "package-lock.json",
  "tsconfig.json",
];
const sourceRoot = fileURLToPath(new URL("../../../", import.meta.url));
export async function qoderProofBinding(binaryFingerprint: string) {
  const dependencies = await agentPolicyDependencies(sourceRoot, "qoder-cn");
  return {
    // A v1 proof cannot be relabelled as v2. A new offline check must supply
    // this actual binding; historical acceptance records remain unchanged.
    policyContract: AGENT_POLICY_CONTRACT,
    binaryFingerprint,
    adapterVersion: qoderAdapterVersion,
    policyVersion: qoderPolicyVersion,
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    sourceFingerprint: dependencies.policyHash,
  };
}
export type QoderProofBinding = Awaited<ReturnType<typeof qoderProofBinding>>;

/** Pure validation shared with tests; all fields are required, not a 'verified'
 * bit copied from a report. The binding is computed from current source files.
 */
export function validateQoderProof(value: any, binding: QoderProofBinding) {
  if (
    !value ||
    value.format !== 1 ||
    value.kind !== "offline-policy-check" ||
    value.realModelCalls !== 0 ||
    value.simulated !== true ||
    value.network !== "kernel-offline" ||
    Object.entries(binding).some(
      ([key, expected]) => value[key] !== expected,
    ) ||
    binding.platform !== "darwin" ||
    binding.arch !== "arm64"
  )
    return undefined;
  const at = Date.parse(value.createdAt);
  if (!Number.isFinite(at) || at > Date.now() + 60_000) return undefined;
  const checks = value.cliCases;
  if (
    !checks ||
    Object.keys(checks).length !== qoderCliCases.length ||
    qoderCliCases.some((name) => checks[name] !== true)
  )
    return undefined;
  if (
    !value.guardAssertions ||
    qoderGuardAssertions.some((name) => value.guardAssertions[name] !== true)
  )
    return undefined;
  const fragments = value.fragmentHashes;
  if (
    !fragments ||
    ["prefix", "booleans", "flags", "workflows", "codebase", "dns"].some(
      (key) => !/^[a-f0-9]{64}$/.test(fragments[key] ?? ""),
    )
  )
    return undefined;
  return {
    kind: "local-offline-policy" as const,
    digest: createHash("sha256")
      .update(JSON.stringify([binding, fragments]))
      .digest("hex"),
    checkedAt: value.createdAt as string,
  };
}

export async function readQoderProof(root: string, binaryFingerprint: string) {
  let file;
  try {
    const folder = join(root, "proofs"),
      stat = await lstat(folder);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      return undefined;
    file = await open(
      join(folder, qoderProofName),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.size > 32_768 ||
      before.mode & 0o077 ||
      (process.getuid && before.uid !== process.getuid())
    )
      return undefined;
    const text = await file.readFile("utf8"),
      after = await file.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      return undefined;
    const evidence = validateQoderProof(
      JSON.parse(text),
      await qoderProofBinding(binaryFingerprint),
    );
    // Host-maintenance-only compatibility attestation: preserve the prior real
    // acceptance identity after an audited scope-only migration. Exact current
    // digest binding prevents reuse after any execution/CLI/policy change.
    if (evidence) {
      let compatibility;
      try {
        compatibility = await open(join(folder, "qoder-proof-compatibility.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
        const st = await compatibility.stat();
        if (st.isFile() && st.size < 32768 && !(st.mode & 0o077) && (!process.getuid || st.uid === process.getuid())) {
          const link = JSON.parse(await compatibility.readFile("utf8"));
          if (link.kind === "audited-scope-only" && link.currentDigest === evidence.digest &&
              link.binaryFingerprint === binaryFingerprint && /^[a-f0-9]{64}$/.test(link.previousDigest) &&
              link.criticalSourcesUnchanged === true && link.realModelCalls === 0) {
            return { ...evidence, digest: link.previousDigest };
          }
        }
      } catch { /* No compatible evidence: use the fresh identity, fail closed. */ }
      finally { await compatibility?.close(); }
    }
    return evidence ? { ...evidence, digest: await compatibleNativeDigest(root, "qoder-cn", evidence.digest) } : undefined;
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}
