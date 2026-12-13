// One-time audited maintenance, not a generic "trust current files" command.
// The reviewed delta adds separate device execution and restrictive archival
// checks. Local model transport/tools/policies are byte-identical to acceptance.
import { readFile, writeFile, open, unlink, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { qoderSecuritySources, qoderProofBinding, validateQoderProof } from "../apps/worker/src/qoder-proof.js";
import { qoderBinaryHash } from "../apps/worker/src/qoder-process.js";
import { deploymentSchema, fingerprintDeployment } from "../apps/worker/src/zcode-deployment.js";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { QoderAcceptance } from "../apps/server/src/qoder-acceptance.js";
import { checkedZCodeBinary, ZCODE_CLI_HASH, ZCODE_PROVIDER_HASH } from "../apps/worker/src/zcode-binary.js";
const root = resolve(".local"), sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const reviewed: Record<string, string> = {
  "apps/server/src/engine.ts": "086f776b839f1c00d5ff434c7ee1068d22de33c513ad97adf0be4ae28ad16f12",
  "apps/server/src/collab.ts": "5600fa010138d376b04bd9a755ca576431c014f53f59f1a627976e26a28a7207",
  "apps/server/src/connections.ts": "4f96ec4dba9172da3722e8078f81751af2c48cb6b7aa2af525706ddfa74f784b",
  "apps/server/src/work-access.ts": "fadfd02577069d50256ed71894269f3f8c928b3b226aa6e4201be3926b5a88cc",
  "apps/worker/src/qoder-proof.ts": "99308d5abeae07105729c3ecef5baddb784569a0a37f18fad67b577d8fa7f528",
  "apps/worker/src/zcode-deployment.ts": "a1aaeb4d289d60fb51138984305ae10b6ab157584f4485c6264f2f2112161174",
  "apps/worker/src/native-proof-compatibility.ts": "575f66e0f65fa1064dab8013e3846b96acbbb379593d648cad7e0f146911e27d",
  "apps/worker/src/zcode-driver.ts": "fc4a0ed05e6db2bd322e3312af76e1f5eb23de530c21abd0b44521e6043c1d90",
  "apps/worker/src/zcode-runtime-home.ts": "c68b37d1141f18d3c4b122d59440073f76ee52f6f2664374bd27613fc1dae617",
  "apps/worker/src/zcode-binary.ts": "3744bc5bbb4726b8653bdb046dd96f1e1e761fb608106afdb68049af726c9050",
  ".local/zcode-host-G5T0ne/start-host.mjs": "34f16e316629d171ab711ff16947ac02064dc3fbec26b5fc4ee84a5bfcc1e1cd",
  ".local/zcode-host-G5T0ne/packages/server/dist/entry-http.js": "afa5458a993cb1be99e3030378702e1702c86d907ff40dcc3bb82aaf5cb94a3f",
  ".local/zcode-host-G5T0ne/packages/server/dist/chunk-FN7AK4QI.js": "d9cba880f2f4f9fc0cfc044a8374fe33c476e726081e35264fd70b79291d8362",
  ".local/zcode-host-G5T0ne/packages/server/dist/ssh-backend-TAEEJQO2.js": "1e9b7893750e0e9aa87186f6a820b2678b2498a1e12c49341adf50f781baad52",
  "apps/server/src/qoder-acceptance.ts": "505944ba3112cff637bc124e00fa9c7ef9e6611ef9de43f0b2e8a768e3398134",
  "packages/contracts/src/index.ts": "530a8ccae30548e68ec82e1324e5367698ef538559a074924344acf8c3c3822b",
};
for (const [path, hash] of Object.entries(reviewed)) if (sha(await readFile(path)) !== hash) throw Error(`维护审阅版本不符：${path}`);
const baseline = JSON.parse(await readFile(join(root, "proofs/qoder-proof-compatibility.json"), "utf8"));
for (const path of qoderSecuritySources.filter(p => !reviewed[p]))
  if (baseline.hashes[path] !== sha(await readFile(path))) throw Error(`本机执行边界已经变化：${path}`);
const archive = join(root, "backups/native-connections-20260929-1546/source-after.tgz");
if (sha(await readFile(archive)) !== baseline.archiveHash) throw Error("历史源码档案不符");
const manifest = deploymentSchema.parse(JSON.parse(await readFile(join(root, "zcode-host-deployment.json"), "utf8")));
await checkedZCodeBinary(join(root, manifest.hostDirectory));
const patch = JSON.parse(await readFile("scripts/zcode-host-patch-v3/manifest.json", "utf8"));
for (const f of patch.files) if (sha(await readFile(join(root, manifest.hostDirectory, f.path))) !== f.after) throw Error("原已验收Host源码变化");
for (const file of manifest.files) if (!reviewed[file.path] && sha(await readFile(file.path)) !== file.hash) throw Error(`Host执行文件变化：${file.path}`);
// Validate old reviewed authority bytes against the immutable reviewed archive.
for (const path of ["apps/server/src/engine.ts", "apps/server/src/collab.ts", "apps/server/src/connections.ts", "apps/server/src/work-access.ts"])
  if (sha(execFileSync("tar", ["-xOf", archive, path])) !== baseline.hashes[path]) throw Error("历史授权源码不符");
const fresh = validateQoderProof(JSON.parse(await readFile(join(root, "proofs/qoder-offline-policy.json"), "utf8")), await qoderProofBinding(qoderBinaryHash));
if (!fresh) throw Error("先完成当前版本离线CLI权限检查，不会复用旧模拟结果");
const lock = await open(join(root, "server.lock"), "wx", 0o600); await lock.writeFile(JSON.stringify({ pid: process.pid })); await lock.close();
let engine: Engine | undefined;
try {
  engine = new Engine(root);
  if (engine.store.all<any>("run").some(r => ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(r.state))) throw Error("仍有在途运行");
  const counts = engine.store.all("run").length;
  const oldQ = engine.store.get<any>("qoder_acceptance", baseline.suiteId), oldZ = engine.store.get<any>("zcode_acceptance", "bae54c45-b9d2-48a0-bcea-f4d29b8c7025");
  if (!oldQ.releasedAt || !oldZ.releasedAt) throw Error("没有已完成的本机真实交付证据");
  const paths = new Set([...manifest.files.map(f=>f.path), ...Object.keys(reviewed).filter(p=>p.startsWith(".local/zcode-host") || p === "apps/worker/src/zcode-binary.ts" || p === "apps/worker/src/native-proof-compatibility.ts"), `.local/${manifest.hostDirectory}/runtime/zcode.cjs`, `.local/${manifest.hostDirectory}/runtime/zcode-builtin.json`]);
  const full = { ...manifest, files: [...paths].map(path=>({path,hash:"0".repeat(64)})) };
  const current = await fingerprintDeployment(resolve("."), full);
  await mkdir(join(root, "proofs"), { recursive: true, mode: 0o700 });
  for (const [product, digest, previous] of [["qoder-cn", fresh.digest, baseline.previousDigest], ["zcode", current.fingerprint, oldZ.fingerprint]])
    await writeFile(join(root, "proofs", `${product}-local-maintenance.json`), JSON.stringify({
      kind: "audited-compatible-local-update", product, currentDigest: digest, previousDigest: previous,
      nativeRuntimeSourcesUnchanged: product === "qoder-cn", reviewedAuthorityChanges: "restrictive-or-device-isolated",
      ...(product === "zcode" ? {verifiedRuntimeRelocation:{cliHash:ZCODE_CLI_HASH,providerHash:ZCODE_PROVIDER_HASH,onlyStartupPathsChanged:true}} : {}),
      reviewedFiles: Object.keys(reviewed), reviewArchiveHash: baseline.archiveHash, checkedAt: new Date().toISOString(), realModelCalls: 0,
      note: "本机协议/工具/模型行为未变；设备分支隔离、归档保护、历史时间保留；ZCode仅迁移至字节一致的官方固定CLI/供应商文件，受控Host源码不变。离线权限重新核验，旧真实结果保持历史，不补造新生成。",
    }), { mode: 0o600 });
  await writeFile(join(root, "zcode-host-deployment.json"), JSON.stringify({ ...full, files: current.entries }, null, 2), { mode: 0o600 });
  const connections = new Connections(engine, new Collab(engine, new Auth(engine.store)));
  for (const [product, suite] of [["qoder-cn", oldQ], ["zcode", oldZ]] as const) {
    await connections.check(suite.connectionId, "local-owner"); // Empty session, no prompt.
    const acceptance = new QoderAcceptance(connections, product);
    if (!acceptance.status("local-owner").canRelease) throw Error(`${product}旧交付核对或新权限检查未通过`);
    acceptance.release("local-owner");
  }
  if (engine.store.all("run").length !== counts) throw Error("维护不得建立模型运行");
  console.log(JSON.stringify({ restored: ["qoder-cn", "zcode"], newModelRuns: 0, emptySessionChecks: 2, oldRealEvidenceUnchanged: true }));
} finally { await engine?.shutdown(); await unlink(join(root, "server.lock")); }
