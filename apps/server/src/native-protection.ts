import type { AgentConnection, AgentProductStatus } from "../../../packages/contracts/src/index.js";
import type { Engine } from "./engine.js";
import { readQoderProof } from "../../worker/src/qoder-proof.js";
import { qoderBinaryHash } from "../../worker/src/qoder-process.js";
import { inspectZCodeDeployment } from "../../worker/src/zcode-deployment.js";
import { fileURLToPath } from "node:url";
import { qoderFingerprint, qoderSafetyReady } from "./qoder-access.js";
import { zcodeSafetyReady } from "./zcode-access.js";

type ProtectedConnection = AgentConnection & { agent: "qoder-cn" | "zcode" };
type Check = (connection: ProtectedConnection, report?: AgentProductStatus) => Promise<boolean>;

/** Metadata-only startup check: no CLI session, authentication or model request.
 * A stale green card must not claim that the current execution files are ready.
 * Historical acceptance records and login profiles are never rewritten here.
 */
export async function refreshNativeProtection(engine: Engine, check?: Check) {
  if (engine.simulated) return [];
  const inspect: Check = check ?? (async (connection, report) => {
    if (!report || report.isolation?.runtime !== "verified") return false;
    if (connection.agent === "qoder-cn") {
      const proof = await readQoderProof(engine.root, qoderBinaryHash);
      return !!proof && qoderSafetyReady(report, false) && connection.verificationFingerprint === qoderFingerprint(report) &&
        report.isolation.evidence?.kind === proof.kind && report.isolation.evidence?.digest === proof.digest;
    }
    const deployment = await inspectZCodeDeployment(fileURLToPath(new URL("../../../", import.meta.url)), engine.root);
    return zcodeSafetyReady(report, false) && deployment.state === "verified" && deployment.fingerprint === report.binaryFingerprint &&
      deployment.fingerprint === connection.verificationFingerprint;
  });
  const invalidated: string[] = [];
  for (const connection of engine.store.all<AgentConnection>("agent_connection")) {
    if (!["qoder-cn", "zcode"].includes(connection.agent) || connection.deviceId !== "local-mac" ||
        connection.deviceLocalConnectionId || (connection as AgentConnection & {removal?: unknown}).removal ||
        (connection.health !== "ready" && connection.releaseState !== "ready")) continue;
    const report = engine.store.all<AgentProductStatus>("product_inspection").find(r => r.id === connection.agent);
    let valid = false;
    try { valid = await inspect(connection as ProtectedConnection, report); } catch { /* Fail closed, without disclosing local paths. */ }
    if (valid) continue;
    engine.store.transaction(() => {
      engine.store.put("agent_connection", {...connection, health: "unchecked", releaseState: "verification_only",
        realTaskVerified: false, configVersion: (connection.configVersion ?? 1) + 1});
      for (const request of engine.store.all<any>("execution_request")) if (request.connectionId === connection.id && request.state === "pending")
        engine.store.put("execution_request", {...request, state: "expired", closeReason: "当前执行保护证据待检查；登录和历史成果保留，请重新预览"});
      const goals = new Set(engine.store.all<any>("work_goal")
        .filter(g => g.developer?.connectionId === connection.id || g.reviewer?.connectionId === connection.id).map(g => g.id));
      for (const grant of engine.store.all<any>("goal_grant")) if (goals.has(grant.goalId) && !grant.revokedAt)
        engine.store.put("goal_grant", {...grant, revokedAt: new Date().toISOString()});
      if (report) engine.store.put("product_inspection", {...report, executable: false, realTaskVerified: false,
        isolation: report.isolation ? {...report.isolation, runtime: "unknown"} : undefined,
        nextStep: "当前执行保护文件与历史检查不一致；重新检查，不需要重复登录。旧真实验收仅作为历史保留。"});
    });
    invalidated.push(connection.agent);
  }
  return invalidated;
}
