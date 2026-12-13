import {it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../apps/server/src/store.js';

it('v15 to v16 preserves Agent checks, pending requests and historical content byte-for-byte',()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-device-migration-'));let store=new Store(root);
 try{
  for(const agent of ['codex','hermes','qoder-cn','zcode'])store.put('agent_connection',{id:agent,agent,health:'ready',releaseState:'ready',configVersion:7,checkedAt:'2026-09-29T00:00:00Z'});
  store.put('execution_request',{id:'pending',connectionId:'qoder-cn',state:'pending',input:'原始输入'});
  store.put('version',{id:'history',hash:'original',content:'原始成果'});
  const before=store.db.prepare('SELECT * FROM objects ORDER BY id').all();
  store.db.exec('DROP INDEX devices_by_owner; PRAGMA user_version=15');store.close();store=new Store(root);
  expect(store.db.prepare('PRAGMA user_version').get()).toEqual({user_version:23});
  expect(store.db.prepare('SELECT * FROM objects ORDER BY id').all()).toEqual(before);
  expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name='devices_by_owner'").get()).toBeTruthy();
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
