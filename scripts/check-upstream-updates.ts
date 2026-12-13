import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { discoverUpstreamUpdates, featuresFor } from "../apps/worker/src/upstream-updates.js";

/** Release-side report only: no credentials, signing-key generation, installation or auto commit. */
export async function checkUpstreamUpdates(output?: string) {
  const now = Date.now(), observations = await discoverUpstreamUpdates({ now });
  const report = { format: 1, checkedAt: new Date(now).toISOString(), observations,
    features: observations.flatMap(item => featuresFor(item, now)),
    catalog: { status: "unknown", metadataVerified: false, runtimeValidated: false,
      reason: "本报告读取官方发行元信息，没有发行者签名，不提供自动安装或执行许可" },
    policy: { modelCalls: false, automaticInstallation: false, externalContentIsInstructions: false } };
  if (output) await writeFile(resolve(output), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length > 1) throw Error("用法：tsx scripts/check-upstream-updates.ts [报告路径]");
  const report = await checkUpstreamUpdates(args[0]);
  console.log(JSON.stringify({ checkedAt: report.checkedAt,
    sources: report.observations.map(item => ({ id: item.id, status: item.status, version: item.release?.version ?? null, reason: item.reason })),
    featureCount: report.features.length, metadataSigned: false, installed: false, modelCalls: 0 }, null, 2));
}
