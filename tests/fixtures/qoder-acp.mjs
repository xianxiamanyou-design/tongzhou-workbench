// Synthetic ACP service. Never invokes a model or a real Agent CLI.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const mode = process.env.FIXTURE_MODE;
let promptId, mcp;
const send = v => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
const result = (id, value) => send({ id, result: value });
async function callMcp(descriptor) {
  // Only the synthetic fixture can add this read-only fs observer. Production
  // descriptors and Agent processes never accept such a preload option.
  const observer = process.env.FIXTURE_MCP_OBSERVER;
  const child = spawn(descriptor.command, [...(observer ? ['--require', observer] : []), ...descriptor.args], {
    env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } : {}),
      ...Object.fromEntries(descriptor.env.map(e => [e.name, e.value])) }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let seq = 0;
  const pending = new Map();
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => { const msg = JSON.parse(line); pending.get(msg.id)?.(msg); });
  const ask = (method, params) => new Promise(resolve => {
    const id = ++seq; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const written = await ask('tools/call', { name: 'workbench_tool', arguments: { action: 'write', path: 'document.md', content: '# Fixture\n' } });
    return written.result.isError ? 'tool denied' : 'tool saved';
  } finally { child.stdin.end(); child.kill(); }
}
createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ method: msg.method, params: msg.method === 'session/new' ? { tools: msg.params.mcpServers.length,
    bridgeTsconfig: msg.params.mcpServers[0]?.env.find(e => e.name === 'TSX_TSCONFIG_PATH')?.value,
    bridgeEnvNames: msg.params.mcpServers[0]?.env.map(e => e.name) } : undefined }) + '\n');
  if (msg.method === 'initialize') return result(msg.id, { protocolVersion: 1, agentInfo: { name: 'qoder-cli-cn', version: '1.1.63' } });
  if (msg.method === 'session/new') {
    mcp = msg.params.mcpServers[0];
    return result(msg.id, { sessionId: 'fixture-session', modes: { currentModeId: 'default' },
      models: { currentModelId: mode === 'mismatch' ? 'auto' : 'qfmodel', availableModels: [{ modelId: 'qfmodel', name: 'Qwen3.8-Flash' }, { modelId: 'auto', name: 'Auto' }] },
      configOptions: [{ id: 'reasoning_effort', type: 'select', currentValue: 'low', options: [{ value: 'low' }] }] });
  }
  if (msg.method === 'session/set_config_option') return result(msg.id, { configOptions: [{ id: 'reasoning_effort', currentValue: mode === 'effort-mismatch' ? 'high' : msg.params.value }] });
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    if (mode === 'disconnect') return process.exit(0);
    if (mode?.startsWith('cancel')) return;
    const text = mode === 'tool' ? await callMcp(mcp) : 'Qoder 问答验收完成';
    send({ method: 'session/update', params: { sessionId: 'other-run', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'must not leak' } } } });
    send({ method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return result(msg.id, { stopReason: 'end_turn' });
  }
  if (msg.method === 'session/cancel') {
    if (mode === 'cancel-ack') return result(promptId, { stopReason: 'cancelled' });
    return process.exit(0);
  }
});
