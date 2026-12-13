import {expect,it} from 'vitest';
import {mkdtemp,realpath,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {runSyntheticDocumentWorkflow} from '../scripts/validation/document-workflow-fixture.js';

it('合成文稿开发闭环保留父版本、固定只读审阅、所有者确认和重开后的交付哈希，零真实模型',async()=>{
 const temporary=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-synthetic-workflow-')));
 try{
  const root=join(temporary,'中文 文稿闭环'),report=await runSyntheticDocumentWorkflow(root);
  expect(report).toMatchObject({synthetic:true,modelCalls:0,simulatedStarts:3,runRecords:3,documentTests:'not_run',nativeAgentAcceptance:false});
  expect(Object.values(report.checks).every(Boolean)).toBe(true);
  expect(report.versions[1].parentId).toBe(report.versions[0].id);
  expect(report.review.versionId).toBe(report.versions[1].id);
  expect(report.export.documentHash).toBe(report.versions[1].fileHash);
  expect(JSON.parse(await readFile(join(root,'safe-workflow-report.json'),'utf8'))).toEqual(report);
  await expect(runSyntheticDocumentWorkflow(root)).rejects.toThrow();
  await expect(runSyntheticDocumentWorkflow(resolve('.local'))).rejects.toThrow('independent');
 }finally{await rm(temporary,{recursive:true,force:true});}
},30000);
