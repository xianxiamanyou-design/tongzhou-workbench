import {afterEach,describe,expect,it} from 'vitest';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {adoptionPlan,adoptionStatus,activeTuple,status,start,prepare,recoverAdoption} from '../scripts/distribution/control.mjs';
import {beginStableServiceAdoption} from '../scripts/distribution/stable-service-adoption.mjs';
import {createStableService,switchStableService} from '../scripts/resolve-stable-service.mjs';
import {sha256} from '../scripts/distribution/manifest.mjs';

const roots:string[]=[];
afterEach(async()=>{for(const path of roots.splice(0))await rm(path,{recursive:true,force:true});});
async function file(path:string,value:string){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,value,{mode:0o600});}
async function fixture(){
  const parent=resolve('.local/validation-c47-20261015/adoption-control-fixtures');await mkdir(parent,{recursive:true,mode:0o700});
  const area=await mkdtemp(join(await realpath(parent),'中文 空格-'));roots.push(area);
  const project=join(area,'旧工作台'),target=join(area,'目标安装');await mkdir(project,{mode:0o700});
  const sourceRelative='.local/stable-services/synthetic/source',dataRelative='.local/daily-data/synthetic/data';
  for(const [path,body] of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}',
    'apps/server/src/main.ts':'throw Error("SYNTHETIC_OLD_PROGRAM_MUST_NOT_RUN");','apps/web/dist/index.html':'<main>synthetic</main>',
    'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'throw Error("SYNTHETIC_OLD_LOADER_MUST_NOT_RUN");'}))await file(join(project,sourceRelative,path),body);
  await file(join(project,dataRelative,'data/workbench.sqlite'),'SYNTHETIC_METADATA_ONLY_DATABASE');
  await file(join(project,'.local/data/workbench.sqlite'),'SYNTHETIC_ORIGINAL_METADATA_ONLY_DATABASE');
  await createStableService(project,sourceRelative,'a'.repeat(40));
  const selector=join(project,'.local/stable-service.json');
  await switchStableService(project,sourceRelative,'a'.repeat(40),dataRelative,sha256(await readFile(selector)));
  return {area,project,target,selector,source:join(project,sourceRelative),data:join(project,dataRelative)};
}
describe.runIf(process.platform==='darwin')('native metadata-only stable-service handoff control',()=>{
  it('previews the exact selected old root without running its program or creating a missing target',async()=>{
    const f=await fixture(),before=await readFile(f.selector);
    const preview=await adoptionPlan(f.target,process.execPath,f.project);
    expect(preview).toMatchObject({state:'preview',projectRoot:f.project,targetRoot:f.target,sourceDirectory:f.source,dataDirectory:f.data,
      expectedSelectorHash:sha256(before),expectedTargetActivationId:null});
    await expect(readFile(join(f.target,'current.json'))).rejects.toMatchObject({code:'ENOENT'});
    await expect(realpath(f.target)).rejects.toMatchObject({code:'ENOENT'});
    expect(await readFile(f.selector)).toEqual(before);
    expect(await adoptionStatus(f.target,process.execPath)).toEqual({state:'none'});
  });
  it('shows an existing target activation separately and never treats its data as an empty installation',async()=>{
    const f=await fixture(),id=randomUUID();await mkdir(f.target,{mode:0o700});
    const pointer=JSON.stringify({schemaVersion:1,activationId:id,dataId:id,releaseId:'old-managed'});
    await file(join(f.target,'current.json'),pointer);
    await file(join(f.target,'activations',id+'.json'),JSON.stringify({schemaVersion:1,activationId:id,dataId:id,releaseId:'old-managed',version:'C24-synthetic',sourceHash:'b'.repeat(64),target:'darwin-arm64'}));
    await file(join(f.target,'data',id,'KEEP.txt'),'SYNTHETIC_OTHER_INSTALLATION_DATA');
    const preview=await adoptionPlan(f.target,process.execPath,f.project);
    expect(preview).toMatchObject({expectedTargetActivationId:id,targetCurrentVersion:'C24-synthetic'});
    expect(await readFile(join(f.target,'current.json'),'utf8')).toBe(pointer);
    expect(await readFile(join(f.target,'data',id,'KEEP.txt'),'utf8')).toBe('SYNTHETIC_OTHER_INSTALLATION_DATA');
  });
  it('keeps read-only operation inspection available while status, start and ordinary prepare refuse an unfinished handoff',async()=>{
    const f=await fixture();await mkdir(f.target,{mode:0o700});const hash=sha256(await readFile(f.selector));
    const operation=await beginStableServiceAdoption({projectRoot:f.project,targetRoot:f.target,expectedSelectorHash:hash,expectedTargetActivationId:null,
      candidate:{releaseId:'synthetic',sourceHash:'c'.repeat(64)}},async()=> 'd'.repeat(64));
    try {
      const inspected=await adoptionStatus(f.target,process.execPath);
      expect(inspected).toMatchObject({operationId:operation.record.operationId,state:'source-guarded'});
      for(const check of [()=>activeTuple(f.target,process.execPath),()=>status(f.target,process.execPath),()=>start(f.target,process.execPath)])
        await expect(check()).rejects.toThrow('日常接续状态无法安全继续');
      await expect(recoverAdoption(f.target,process.execPath,{operationId:operation.record.operationId,expectedIntentHash:'f'.repeat(64),decision:'cancel'})).rejects.toThrow('接续作业已变化');
      expect(await adoptionStatus(f.target,process.execPath)).toEqual(inspected);
    } finally {await operation.close();}
  });
  it('rejects mixed portable restore, incomplete selectors and invalid recovery before looking for a package or installed program',async()=>{
    const f=await fixture();
    await expect(prepare(join(f.area,'not-a-package'),f.target,process.execPath,f.data,{stableServiceAdoption:{projectRoot:f.project,expectedSelectorHash:'a'.repeat(64),expectedTargetActivationId:null}})).rejects.toThrow('不能同时导入数据');
    await expect(prepare(join(f.area,'not-a-package'),f.target,process.execPath,undefined,{stableServiceAdoption:{projectRoot:f.project,expectedSelectorHash:'invalid',expectedTargetActivationId:null}})).rejects.toThrow('接续参数无效');
    await expect(recoverAdoption(f.target,process.execPath,{operationId:'invalid',expectedIntentHash:'a'.repeat(64),decision:'cancel'})).rejects.toThrow('恢复参数无效');
    await expect(realpath(f.target)).rejects.toMatchObject({code:'ENOENT'});
  });
});

it.each([
 ['prepare','--package','/not-a-package','--legacy-project','/old'],
 ['prepare','--package','/not-a-package','--expected-current','none'],
 ['adoption-plan'],['adoption-recover','--operation',randomUUID()],
 ['status','--legacy-project','/old'],
].map(extra=>({extra})))('the shipped control CLI refuses incomplete or misplaced adoption arguments before any work: %j',async ({extra})=>{
 const output=await new Promise<{code:number|null;text:string}>((accept,reject)=>{
  const child=spawn(process.execPath,[resolve('scripts/distribution/control.mjs'),...extra,'--root',resolve('.local/not-created-adoption-cli'),'--runtime',process.execPath],
    {shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'}});
  let text='';child.stdout.on('data',chunk=>{text+=chunk;});child.stderr.resume();child.once('error',reject);child.once('close',code=>accept({code,text}));
 });
 expect(output.code).toBe(1);expect(JSON.parse(output.text)).toEqual({state:'error',message:'准备程序参数无效'});
});
