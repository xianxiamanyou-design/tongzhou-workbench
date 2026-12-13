import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
if (!process.argv[2]) throw Error('Pass the patched Host source directory');
const { zcodeToolUpdatedEventPayloadSchema: schema } = await import(pathToFileURL(resolve(process.argv[2], 'packages/shared/src/zcode-protocol/index.ts')).href);
const display = { kind: 'mcp_tool', serverName: 'relay', toolName: 'workbench_tool', description: 'Controlled files' };
const scheduled = { kind: 'scheduled', toolCallId: 't1', toolName: 'mcp__relay__workbench_tool', input: { action: 'list' }, display };
const started = { kind: 'started', toolCallId: 't1', startedAt: 1790650000000, display, readOnly: true, sideEffectScope: 'none' };
for (const payload of [scheduled, started, { ...started, readOnly: false, sideEffectScope: 'workspace' },
  { kind: 'progress', toolCallId: 't1', elapsedMs: 1 },
  { kind: 'result', toolCallId: 't1', result: { content: [], display }, duration: 1 },
  { kind: 'batch', toolCallIds: ['t1'], successCount: 1, errorCount: 0 }]) {
  assert.equal(schema.safeParse(payload).success, true, JSON.stringify(payload));
}
for (const payload of [{ ...started, readOnly: 'true' }, { ...started, sideEffectScope: 'arbitrary' },
  { ...scheduled, display: 'text' }, { ...scheduled, display: { ...display, toolName: '' } },
  { ...scheduled, display: { ...display, description: 'x'.repeat(4097) } },
  { ...scheduled, display: { ...display, grantShell: true } }, { ...started, grantShell: true }]) {
  assert.equal(schema.safeParse(payload).success, false, 'invalid tool event accepted');
}
console.log('6 lifecycle fixtures accepted; 7 malformed/unknown-field fixtures rejected');

