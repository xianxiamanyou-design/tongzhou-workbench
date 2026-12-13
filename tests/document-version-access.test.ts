import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../apps/server/src/engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { Social } from '../apps/server/src/social.js';
import { SocialWork } from '../apps/server/src/social-work.js';
import { SocialAttachments } from '../apps/server/src/social-attachments.js';
import { canSaveDocumentVersion } from '../apps/server/src/work-access.js';
import { id, now } from '../apps/server/src/store.js';

const materialized = vi.hoisted(() => ({ wait: undefined as undefined | (() => Promise<void>) }));
vi.mock('../apps/server/src/files.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../apps/server/src/files.js')>();
  return { ...actual, saveSnapshot: async (...args: Parameters<typeof actual.saveSnapshot>) => {
    await actual.saveSnapshot(...args);
    // Actual files have been saved. Only the timing of the publication boundary
    // is controlled; this is a deterministic revocation test, not a model run.
    await materialized.wait?.();
  } };
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { materialized.wait = undefined; for (const close of cleanup.splice(0)) await close(); });
async function fixture(socialMember = true, workConversation = false) {
  const root = await mkdtemp(join(tmpdir(), 'tongzhou-document-access-'));
  const engine = new Engine(root, () => { throw Error('人工权限检查不得调用模型'); }, true);
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, '文稿负责人', 'isolated-document-password').user.id;
  const member = auth.registerInvited('文稿协作者', 'isolated-document-password').id;
  const outsider = auth.registerInvited('文稿外部用户', 'isolated-document-password').id;
  const collab = new Collab(engine, auth), project = collab.createProject(owner, { name: '独立文稿授权' });
  if (socialMember) {
    const social = new Social(engine.store, auth, engine.bus), attachments = new SocialAttachments(engine.store, social);
    const work = new SocialWork(collab, social, attachments);
    const request = social.createFriendRequest(owner, { targetUserId: member, clientId: id() });
    social.decideFriendRequest(request.id, member, 'accept');
    work.decide(work.invite(project.id, owner, { targetUserId: member, clientId: id() }).id, member, 'accept');
  } else collab.acceptInvite(collab.createInvite(project.id, owner).token, member);
  let task = engine.createTask({ title: '固定文稿权限', goal: '写非敏感样本', criteria: '准确父版', kind: 'document', developer: 'codex', reviewer: 'hermes' }, project.id, owner);
  if (workConversation) task = engine.store.put('task', { ...task, workConversationId: id() });
  const membership = () => engine.store.all<any>('membership').find(m => m.projectId === project.id && m.userId === member)!;
  let revision = 0;
  const grant = (allow: boolean) => engine.store.put('work_access', { id: `work-access:${project.id}`, projectId: project.id, revision: ++revision, writers: allow ? [{ userId: member, membershipId: membership().id }] : [], updatedAt: now() });
  const base = await engine.manualVersion(task.id, '# 已有固定成果', owner);
  cleanup.push(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true }); });
  const pause = () => {
    let reached!: () => void, release!: () => void;
    const saved = new Promise<void>(resolve => { reached = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    materialized.wait = async () => { reached(); await barrier; };
    return { saved, release };
  };
  return { root, engine, auth, collab, project, task, owner, member, outsider, base, grant, pause };
}
// Windows fixtures use real NTFS privacy checks and, in one case, two separate
// installations. This budget does not change any product execution deadline.
describe('人工文稿版本的现有写许可与异步撤权边界，零模型调用', { timeout: process.platform === 'win32' ? 120000 : 20000 }, () => {
  it('社交邀请只授予查看和聊天，有效父版本仍不能绕过写许可', async () => {
    const f = await fixture();
    expect(canSaveDocumentVersion(f.engine.store, f.task, f.member)).toBe(false);
    await expect(f.engine.manualVersion(f.task.id, '# 未获授权', f.member, f.base.id)).rejects.toMatchObject({ statusCode: 403 });
    expect(f.engine.detail(f.task.id).versions.map(v => v.hash)).toEqual([f.base.hash]);
    expect(f.engine.store.all('run')).toHaveLength(0);
  });
  it('明确授权后保存准确父版和作者；撤回许可后旧页面不能保存', async () => {
    const f = await fixture(); f.grant(true);
    expect(canSaveDocumentVersion(f.engine.store, f.task, f.member)).toBe(true);
    const saved = await f.engine.manualVersion(f.task.id, '# 授权后的人工修订', f.member, f.base.id);
    expect(saved).toMatchObject({ parentId: f.base.id, authorId: f.member, test: { status: 'not_run', exitCode: null } });
    expect(await readFile(join(f.root, 'artifacts', saved.id, 'document.md'), 'utf8')).toBe('# 授权后的人工修订');
    f.grant(false);
    await expect(f.engine.manualVersion(f.task.id, '# 撤权旧页面', f.member, saved.id)).rejects.toMatchObject({ statusCode: 403 });
    expect(f.engine.detail(f.task.id).versions).toHaveLength(2);
  });
  it('传统邀请码成员保留原有人工协作行为，工作对话仍需要明确写许可', async () => {
    const legacy = await fixture(false);
    expect(canSaveDocumentVersion(legacy.engine.store, legacy.task, legacy.member)).toBe(true);
    await expect(legacy.engine.manualVersion(legacy.task.id, '# 历史人工协作', legacy.member, legacy.base.id)).resolves.toMatchObject({ authorId: legacy.member });
    const work = await fixture(false, true);
    await expect(work.engine.manualVersion(work.task.id, '# 工作对话', work.member, work.base.id)).rejects.toMatchObject({ statusCode: 403 });
    work.grant(true);
    await expect(work.engine.manualVersion(work.task.id, '# 获准工作对话', work.member, work.base.id)).resolves.toMatchObject({ authorId: work.member });
  });
  it('真实文件保存等待期间撤回写许可，晚到结果不得发布为版本', async () => {
    const f = await fixture(); f.grant(true); const barrier = f.pause();
    const saving = f.engine.manualVersion(f.task.id, '# 撤权期间的稿件', f.member, f.base.id);
    const rejected = expect(saving).rejects.toMatchObject({ statusCode: 403 });
    await barrier.saved; f.grant(false); barrier.release(); await rejected;
    expect(f.engine.detail(f.task.id).versions).toHaveLength(1);
    expect(f.engine.detail(f.task.id).versions[0].hash).toBe(f.base.hash);
    expect(await readdir(join(f.root, 'artifacts'))).toEqual([f.base.id]);
  });
  it('传统成员在文件保存等待期间被移除，晚到结果不能绕过当前成员核对', async () => {
    const f = await fixture(false); const barrier = f.pause();
    const saving = f.engine.manualVersion(f.task.id, '# 已退项目的稿件', f.member, f.base.id);
    const rejected = expect(saving).rejects.toMatchObject({ statusCode: 404 });
    await barrier.saved; await f.collab.removeMember(f.project.id, f.member, f.owner); barrier.release(); await rejected;
    expect(f.engine.detail(f.task.id).versions).toHaveLength(1);
    expect(await readdir(join(f.root, 'artifacts'))).toEqual([f.base.id]);
  });
  it.each(['archived', 'deleted-task', 'disabled-user'] as const)('文件保存等待期间%s，准确旧输入不能继续发布', async change => {
    const f = await fixture(); const barrier = f.pause();
    const saving = f.engine.manualVersion(f.task.id, '# 状态改变期间的稿件', f.owner, f.base.id);
    const rejected = expect(saving).rejects.toMatchObject({ statusCode: change === 'disabled-user' ? 404 : 409 });
    await barrier.saved;
    if (change === 'archived') f.engine.store.put('project_management', { id: `project-management:${f.project.id}`, projectId: f.project.id, revision: 1, archived: true, deleted: false });
    else if (change === 'deleted-task') f.engine.store.put('task_management', { id: `task-management:${f.task.id}`, taskId: f.task.id, deleted: true });
    else f.engine.store.put('user', { ...f.engine.store.get<any>('user', f.owner), disabledAt: now() });
    barrier.release(); await rejected;
    expect(f.engine.detail(f.task.id).versions).toHaveLength(1);
    expect(canSaveDocumentVersion(f.engine.store, f.task, f.owner)).toBe(false);
    expect(await readdir(join(f.root, 'artifacts'))).toEqual([f.base.id]);
  });
  it('第三人和已禁用成员不能人工保存，好友关系不授予项目写入', async () => {
    const f = await fixture(); f.grant(true);
    await expect(f.engine.manualVersion(f.task.id, '# 外部请求', f.outsider, f.base.id)).rejects.toMatchObject({ statusCode: 404 });
    f.engine.store.put('user', { ...f.engine.store.get<any>('user', f.member), disabledAt: now() });
    await expect(f.engine.manualVersion(f.task.id, '# 禁用旧页面', f.member, f.base.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(f.engine.store.all('run')).toHaveLength(0);
  });
});
