import type { ModelOption } from "../../../packages/contracts/src/index.js";
import type { ApiCheckResult } from "../../../packages/contracts/src/api-management.js";
import {
  ApiHttpError,
  ApiNotSentError,
  type ApiTransport,
} from "./api-http.js";

export function parseApiModels(data: any, key: string): ModelOption[] {
  if (JSON.stringify(data)?.includes(key))
    throw Error("API 响应含凭据内容，已阻止保存");
  if (!Array.isArray(data?.data))
    throw Error("服务商未返回标准模型目录；请核对基础地址，或使用手动模型 ID");
  if (data.data.length > 5000)
    throw Error("目录超过 5000 项上限；请使用手动模型 ID，不自动截断");
  const models: ModelOption[] = data.data
    .filter(
      (m: any) =>
        typeof m.id === "string" &&
        m.id.length <= 150 &&
        /^[\w./:@+-]+$/.test(m.id),
    )
    .map((m: any) => ({
      id: m.id,
      name:
        typeof (m.name ?? m.display_name) === "string" &&
        (m.name ?? m.display_name).length <= 150
          ? (m.name ?? m.display_name)
          : m.id,
    }));
  if (!models.length)
    throw Error("模型目录为空；请核对账号权限，或填写服务商提供的模型 ID");
  return [...new Map(models.map((m) => [m.id, m])).values()];
}

export async function inspectApiCatalog(
  baseUrl: string,
  protocol: string,
  key: string,
  transport: ApiTransport,
): Promise<ApiCheckResult> {
  const base = {
    checkedAt: new Date().toISOString(),
    models: [] as ModelOption[],
    authentication: "unknown" as const,
  };
  try {
    const models = parseApiModels(
      await transport(`${baseUrl}/models`, key, protocol),
      key,
    );
    return {
      ...base,
      status: "passed",
      category: "catalog",
      models,
      authentication: "accepted",
      message:
        "目录检查通过：服务商接受了本次请求。未调用生成接口，不能据此保证每个模型可生成或支持工具。",
    };
  } catch (e) {
    if (e instanceof ApiHttpError) {
      const s = e.status;
      return {
        ...base,
        status: [404, 405, 501].includes(s) ? "limited" : "failed",
        category:
          s === 401
            ? "authentication"
            : s === 403
              ? "permission"
              : s === 402
                ? "balance"
                : s === 429
                  ? "rate_limit"
                  : "endpoint",
        authentication: s === 401 ? "rejected" : "unknown",
        message: [404, 405, 501].includes(s)
          ? `目录接口不支持或基础地址不对（${s}）。可核对地址，或填写准确模型 ID；密钥有效性仍未知。`
          : e.message,
      };
    }
    return {
      ...base,
      status: "failed",
      category: e instanceof ApiNotSentError ? "network" : "format",
      message:
        e instanceof Error && !e.message.includes(key)
          ? e.message.slice(0, 350)
          : "检查失败，已隐藏可能包含凭据的响应；请核对地址及协议。",
    };
  }
}
