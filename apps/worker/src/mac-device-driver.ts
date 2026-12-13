import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AgentConnection } from '../../../packages/contracts/src/index.js';
import { runtimeIdentitySchema, type RuntimeIdentity } from '../../../packages/contracts/src/plugins.js';
import type { AgentDriver } from './drivers.js';
import { agentPolicyDependencies } from './agent-policy-dependencies.js';
import { inspectInstalledRuntime, type InstalledRuntime } from './runtime-identity.js';
import { snapshotInstructionSources, verifyInstructionSources } from './connectors.js';

const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const macDevicePolicyVersion = 'mac-native-device-document-v1';
// The host runtime identity covers its execution rules. Device-side authority
// additionally includes the local approval, journal, workspace and dispatcher.
export const macDevicePolicySources = [
  'scripts/device.ts', 'scripts/local-workspace.ts', 'scripts/local-workspace-dialog.ts',
  'apps/worker/src/mac-device-driver.ts', 'apps/worker/src/device-inspection.ts',
  'apps/worker/src/device-binding.ts', 'apps/worker/src/device-document-runner.ts',
  'apps/worker/src/device-approval-store.ts', 'apps/worker/src/device-journal-file.ts',
  'apps/worker/src/device-run-journal.ts', 'apps/worker/src/device-private-storage.ts',
  'apps/worker/src/device-client.ts', 'apps/worker/src/local-workspace.ts',
  'apps/worker/src/local-workspace-paths.ts', 'packages/contracts/src/device-task.ts',
  'packages/contracts/src/device-connection.ts',
] as const;
export async function macDevicePolicyFingerprint(agent: 'codex' | 'hermes', root = sourceRoot) {
  const policy = await agentPolicyDependencies(root, agent, macDevicePolicySources);
  return fingerprint({ version: macDevicePolicyVersion, policyHash: policy.policyHash });
}
type InstructionSnapshots=Awaited<ReturnType<typeof snapshotInstructionSources>>;
export function macDeviceRuntimeFingerprint(identity: RuntimeIdentity, policyHash: string, instructions:InstructionSnapshots=[]) {
  return fingerprint({ version: macDevicePolicyVersion, identity: runtimeIdentitySchema.parse(identity), policyHash,
    ...(instructions.length?{instructionFingerprint:fingerprint(instructions)}:{}) });
}
interface IdentityDependencies {
  /** Trusted in-process test seam; never supplied by a task, website or environment. */
  identityReader?: typeof inspectInstalledRuntime;
  policyReader?: typeof macDevicePolicyFingerprint;
  hostPlatform?: NodeJS.Platform;
}

/** Mac Codex/Hermes device admission uses exact program + policy identities.
 * Existing credentials remain in their official clients. This wrapper reads no
 * credential file itself, grants nothing, and never upgrades historical proofs.
 */
export function macDeviceDriver(driver: AgentDriver, dataRoot: string, deviceId: string,
  connectionId: string, dependencies: IdentityDependencies = {}): AgentDriver {
  if (driver.id !== 'codex' && driver.id !== 'hermes') return driver;
  if ((dependencies.hostPlatform ?? process.platform) !== 'darwin') throw Error('Mac 原生设备检查只能在 Mac 完成，不能替代 Windows 验收');
  const agent = driver.id, identityReader = dependencies.identityReader ?? inspectInstalledRuntime;
  const policyReader = dependencies.policyReader ?? macDevicePolicyFingerprint;
  const connection: AgentConnection = { id: connectionId, agent, ownerId: 'local-device-owner',
    deviceId, createdAt: new Date().toISOString(), quotaGroup: driver.quotaGroup, state: 'disabled', projectIds: [] };
  type Checked = { identity: RuntimeIdentity; policyHash:string; fingerprint: string };
  let prepared: (Checked&{instructions:InstructionSnapshots}) | undefined;
  const checked = async (expected?: RuntimeIdentity): Promise<Checked> => {
    let installed: InstalledRuntime;
    try { installed = await identityReader(connection, dataRoot, { expected, verifyPublisher: false }); }
    catch { throw Error('Mac Agent 程序或执行策略身份无法核实，请重新检查；未继续发送正文或操作文件'); }
    const identity = runtimeIdentitySchema.parse(installed.identity);
    if (identity.platform !== 'darwin' || identity.arch !== process.arch || identity.deviceId !== deviceId)
      throw Error('Mac Agent 的设备、系统或架构与当前本机不一致，请重新检查');
    const policy = await policyReader(agent);
    if (!/^[a-f0-9]{64}$/.test(policy)) throw Error('Mac 设备执行策略摘要无效，请重新检查');
    return { identity, policyHash:policy, fingerprint: macDeviceRuntimeFingerprint(identity, policy) };
  };
  const unchanged = (before: Checked, after: Checked) => {
    if (before.fingerprint !== after.fingerprint)
      throw Error('Mac Agent 程序或执行策略已变化，请重新检查和授权；未沿用旧许可');
  };
  return { ...driver,
    inspect: async cwd => {
      const before = await checked(), info = await driver.inspect(cwd);
      unchanged(before, await checked(before.identity));
      return info;
    },
    models: async cwd => {
      const before = await checked(), catalog = await driver.models(cwd);
      unchanged(before, await checked(before.identity));
      return catalog;
    },
    prepare: async (cwd, model, effort) => {
      prepared=undefined;
      const before = await checked(), result = await driver.prepare(cwd, model, effort);
      const instructions=await snapshotInstructionSources(result.loadedInstructions??[]);
      unchanged(before, await checked(before.identity));
      prepared = {...before,instructions,fingerprint:macDeviceRuntimeFingerprint(before.identity,before.policyHash,instructions)};
      return { ...result, verificationFingerprint: prepared.fingerprint };
    },
    runtime: (root, verificationFingerprint) => {
      if (!verificationFingerprint || !/^[a-f0-9]{64}$/.test(verificationFingerprint))
        throw Error('Mac 设备许可缺少准确程序和执行策略身份，请重新检查和授权；不继承旧许可');
      if(!prepared||prepared.fingerprint!==verificationFingerprint)
        throw Error('Mac 设备尚未完成当前无正文准备，请重新检查和授权；不继承旧许可');
      // Local-only evidence from this exact preparation, never from the packet
      // or caller. A later preparation cannot replace an existing run's base.
      const executionPrepared=structuredClone(prepared);
      const runtime = driver.runtime(root, verificationFingerprint);
      const current = async () => {
        const actual = await checked(executionPrepared.identity);
        const instructions=await verifyInstructionSources(executionPrepared.instructions.map(row=>row.path),executionPrepared.instructions);
        if (macDeviceRuntimeFingerprint(actual.identity,actual.policyHash,instructions) !== verificationFingerprint)
          throw Error('Mac Agent 程序或执行策略已变化，请重新检查和授权；未沿用旧许可');
      };
      return { ...runtime,
        start: async ctx => {
          if (ctx.verificationFingerprint !== verificationFingerprint || ctx.taskKind !== 'document' ||
            !['develop', 'revise', 'review'].includes(ctx.role) || ctx.resume || ctx.browserTool)
            throw Error('Mac 设备文稿上下文与准确许可不一致，未发送正文');
          await current();
          const result = await runtime.start({ ...ctx,inheritedInstructionSnapshots:structuredClone(executionPrepared.instructions),tool: async args => {
            await current();
            const value = await ctx.tool(args);
            await current();
            return value;
          } });
          await current();
          return result;
        },
        cancel: () => runtime.cancel(), close: () => runtime.close(),
      };
    },
  };
}
