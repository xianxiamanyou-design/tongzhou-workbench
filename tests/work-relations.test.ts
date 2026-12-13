import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockHostEngine } from "./mock-host-engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { ProjectWork } from "../apps/server/src/project-work.js";
import { createApp } from "../apps/server/src/app.js";
import { Store, id } from "../apps/server/src/store.js";
import { validateWorkRelations } from "../apps/server/src/work-relations.js";
import { backup, restore } from "../scripts/backup.js";
import type { WorkItem } from "../packages/contracts/src/project-work.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tongzhou-work-relations-"));
  const engine = createMockHostEngine(root), auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "负责人", "test-only-password");
  const collab = new Collab(engine, auth), project = collab.createProject(owner.user.id, {name:"接力关系"});
  const member = collab.acceptInvite(collab.createInvite(project.id,owner.user.id).token,undefined,"同伴","test-only-password");
  const work = new ProjectWork(collab);
  let closed = false;
  const closeEngine = async () => { if (!closed) { closed = true; await engine.shutdown(); } };
  cleanups.push(async () => {await closeEngine(); await rm(root,{recursive:true,force:true});});
  const create = (title:string, extra:object={}) => work.create(project.id,owner.user.id,{clientId:id(),title,...extra});
  return {root,engine,auth,collab,project,owner,member,work,create,closeEngine};
}

it('keeps a blocker, a prerequisite and a related quality task distinct without starting a model', async () => {
  const f = await fixture(), first=f.create('核对事实',{category:'blocker'}), related=f.create('改善排版',{category:'quality'});
  const main=f.create('发布文稿',{prerequisiteIds:[first.id],relatedIds:[related.id]});
  expect(main.category).toBe('main');
  expect(f.work.overview(f.project.id,f.owner.user.id).blocked).toEqual([expect.objectContaining({id:main.id,blocker:'等待前置：核对事实'})]);
  f.work.update(first.id,f.owner.user.id,{revision:first.revision,state:'done'});
  expect(f.work.overview(f.project.id,f.owner.user.id).blocked).toHaveLength(0);
  expect(f.engine.store.get<WorkItem>('work_item',related.id).state).toBe('todo');
  expect(f.engine.store.all('run')).toHaveLength(0);
});

it('rejects self references, duplicates, missing or foreign work, and cycles while retaining the old revision', async () => {
  const f=await fixture(), a=f.create('甲'), b=f.create('乙',{prerequisiteIds:[a.id]});
  const foreign=f.collab.createProject(f.member.user.id,{name:'另一个项目',visibility:'private'});
  const foreignItem=f.work.create(foreign.id,f.member.user.id,{clientId:id(),title:'不能泄露的事项'});
  for (const patch of [{prerequisiteIds:[a.id]},{prerequisiteIds:[b.id]},{prerequisiteIds:[b.id,b.id]},
    {relatedIds:[a.id]},{relatedIds:[foreignItem.id]},{prerequisiteIds:[id()]}])
    expect(()=>f.work.update(a.id,f.owner.user.id,{revision:a.revision,...patch})).toThrow();
  expect(f.engine.store.get('work_item',a.id)).toEqual(a);
  // Related links are not an execution dependency and can point both ways.
  const updated=f.work.update(a.id,f.owner.user.id,{revision:a.revision,relatedIds:[b.id]});
  expect(()=>f.work.update(b.id,f.owner.user.id,{revision:b.revision,relatedIds:[updated.id]})).not.toThrow();
});

it('uses existing member and revision checks for relationship changes; stale pages cannot replace them', async () => {
  const f=await fixture(), a=f.create('主线'), b=f.create('前置');
  expect(()=>f.work.update(a.id,f.member.user.id,{revision:a.revision,prerequisiteIds:[b.id]})).toThrow();
  const saved=f.work.update(a.id,f.owner.user.id,{revision:a.revision,prerequisiteIds:[b.id],category:'efficiency'});
  expect(()=>f.work.update(a.id,f.owner.user.id,{revision:a.revision,prerequisiteIds:[]})).toThrow();
  expect(f.engine.store.get('work_item',a.id)).toEqual(saved);
  expect(()=>f.work.list(f.project.id,'not-a-member')).toThrow();
});

it('accepts the same fields through authenticated HTTP and rejects a competing cycle', async () => {
  const f=await fixture(), app=await createApp(f.engine);
  cleanups.push(()=>app.close());
  const headers={host:'127.0.0.1:4317',cookie:`relay_session=${f.owner.token}`,'x-relay-csrf':f.owner.csrf};
  const created=await app.inject({method:'POST',url:`/api/projects/${f.project.id}/work-items`,headers,payload:{clientId:id(),title:'网页主线',category:'main'}});
  expect(created.statusCode,created.body).toBe(200);
  const a=created.json() as WorkItem,b=f.create('网页前置');
  const responses=await Promise.all([
    app.inject({method:'POST',url:`/api/work-items/${a.id}`,headers,payload:{revision:a.revision,prerequisiteIds:[b.id]}}),
    app.inject({method:'POST',url:`/api/work-items/${b.id}`,headers,payload:{revision:b.revision,prerequisiteIds:[a.id]}}),
  ]);
  expect(responses.map(r=>r.statusCode).sort()).toEqual([200,409]);
  validateWorkRelations(f.work.list(f.project.id,f.owner.user.id));
  expect(f.engine.store.all('run')).toHaveLength(0);
});

it('preserves relationships through an offline backup and restored copy', async () => {
  const f=await fixture(), a=f.create('准确来源'), b=f.create('接续',{category:'later',prerequisiteIds:[a.id],relatedIds:[a.id]});
  await f.closeEngine();
  const archive=join(f.root,'archive'),target=join(f.root,'restored');
  await backup(f.root,archive); await restore(archive,target);
  const recovered=new Store(join(target,'data'));
  try {expect(recovered.get('work_item',b.id)).toEqual(b);} finally {recovered.close();}
});

it('validates long chains without recursion and rejects corrupted archive relationships', () => {
  const items=Array.from({length:2000},(_,n)=>({id:`item-${n}`,projectId:'p',prerequisiteIds:n?[`item-${n-1}`]:[]}) as WorkItem);
  expect(()=>validateWorkRelations(items)).not.toThrow();
  expect(()=>validateWorkRelations([{...items[0],relatedIds:['missing']}])).toThrow();
  expect(()=>validateWorkRelations([{...items[0],prerequisiteIds:[items.at(-1)!.id]},...items.slice(1)])).toThrow('循环');
});
