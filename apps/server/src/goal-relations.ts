import type { Store } from './store.js';
import type { Task } from '../../../packages/contracts/src/index.js';
import type { WorkItem } from '../../../packages/contracts/src/project-work.js';
import { hash } from './files.js';
import { validateWorkRelations } from './work-relations.js';

/** All work items linked to this task apply. A caller cannot select away a blocker.
 * Related/quality/efficiency items do not silently become new execution steps. */
export function goalRelations(store:Store,task:Task) {
  const items=store.all<WorkItem>('work_item').filter(item=>item.projectId===task.projectId);
  validateWorkRelations(items);
  const byId=new Map(items.map(item=>[item.id,item]));
  const linked=items.filter(item=>item.taskIds.includes(task.id)).sort((a,b)=>a.id.localeCompare(b.id));
  const blockers:string[]=[];
  const scope=linked.map(item=>{
    if(item.blocker.trim())blockers.push(`${item.title}：${item.blocker}`);
    const pending=[...(item.prerequisiteIds??[])],seen=new Set<string>();
    while(pending.length){const key=pending.pop()!;if(seen.has(key))continue;seen.add(key);pending.push(...(byId.get(key)!.prerequisiteIds??[]));}
    const prerequisites=[...seen].sort().map(key=>{
      const before=byId.get(key)!;
      if(before.state!=='done')blockers.push(`前置事项尚未完成：${before.title}`);
      if(before.blocker.trim())blockers.push(`前置事项仍有阻碍：${before.title}：${before.blocker}`);
      return {id:before.id,title:before.title,description:before.description,criteria:before.criteria,prerequisiteIds:[...(before.prerequisiteIds??[])].sort()};
    });
    return {id:item.id,title:item.title,description:item.description,criteria:item.criteria,blocker:item.blocker,prerequisites};
  });
  return {hash:hash(JSON.stringify(scope)),blockers,items:scope};
}
