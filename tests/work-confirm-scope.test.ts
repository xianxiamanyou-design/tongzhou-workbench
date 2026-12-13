import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const text = readFileSync(resolve('apps/web/src/collab.tsx'), 'utf8');
const tree = ts.createSourceFile('collab.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function source(predicate: (node: ts.Node) => boolean) {
  let found: ts.Node | undefined;
  function visit(node: ts.Node) {
    if (!found && predicate(node)) found = node;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(tree);
  if (!found) throw Error('Missing actual confirmation declaration');
  return found.getText(tree);
}
function javascript(code: string) {
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}
const handler = source(node => ts.isFunctionDeclaration(node) && node.name?.text === 'confirmWorkRequest');
const scopeChange = source(node => ts.isIfStatement(node) && node.expression.getText(tree).includes('workConfirmationScope.current.projectId !== projectId'));
function fixture() {
  let release!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((done, failed) => { release = done; reject = failed; });
  const workConfirmationScope = { current: { projectId: 'project-A', conversationId: 'work-A' as string | undefined } };
  const context = {
    projectId: 'project-A', taskId: 'task-A', workConversationId: 'work-A', workConfirmationScope,
    activeProjectId: { current: 'project-A' }, chatMounted: { current: true },
    refresh: vi.fn(() => promise), setConfirmRequestId: vi.fn(), setError: vi.fn(),
  };
  const confirm = new Function(...Object.keys(context), `${javascript(handler)}; return confirmWorkRequest;`)(...Object.values(context)) as (id: string) => Promise<void>;
  const transition = new Function('workConfirmationScope', 'projectId', 'workConversationId', javascript(scopeChange));
  const switchTo = (projectId: string, conversationId: string | undefined) => {
    context.activeProjectId.current = projectId;
    transition(workConfirmationScope, projectId, conversationId);
  };
  return { context, confirm, switchTo, release, reject };
}

describe('actual parent work confirmation handler after refresh', () => {
  it('opens only the exact returned request while the original project and conversation remain current', async () => {
    const f = fixture(), pending = f.confirm('request-A');
    expect(f.context.refresh).toHaveBeenCalledWith('project-A', 'task-A');
    expect(f.context.setConfirmRequestId).not.toHaveBeenCalled();
    f.release(); await pending;
    expect(f.context.setConfirmRequestId).toHaveBeenCalledExactlyOnceWith('request-A');
  });
  it.each(['project', 'conversation', 'away-and-back', 'logout'] as const)('%s while refresh is pending cannot open the old confirmation', async mode => {
    const f = fixture(), pending = f.confirm('request-A');
    if (mode === 'project') f.switchTo('project-B', 'work-B');
    if (mode === 'conversation') f.switchTo('project-A', 'work-B');
    if (mode === 'away-and-back') { f.switchTo('project-A', 'work-B'); f.switchTo('project-A', 'work-A'); }
    if (mode === 'logout') f.context.chatMounted.current = false;
    f.release(); await pending;
    expect(f.context.setConfirmRequestId).not.toHaveBeenCalled();
    expect(f.context.setError).not.toHaveBeenCalled();
  });
  it('a stale callback invoked after a scope transition does not refresh or open the old request', async () => {
    const f = fixture(); f.switchTo('project-A', 'work-B');
    await f.confirm('request-A');
    expect(f.context.refresh).not.toHaveBeenCalled(); expect(f.context.setConfirmRequestId).not.toHaveBeenCalled();
  });
  it('a failed refresh does not open confirmation and reports the error only within its original scope', async () => {
    const current = fixture(), pending = current.confirm('request-A');
    current.reject(Error('synthetic refresh failure')); await pending;
    expect(current.context.setConfirmRequestId).not.toHaveBeenCalled();
    expect(current.context.setError).toHaveBeenCalledExactlyOnceWith('synthetic refresh failure');
    const moved = fixture(), late = moved.confirm('request-A'); moved.switchTo('project-A', 'work-B');
    moved.reject(Error('stale failure')); await late;
    expect(moved.context.setConfirmRequestId).not.toHaveBeenCalled(); expect(moved.context.setError).not.toHaveBeenCalled();
  });
});
