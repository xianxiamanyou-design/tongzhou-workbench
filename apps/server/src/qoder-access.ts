import type {
  AgentConnection,
  AgentProductStatus,
  QoderAcceptance,
  Task,
} from "../../../packages/contracts/src/index.js";
import type { Store } from "./store.js";
import { assertRuntimeAcceptanceAccess, type RuntimeCandidateProbe } from "./runtime-acceptance.js";
import {
  qoderAdapterVersion,
  qoderPolicyVersion,
  qoderVerificationFingerprint,
} from "../../worker/src/qoder-policy.js";
import {
  qoderBinaryHash,
  qoderRelease,
} from "../../worker/src/qoder-process.js";

export const qoderFingerprint = qoderVerificationFingerprint;
export function qoderSafetyReady(
  report: AgentProductStatus | undefined,
  simulated: boolean,
) {
  return Boolean(
    report &&
    report.id === "qoder-cn" &&
    report.installed &&
    report.authenticated === true &&
    report.protocolChecked &&
    report.modelCatalogChecked &&
    report.isolation?.runtime === "verified" &&
    (simulated ||
      (report.isolation.evidence?.kind === "local-offline-policy" &&
        /^[a-f0-9]{64}$/.test(report.isolation.evidence.digest))) &&
    report.binaryFingerprint === qoderBinaryHash &&
    report.version === qoderRelease &&
    report.adapterVersion === qoderAdapterVersion &&
    report.toolPolicyVersion === qoderPolicyVersion &&
    Boolean(report.simulated) === simulated,
  );
}

/** The validation flag alone grants nothing; the server's immutable registry must agree. */
export function assertQoderAccess(
  store: Store,
  connection: AgentConnection,
  task: Task,
  requestId: string,
  simulated: boolean,
) {
  if (connection.agent !== "qoder-cn") return;
  if (task.sessionBindingId) throw Error("Qoder 暂不支持会话续接");
  const candidate = assertRuntimeAcceptanceAccess(store, connection, task, requestId);
  if (candidate) {
    const probe = store.all<RuntimeCandidateProbe>("runtime_candidate_probe").filter(p =>
      p.connectionId === candidate.connectionId && p.releaseId === candidate.releaseId && !p.invalidatedAt).at(-1);
    if (!qoderSafetyReady(probe?.report, simulated) ||
      probe?.verificationFingerprint !== connection.verificationFingerprint ||
      connection.verificationFingerprint !== qoderFingerprint(probe!.report!))
      throw Error("Qoder 候选独立策略检查缺失或过期；正式接入记录不能代替");
    return;
  }
  const report = store
    .all<AgentProductStatus>("product_inspection")
    .find((r) => r.id === "qoder-cn");
  if (
    !qoderSafetyReady(report, simulated) ||
    connection.verificationFingerprint !== qoderFingerprint(report!)
  )
    throw Error("Qoder 运行时权限证据未通过或已过期，未开放执行");
  if (connection.releaseState === "ready") return;
  const suite = store
    .all<QoderAcceptance>("qoder_acceptance")
    .find(
      (s) =>
        s.connectionId === connection.id &&
        s.projectId === task.projectId &&
        s.ownerId === task.ownerId &&
        s.fingerprint === connection.verificationFingerprint &&
        Object.values(s.steps).some(
          (step) =>
            step?.taskId === task.id && step.clientRequestId === requestId,
        ),
    );
  const project = store.get<any>("project", task.projectId);
  if (
    !suite ||
    !task.validationStep ||
    project.visibility !== "private" ||
    project.ownerId !== connection.ownerId ||
    task.ownerId !== connection.ownerId
  )
    throw Error("Qoder 完整验收尚未通过，只允许服务器登记的私有验收任务");
}
