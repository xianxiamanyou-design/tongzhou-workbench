import https from "node:https";
import { isIP } from "node:net";

export const fakeAddress = (address: string) =>
  /^198\.(?:18|19)\./.test(address) && isIP(address) === 4;

/** Fixed resolver, no credentials, no redirects. Only used for proxy fake-IP results.
 * The caller still checks every returned address and pins the API socket to it.
 * This does not change the OS resolver or trust a private destination. */
export function resolvePublicApi(
  host: string,
): Promise<{ address: string; family: number }[]> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      `https://dns.alidns.com/resolve?name=${encodeURIComponent(host)}&type=A`,
      {
        agent: false,
        headers: { Accept: "application/json" },
        timeout: 6000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error("公开解析服务不可用"));
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 32768) req.destroy(Error("解析响应超限"));
          else chunks.push(chunk);
        });
        res.on("error", () => reject(Error("公开解析响应中断")));
        res.on("end", () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (data.Status !== 0 || !Array.isArray(data.Answer)) throw Error();
            const records = data.Answer.filter((r: any) => r.type === 1);
            if (
              !records.length ||
              records.some(
                (r: any) => typeof r.data !== "string" || isIP(r.data) !== 4,
              )
            )
              throw Error();
            resolve(records.map((r: any) => ({ address: r.data, family: 4 })));
          } catch {
            reject(Error("没有可核验的公开解析结果"));
          }
        });
      },
    );
    const deadline = setTimeout(() => req.destroy(Error("解析超时")), 8000);
    req.on("close", () => clearTimeout(deadline));
    req.on("timeout", () => req.destroy(Error("解析超时")));
    req.on("error", () => reject(Error("公开解析服务连接失败")));
  });
}
