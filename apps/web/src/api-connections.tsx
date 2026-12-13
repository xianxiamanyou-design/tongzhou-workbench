import { useRef, useState } from "react";
import type { ApiProtocol, Project } from "../../../packages/contracts/src/index.js";
import type {
  ApiCheckResult,
  ManagedApiConnection,
} from "../../../packages/contracts/src/api-management.js";
import { api } from "./main.js";

export const apiProtocolName = (protocol: ApiProtocol) =>
  ({
    "openai-chat": "Chat Completions",
    "openai-responses": "Responses",
    "anthropic-messages": "Messages",
  })[protocol];
export function ApiCheckNotice({ result }: { result?: ApiCheckResult }) {
  if (!result) return null;
  return (
    <div className={`api-check-result ${result.status}`} role="status">
      <strong>
        {result.status === "passed"
          ? "目录检查通过"
          : result.status === "limited"
            ? "部分检查未确认"
            : "检查未通过"}
      </strong>
      <p>{result.message}</p>
      <small>
        {new Date(result.checkedAt).toLocaleString()} · 未发送生成请求
      </small>
    </div>
  );
}
export function ApiConnectionForm({
  connection,
  onSaved,
  onCancel,
  projects,
  onBusyChange,
}: {
  connection?: ManagedApiConnection;
  onSaved: (id: string) => Promise<void>;
  onCancel?: () => void;
  projects?: Project[];
  onBusyChange?: (busy: boolean) => void;
}) {
  const [provider, setProvider] = useState(
    connection?.api?.provider ?? "deepseek",
  );
  const [protocol, setProtocol] = useState<ApiProtocol>(
    connection?.api?.protocol ?? "openai-chat",
  );
  const [name, setName] = useState(connection?.name ?? "我的 DeepSeek API");
  const [grants, setGrants] = useState(connection?.projectIds ?? []);
  const [url, setUrl] = useState(
    connection?.api?.baseUrl ?? "https://api.deepseek.com",
  );
  const [secret, setSecret] = useState("");
  const [manual, setManual] = useState(
    Boolean(connection?.api?.manualModels.length),
  );
  const [models, setModels] = useState(
    connection?.api?.manualModels.join("\n") ?? "",
  );
  const [catalog, setCatalog] = useState(
    connection?.apiManagement?.catalog ?? connection?.models ?? [],
  );
  const [selected, setSelected] = useState<string[] | undefined>(
    connection?.apiManagement?.selectedModelIds,
  );
  const [defaultModel, setDefaultModel] = useState(
    connection?.defaultModel ?? "",
  );
  const [search, setSearch] = useState("");
  const [rounds, setRounds] = useState(connection?.api?.maxRounds ?? 12);
  const [tokens, setTokens] = useState(
    connection?.api?.maxOutputTokens ?? 8192,
  );
  const [agreed, setAgreed] = useState(false),
    [busy, setBusy] = useState<"check" | "save" | null>(null);
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<ApiCheckResult>();
  const clientId = useRef(crypto.randomUUID()),
    submitting = useRef(false);
  const options = manual
    ? [
        ...new Set(
          models
            .split(/[\n,]/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ].map((id) => ({ id, name: id }))
    : secret.trim() && result?.status !== "passed"
      ? []
      : catalog;
  const chosen = selected
    ? options.filter((m) => selected.includes(m.id))
    : options;
  const canKeepKey = Boolean(
    connection?.api &&
    connection.api.baseUrl === url.trim().replace(/\/+$/, "") &&
    connection.api.protocol === protocol &&
    connection.api.provider === provider,
  );
  const valid = agreed && name.trim() && url && (secret.trim() || canKeepKey);
  function invalidateDestination() {
    setSecret("");
    setAgreed(false);
    setResult(undefined);
    setCatalog([]);
    setSelected(undefined);
    setDefaultModel("");
    setNotice("");
  }
  const payload = (save: boolean) => ({
    name,
    provider,
    protocol,
    baseUrl: url,
    ...(secret.trim() ? { apiKey: secret.trim() } : {}),
    manualModels: manual ? options.map((m) => m.id) : [],
    ...(save && selected && options.length
      ? { selectedModelIds: selected }
      : {}),
    ...(save && defaultModel && chosen.some((m) => m.id === defaultModel)
      ? { defaultModel }
      : {}),
    maxRounds: rounds,
    maxOutputTokens: tokens,
    acknowledgeDestination: agreed,
    ...(connection
      ? { expectedRevision: connection.apiManagement?.revision ?? 0 }
      : { clientRequestId: clientId.current }),
    ...(save && result?.receipt ? { checkReceipt: result.receipt } : {}),
    ...(save && projects ? { projectIds: grants } : {}),
  });
  async function check() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy("check");
    onBusyChange?.(true);
    setNotice("");
    setResult(undefined);
    try {
      const r = await api<ApiCheckResult>(
        connection
          ? `/model-api/connections/${connection.id}/check-draft`
          : "/model-api/check",
        payload(false),
      );
      setResult(r);
      if (r.status === "passed") {
        setCatalog(r.models);
        // Never silently substitute a removed default model.
        if (!connection && !defaultModel)
          setDefaultModel(r.models[0]?.id ?? "");
      }
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(null);
      onBusyChange?.(false);
      submitting.current = false;
    }
  }
  async function save() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy("save");
    onBusyChange?.(true);
    setNotice("");
    try {
      const c = await api<ManagedApiConnection>(
        `/model-api/connections${connection ? `/${connection.id}` : ""}`,
        payload(true),
      );
      setSecret("");
      setAgreed(false);
      await onSaved(c.id);
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(null);
      onBusyChange?.(false);
      submitting.current = false;
    }
  }
  return (
    <section className="api-connection-form" aria-label="配置模型 API">
      <div className="api-editor-heading">
        <h2>{connection ? "编辑 API 连接" : "添加模型 API"}</h2>
        {onCancel && (
          <button disabled={Boolean(busy)} onClick={onCancel}>
            取消编辑
          </button>
        )}
      </div>
      <p>
        {connection
          ? `正在修改原连接 #${connection.id.slice(0, 8)}，不会另建副本，历史任务保留。`
          : "先填写地址和密钥，再检查、选模型、保存；此处不会调用模型生成内容。"}
      </p>
      {notice && <p role="alert">{notice}</p>}
      <fieldset disabled={Boolean(busy) || connection?.state === "archived"}>
        <legend>1 · 服务与密钥</legend>
        <label>
          服务类型
          <select
            aria-label="API 服务类型"
            value={provider}
            onChange={(e) => {
              const v = e.target.value as typeof provider;
              setProvider(v);
              invalidateDestination();
              if (v === "deepseek") {
                setUrl("https://api.deepseek.com");
                setProtocol("openai-chat");
                if (!connection) setName("我的 DeepSeek API");
              } else {
                setUrl("");
                if (!connection) setName("我的兼容 API");
              }
            }}
          >
            <option value="deepseek">DeepSeek 官方</option>
            <option value="compatible">兼容 API / 中转站</option>
          </select>
        </label>
        <label>
          连接昵称
          <input
            aria-label="API 连接昵称"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          API 基础地址
          <input
            aria-label="API 基础地址"
            type="url"
            value={url}
            disabled={provider === "deepseek"}
            placeholder="https://服务商/v1"
            onChange={(e) => {
              setUrl(e.target.value);
              invalidateDestination();
            }}
          />
        </label>
        <label>
          接口协议
          <select
            aria-label="API 接口协议"
            value={protocol}
            disabled={provider === "deepseek"}
            onChange={(e) => {
              setProtocol(e.target.value as ApiProtocol);
              invalidateDestination();
            }}
          >
            <option value="openai-chat">OpenAI 兼容 · Chat Completions</option>
            <option value="openai-responses">OpenAI 兼容 · Responses</option>
            <option value="anthropic-messages">
              Anthropic 兼容 · Messages
            </option>
          </select>
        </label>
        <label>
          API Key
          <input
            aria-label="API Key"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              setResult(undefined);
              setNotice("");
            }}
            placeholder={
              canKeepKey
                ? "已保存密钥；留空保留，填写即更换"
                : "填写此服务商的 API Key"
            }
          />
        </label>
        <small>
          已保存的密钥不回显；可以直接检查原密钥。新密钥只在点击保存后加密保存，不进入任务或备份。
        </small>
        <label className="check-line">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
          />
          我确认接收地址和协议；允许向此服务商检查目录，后续模型调用另行确认，费用由其
          API 账户承担
        </label>
        <button disabled={!valid} onClick={() => void check()}>
          {busy === "check"
            ? "正在检查地址与密钥…"
            : "保存前检查（不调用模型）"}
        </button>
        <small>
          仅请求
          /models。目录成功不保证余额、所有模型权限或工具能力；没有目录接口时不会把密钥误判为无效。
        </small>
        <ApiCheckNotice result={result} />
        <details>
          <summary>网络与安全说明</summary>
          <p>
            仅允许公开 HTTPS，校验证书，不跟随重定向。遇到代理 198.18/15
            虚拟地址时，向固定的阿里公共 DNS
            发送域名进行加密解析，不发送密钥或正文；取得公开地址后固定连接。解析仍为内网时拒绝访问。不修改系统网络设置。
          </p>
        </details>
      </fieldset>
      <fieldset disabled={Boolean(busy) || connection?.state === "archived"}>
        <legend>2 · 这条连接使用哪些模型</legend>
        <label>
          模型来源
          <select
            aria-label="API 模型来源"
            value={manual ? "manual" : "remote"}
            onChange={(e) => {
              setManual(e.target.value === "manual");
              setSelected(undefined);
              setDefaultModel("");
            }}
          >
            <option value="remote">服务商模型目录</option>
            <option value="manual">手动填写模型 ID</option>
          </select>
        </label>
        {manual && (
          <>
            <label>
              手工模型 ID
              <textarea
                aria-label="API 手工模型 ID"
                rows={3}
                value={models}
                onChange={(e) => {
                  setModels(e.target.value);
                  setSelected(undefined);
                }}
                placeholder="每行一个准确模型 ID"
              />
            </label>
            <small>
              用于服务商没有目录接口的情况；手工填写不代表密钥及模型已验证。不自动切换协议或模型。
            </small>
          </>
        )}
        {!options.length ? (
          <p className="muted">
            先检查取得目录，或手动填写模型 ID。也可以先保存为待检查连接。
          </p>
        ) : (
          <>
            <div className="api-model-toolbar">
              <input
                aria-label="搜索 API 模型"
                placeholder="搜索名称或模型 ID"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <button onClick={() => setSelected(undefined)}>选用全部</button>
              <span>
                已选 {chosen.length} / {options.length}
              </span>
            </div>
            <div className="api-model-list" aria-label="API 模型目录">
              {options
                .filter((m) =>
                  `${m.id} ${m.name}`
                    .toLowerCase()
                    .includes(search.toLowerCase()),
                )
                .map((m) => (
                  <label className="api-model-row" key={m.id}>
                    <input
                      type="checkbox"
                      aria-label={`选用 ${m.id}`}
                      checked={!selected || selected.includes(m.id)}
                      onChange={(e) => {
                        const ids = selected ?? options.map((x) => x.id);
                        setSelected(
                          e.target.checked
                            ? [...ids, m.id]
                            : ids.filter((x) => x !== m.id),
                        );
                      }}
                    />
                    <span>
                      <strong>{m.name}</strong>
                      <code>{m.id}</code>
                    </span>
                    <small>
                      {manual ? "手工 ID · 未验证" : "服务商目录 · 未逐个试用"}
                    </small>
                  </label>
                ))}
            </div>
            <label>
              连接默认模型
              <select
                aria-label="API 默认模型"
                value={
                  chosen.some((m) => m.id === defaultModel) ? defaultModel : ""
                }
                onChange={(e) => setDefaultModel(e.target.value)}
              >
                <option value="">请选择默认模型</option>
                {chosen.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.id}
                  </option>
                ))}
              </select>
            </label>
            <small>
              只影响此连接的新任务，历史请求不改写。思考设置暂用服务商默认；目录元数据不等于已适配。
            </small>
          </>
        )}
        <details>
          <summary>高级设置：请求限额</summary>
          <label>
            每步最多请求轮数
            <input
              type="number"
              min={1}
              max={20}
              value={rounds}
              onChange={(e) => setRounds(Number(e.target.value))}
            />
          </label>
          <label>
            每轮最大输出 Token
            <input
              type="number"
              min={256}
              max={16384}
              value={tokens}
              onChange={(e) => setTokens(Number(e.target.value))}
            />
          </label>
        </details>
        {projects && <fieldset disabled={Boolean(busy)}>
          <legend>允许哪些共享项目提交请求</legend>
          <small>个人项目默认可用；不会自动授权新的共享项目。</small>
          {projects.filter(p => p.visibility === "shared").map(p => <label className="check-line" key={p.id}>
            <input type="checkbox" checked={grants.includes(p.id)} onChange={e => setGrants(e.target.checked ? [...grants, p.id] : grants.filter(id => id !== p.id))}/>{p.name}
          </label>)}
        </fieldset>}
        <div className="tool-actions">
          <button
            disabled={!valid || selected?.length === 0}
            onClick={() => void save()}
          >
            {busy === "save"
              ? "保存中…"
              : connection
                ? "保存修改（不调用模型）"
                : "保存 API 配置（不调用模型）"}
          </button>
        </div>
        {!result && (
          <small>
            尚未检查本次配置。保存本身不发送网络请求；保存后仍需检查。
          </small>
        )}
      </fieldset>
    </section>
  );
}
