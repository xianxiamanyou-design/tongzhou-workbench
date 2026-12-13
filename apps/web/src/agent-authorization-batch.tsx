import { useRef, useState } from "react";
import type {
  AgentGatewayAuthorizationInput,
  AgentGatewayAuthorizationResult,
  AgentGatewayConnection,
  AgentGatewayOverview,
} from "../../../packages/contracts/src/agent-gateway.js";

export function batchEligibility(
  connection: AgentGatewayConnection,
  overview: AgentGatewayOverview,
) {
  if (connection.state !== "active") return "连接已撤销";
  if (
    connection.projectScope === "all-accessible" &&
    connection.dataAccess === "task"
  )
    return "已经按工作提供资料，无需调整";
  if (
    overview.jobs.some(
      (job) =>
        job.connectionId === connection.id &&
        ["claimed", "unknown", "submitted"].includes(job.state),
    )
  )
    return "有已领取、待核实或待检查的成果，先处理原任务";
  return "";
}

export function batchAuthorization(
  connection: AgentGatewayConnection,
  overview: AgentGatewayOverview,
  requestId: string,
): AgentGatewayAuthorizationInput {
  if (batchEligibility(connection, overview))
    throw Error("当前连接不可批量调整");
  return {
    projectScope: "all-accessible",
    dataAccess: "task",
    projectIds: [],
    scopes: [...connection.scopes],
    expectedRevision: connection.authorizationRevision ?? 0,
    expectedPendingJobIds: overview.jobs
      .filter(
        (job) => job.connectionId === connection.id && job.state === "pending",
      )
      .map((job) => job.id),
    requestId,
  };
}

type Entry = {
  connection: AgentGatewayConnection;
  body: AgentGatewayAuthorizationInput;
  result?: AgentGatewayAuthorizationResult;
};

/** Each connection keeps its own compare-and-swap and receipt. No silent batch retry. */
export function AgentAuthorizationBatch({
  overview,
  csrf,
  onApplied,
  onClose,
}: {
  overview: AgentGatewayOverview;
  csrf: () => string;
  onApplied: (connection: AgentGatewayConnection) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(() =>
    overview.connections
      .filter((c) => !batchEligibility(c, overview))
      .map((c) => c.id),
  );
  const [entries, setEntries] = useState<Entry[]>();
  const [busy, setBusy] = useState(false),
    [uncertain, setUncertain] = useState(false),
    [error, setError] = useState("");
  const sending = useRef(false);
  const done = !!entries?.length && entries.every((entry) => entry.result);
  function preview() {
    setEntries(
      overview.connections
        .filter((c) => selected.includes(c.id))
        .map((connection) => ({
          connection,
          body: batchAuthorization(connection, overview, crypto.randomUUID()),
        })),
    );
    setError("");
  }
  async function confirm() {
    if (!entries || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    const current = entries.map((entry) => ({ ...entry }));
    try {
      for (let index = 0; index < current.length; index++) {
        const entry = current[index];
        if (entry.result) continue;
        const controller = new AbortController(),
          timer = window.setTimeout(() => controller.abort(), 20_000);
        try {
          const response = await fetch(
            `/api/agent-access/connections/${encodeURIComponent(entry.connection.id)}/authorization`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Relay-CSRF": csrf(),
              },
              body: JSON.stringify(entry.body),
              signal: controller.signal,
            },
          );
          const result = await response.json();
          if (
            !response.ok &&
            [400, 401, 403, 404, 409].includes(response.status)
          ) {
            setUncertain(false);
            setError(
              `${entry.connection.name}：${result.error ?? "原授权或任务已变化"}。后续连接未提交；关闭后刷新并重新预览。已完成的调整保留。`,
            );
            return;
          }
          if (
            !response.ok ||
            result.connection?.id !== entry.connection.id ||
            typeof result.changed !== "boolean" ||
            !Array.isArray(result.cancelledJobIds)
          )
            throw Error("未取得完整结果");
          entry.result = result;
          onApplied(result.connection);
          setEntries([...current]);
          setUncertain(false);
        } catch {
          setUncertain(true);
          setError(
            `${entry.connection.name}：提交结果待核实，后续连接尚未提交。请保留本页并核对同一请求；不会重新创建连接或重做已完成的调整。`,
          );
          return;
        } finally {
          window.clearTimeout(timer);
        }
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="gateway-authorization" aria-label="批量调整原连接">
      <h3>一次调整已有连接</h3>
      <p>
        调整为“所有可访问项目中可选用，只读取本次工作所选资料”。保留每个连接的原身份和允许操作，不增加后台调用、队友调用或模型权限。
      </p>
      {!entries ? (
        <>
          {overview.connections.map((connection) => {
            const reason = batchEligibility(connection, overview);
            return (
              <label className="gateway-check" key={connection.id}>
                <input
                  type="checkbox"
                  disabled={!!reason}
                  checked={selected.includes(connection.id)}
                  onChange={(event) =>
                    setSelected((ids) =>
                      event.target.checked
                        ? [...ids, connection.id]
                        : ids.filter((id) => id !== connection.id),
                    )
                  }
                />
                <span>
                  <strong>{connection.name}</strong>
                  {reason && <small>{reason}</small>}
                </span>
              </label>
            );
          })}
          <button disabled={!selected.length} onClick={preview}>
            预览这批授权调整
          </button>
        </>
      ) : (
        <>
          <ul>
            {entries.map((entry) => (
              <li key={entry.connection.id}>
                <strong>{entry.connection.name}</strong> ·{" "}
                {entry.result ? "调整已确认" : "尚未确认"}
                <br />
                原范围：
                {entry.connection.projectScope === "all-accessible"
                  ? "所有可访问项目"
                  : entry.connection.projectIds
                      .map(
                        (id) =>
                          overview.projects.find((p) => p.id === id)?.name ??
                          "已无权查看的项目",
                      )
                      .join("、")}
                ；资料：
                {entry.connection.dataAccess === "task"
                  ? "本次工作"
                  : "原项目资料"}
                。<br />
                调整后：所有可访问项目／本次工作资料；允许操作保持{" "}
                {entry.body.scopes.length} 项；取消{" "}
                {entry.body.expectedPendingJobIds.length} 项待领取工作。
              </li>
            ))}
          </ul>
          <p>
            尚未领取的工作将取消，需要重新交付。浏览器 OAuth
            客户端需要再次确认；已自动配置的本机身份保留。各连接逐项保存，某一项失败会停止后续提交，不撤回已完成的调整。
          </p>
          {done ? (
            <p role="status">这批调整已全部确认，原身份保留。</p>
          ) : (
            <button
              className="primary"
              disabled={busy || (!!error && !uncertain)}
              onClick={() => void confirm()}
            >
              {busy
                ? "正在逐项核对…"
                : uncertain
                  ? "核对同一请求并继续"
                  : "确认这批授权调整"}
            </button>
          )}
          {!busy &&
            !uncertain &&
            !entries.some((entry) => entry.result) &&
            !error && (
              <button onClick={() => setEntries(undefined)}>返回选择</button>
            )}
        </>
      )}
      {error && (
        <p role="alert" className="gateway-message error">
          {error}
        </p>
      )}
      <button disabled={busy || uncertain} onClick={onClose}>
        {done ? "完成并刷新" : "关闭批量调整"}
      </button>
    </section>
  );
}
