import { isAbsolute, normalize, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOOL_SCHEMA } from '../../../packages/contracts/src/index.js';

/** Trusted launcher inputs, never browser-supplied paths. Generates a private
 * plugin for the exact reviewed DSH build. No launch, install or credentials I/O.
 * Uses the public MCP SDK lifecycle instead of DSH's cached MCP tool catalog.
 */
export function deepSeekControlledTransportPluginSource(sdkRoot: string, definitionModule: string): string {
  for (const p of [sdkRoot, definitionModule]) {
    if (!isAbsolute(p) || normalize(p) !== p || /[\u0000-\u001f\u007f]/.test(p) || p.length > 4096)
      throw Error('DSH工具适配需要固定绝对模块路径');
  }
  const url = (p: string) => JSON.stringify(pathToFileURL(p).href);
  return `import {Client} from ${url(join(sdkRoot, 'client/index.js'))};\n` +
    `import {StdioClientTransport} from ${url(join(sdkRoot, 'client/stdio.js'))};\n` +
    `import {ToolListChangedNotificationSchema} from ${url(join(sdkRoot, 'types.js'))};\n` +
    `import {createMcpToolDefinition} from ${url(definitionModule)};\n` +
    `const EXPECTED_SCHEMA=${JSON.stringify(TOOL_SCHEMA)};\n` + String.raw`
export const name = 'tongzhou-controlled-mcp-transport';
export const inject = ['tools'];
const stable = v => JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
const DENIED = '同舟受控工具连接已关闭或请求失败；核对原任务后再继续，不自动重试。';
export async function apply(ctx, config) {
  if (!config || Object.keys(config).sort().join() !== 'args,command,cwd,env' ||
      typeof config.command !== 'string' || !Array.isArray(config.args) || typeof config.cwd !== 'string' ||
      !config.env || Object.keys(config.env).sort().join() !== 'RELAY_BRIDGE_SOCKET,RELAY_BRIDGE_TOKEN,TSX_TSCONFIG_PATH')
    throw Error('受控MCP启动配置不完整');
  const client = new Client({name:'tongzhou-dsh-controlled',version:'1.0.0'}, {capabilities:{}});
  const transport = new StdioClientTransport({...config, stderr:'pipe', maxBufferSize:1024*1024});
  // Drain only this owned subprocess; never forward vendor diagnostics/secrets.
  transport.stderr?.on('data', () => {});
  let connected = false, revoked = false, disposeTool, closing;
  const listeners = new Set();
  const revoke = () => {
    connected = false; revoked = true;
    for (const listener of [...listeners]) { try { listener(); } catch {} }
  };
  const close = () => {
    revoke();
    if (!closing) closing = Promise.resolve().then(async () => {
      disposeTool?.(); disposeTool = undefined;
      await client.close();
    });
    return closing;
  };
  client.onclose = revoke;
  client.onerror = () => { revoke(); void close().catch(() => {}); };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    revoke(); void close().catch(() => {});
  });
  ctx.effect(() => () => close(), 'tongzhou.controlled-mcp.transport');
  try {
    await client.connect(transport, {timeout:5000});
    if (revoked) throw Error(DENIED);
    const info = client.getServerVersion(), capabilities = client.getServerCapabilities();
    if (info?.name !== 'relay-controlled' || info?.version !== '1.0.0' || stable(capabilities) !== stable({tools:{}}))
      throw Error('不是本次固定同舟工具服务');
    const catalog = await client.listTools({}, {timeout:5000});
    if (catalog.nextCursor !== undefined || catalog.tools.length !== 1 || catalog.tools[0]?.name !== 'workbench_tool' ||
        stable(catalog.tools[0].inputSchema) !== stable(EXPECTED_SCHEMA) || catalog.tools[0].outputSchema !== undefined || revoked)
      throw Error('同舟工具目录不匹配');
    const definition = createMcpToolDefinition(ctx, {
      name:'mcp__tongzhou__workbench_tool', rawName:'workbench_tool',
      description:'Only explicitly authorized project files and restricted tests. No shell.', inputSchema:EXPECTED_SCHEMA,
      call: async (args, exec) => {
        if (!connected || revoked || exec.signal?.aborted) { revoke(); throw Error(DENIED); }
        try {
          const result = await client.callTool({name:'workbench_tool',arguments:args}, undefined,
            {signal:exec.signal,timeout:60000,resetTimeoutOnProgress:false});
          if (result.isError === true || !connected || revoked || exec.signal?.aborted) { revoke(); throw Error(DENIED); }
          return result;
        } catch { revoke(); throw Error(DENIED); }
      },
    });
    disposeTool = ctx.tools.register(definition);
    connected = true;
    ctx.provide('tongzhouControlledTransport', Object.freeze({
      isConnected: () => connected && !revoked,
      onDisconnect: listener => {
        if (typeof listener !== 'function') throw Error('断开观察回调无效');
        listeners.add(listener); if (revoked) listener(); return () => listeners.delete(listener);
      },
      close,
      snapshot: () => ({connected:connected&&!revoked,revoked,pid:transport.pid,reconnect:false}),
    }));
  } catch {
    await close().catch(() => {});
    throw Error('受控MCP检查失败；未自动重试，未开始模型任务');
  }
}
`;
}
