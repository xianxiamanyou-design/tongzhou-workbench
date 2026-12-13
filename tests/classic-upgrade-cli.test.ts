/** CLI contract only: mocked maintenance APIs, no real data or service. */
import {afterEach,expect,it,vi} from 'vitest';
import {spawnSync} from 'node:child_process';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectStableServicePredecessor,inspectStableServiceSource} from '../scripts/resolve-stable-service.mjs';
import {ClassicUpgradeError,inspectClassicUpgrade,recoverClassicUpgrade,upgradeClassicService} from '../scripts/distribution/classic-upgrade.js';
import {runClassicUpgradeCli} from '../scripts/distribution/classic-upgrade-cli.js';

vi.mock('../scripts/resolve-stable-service.mjs',()=>({inspectStableServicePredecessor:vi.fn(),inspectStableServiceSource:vi.fn()}));
vi.mock('../scripts/distribution/classic-upgrade.js',()=>({inspectClassicUpgrade:vi.fn(),recoverClassicUpgrade:vi.fn(),upgradeClassicService:vi.fn(),
  ClassicUpgradeError:class extends Error{readonly code='ERR_CLASSIC_UPGRADE_INCOMPLETE';constructor(readonly stage:string,readonly operationId:string|undefined,readonly journalPath:string|undefined,cause?:unknown){super('PRIVATE_ERROR',{cause});}}}));
const mac=it.skipIf(process.platform!=='darwin'),root='/private/tmp/同舟 经典更新',candidate='.local/stable-services/new/source';
const selector='1'.repeat(64),source='2'.repeat(64),ref='3'.repeat(40),operationId='123e4567-e89b-42d3-a456-426614174000';
const preview=['preview','--root',root,'--source',candidate,'--source-ref',ref];
const upgrade=['upgrade',...preview.slice(1),'--expected-selector-hash',selector,'--expected-source-hash',source,'--confirm-upgrade'];
const recover=['recover','--root',root,'--operation-id',operationId,'--expected-journal-hash','a'.repeat(64),'--expected-lease-hash','b'.repeat(64),'--expected-selector-hash',selector,'--confirm-recovery'];
afterEach(()=>vi.resetAllMocks());
function noMutation(){expect(upgradeClassicService).not.toHaveBeenCalled();expect(recoverClassicUpgrade).not.toHaveBeenCalled();}
function noApi(){noMutation();expect(inspectClassicUpgrade).not.toHaveBeenCalled();expect(inspectStableServicePredecessor).not.toHaveBeenCalled();expect(inspectStableServiceSource).not.toHaveBeenCalled();}

mac('preview uses only metadata readers and emits exact hashes without granting execution',async()=>{
  vi.mocked(inspectStableServicePredecessor).mockResolvedValue({projectRoot:root,selectorHash:selector,sourceDirectory:root+'/.local/stable-services/old/source',dataDirectory:root+'/.local/daily-data/old/data',sourceHash:'4'.repeat(64),sourceRef:'5'.repeat(40),dependencyHash:'6'.repeat(64)});
  vi.mocked(inspectStableServiceSource).mockResolvedValue({sourceHash:source,files:[{private:'NOT_FOR_OUTPUT'}],dependencies:{synthetic:true}});
  const result=await runClassicUpgradeCli(preview);
  expect(result).toMatchObject({exitCode:0,frame:{state:'preview',launchAuthorized:false,executionReady:false,sourceDirectory:candidate,sourceRef:ref,expectedSelectorHash:selector,expectedSourceHash:source,expectedDependencyHash:expect.stringMatching(/^[a-f0-9]{64}$/)}});
  expect(inspectStableServicePredecessor).toHaveBeenCalledExactlyOnceWith(root);
  expect(inspectStableServiceSource).toHaveBeenCalledExactlyOnceWith(root,candidate);
  expect(JSON.stringify(result)).not.toContain('NOT_FOR_OUTPUT');noMutation();expect(inspectClassicUpgrade).not.toHaveBeenCalled();
});
mac('status emits only whitelisted journal evidence and does not recover or publish',async()=>{
  vi.mocked(inspectClassicUpgrade).mockResolvedValue({state:'blocked',operationId,journalHash:'a'.repeat(64),currentSelectorHash:selector,
    currentLeaseHash:'d'.repeat(64),leaseState:'held',leaseBelongsToOperation:true,
    record:{manifestHash:'b'.repeat(64),rescueProofHash:'c'.repeat(64),candidateProofHash:null,publishedSelectorHash:null,machineBindingHash:'PRIVATE_MACHINE',unexpectedBody:'PRIVATE_BODY'}} as any);
  const result=await runClassicUpgradeCli(['status','--root',root,'--operation-id',operationId]);
  expect(result).toMatchObject({exitCode:0,frame:{state:'status',phase:'blocked',operationId,journalHash:'a'.repeat(64),currentSelectorHash:selector,
    currentLeaseHash:'d'.repeat(64),leaseState:'held',leaseBelongsToOperation:true,launchAuthorized:false}});
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_MACHINE|PRIVATE_BODY|unexpectedBody|record/);
  expect(inspectClassicUpgrade).toHaveBeenCalledExactlyOnceWith(root,operationId);noMutation();
});
mac('explicit upgrade calls only the fixed core once with the exact captured hashes',async()=>{
  vi.mocked(upgradeClassicService).mockResolvedValue({state:'published',operationId,journalPath:root+'/intent.json',selection:{private:'NOT_FOR_OUTPUT'},report:{}} as any);
  const result=await runClassicUpgradeCli(upgrade);
  expect(result).toMatchObject({exitCode:0,frame:{state:'published',operationId,sourceHash:source,launchAuthorized:false}});
  expect(upgradeClassicService).toHaveBeenCalledExactlyOnceWith({projectRoot:root,sourceDirectory:candidate,sourceRef:ref,expectedSelectorHash:selector,expectedSourceHash:source});
  expect(inspectStableServicePredecessor).not.toHaveBeenCalled();expect(inspectStableServiceSource).not.toHaveBeenCalled();expect(JSON.stringify(result)).not.toContain('NOT_FOR_OUTPUT');
});
mac('rescue is exit 2 and never presented as a successful new version',async()=>{
  vi.mocked(upgradeClassicService).mockResolvedValue({state:'rescued',operationId,journalPath:root+'/intent.json'});
  const result=await runClassicUpgradeCli(upgrade);expect(result).toMatchObject({exitCode:2,frame:{state:'rescued'}});
  expect(result.frame.message).toContain('升级未完成');expect(upgradeClassicService).toHaveBeenCalledTimes(1);
});
mac('unknown core failure is sanitized and never followed by another action',async()=>{
  vi.mocked(upgradeClassicService).mockRejectedValue(Error('PRIVATE_TOKEN\nPRIVATE_BODY',{cause:Error('PRIVATE_CAUSE')}));
  const result=await runClassicUpgradeCli(upgrade);expect(result).toMatchObject({exitCode:1,frame:{state:'error',code:'TZ_CLASSIC_UNVERIFIED'}});
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|stack|cause/);expect(upgradeClassicService).toHaveBeenCalledTimes(1);
  expect(inspectClassicUpgrade).not.toHaveBeenCalled();
});
mac('a typed failed operation exposes only its exact status identity without scanning or exposing its cause',async()=>{
  const journalPath=root+'/.local/classic-upgrades/'+operationId+'/intent.json';
  vi.mocked(upgradeClassicService).mockRejectedValue(new ClassicUpgradeError('PRIVATE_STAGE',operationId,journalPath,Error('PRIVATE_BODY')));
  const result=await runClassicUpgradeCli(upgrade);
  expect(result).toMatchObject({exitCode:1,frame:{code:'TZ_CLASSIC_UNVERIFIED',operationId,journalPath}});
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|stage|cause|stack/);expect(upgradeClassicService).toHaveBeenCalledTimes(1);
  expect(inspectClassicUpgrade).not.toHaveBeenCalled();
});
mac('a lookalike failure or mismatched journal cannot inject diagnostic identity or private text',async()=>{
  vi.mocked(upgradeClassicService).mockRejectedValueOnce({code:'ERR_CLASSIC_UPGRADE_INCOMPLETE',operationId,journalPath:'PRIVATE_PATH'});
  expect((await runClassicUpgradeCli(upgrade)).frame).not.toHaveProperty('operationId');
  vi.mocked(upgradeClassicService).mockRejectedValueOnce(new ClassicUpgradeError('PRIVATE_STAGE',operationId,'PRIVATE_PATH'));
  const result=await runClassicUpgradeCli(upgrade);expect(result.frame).not.toHaveProperty('operationId');expect(JSON.stringify(result)).not.toContain('PRIVATE_');
});
it.each([
  [],['exec','--root',root],['preview',...preview.slice(1),'--cmd','/bin/sh'],
  ['preview',...preview.slice(1),'--root',root],['preview',...preview.slice(1),'TRAILING'],
  ['preview','--root','relative','--source',candidate,'--source-ref',ref],
  ['preview','--root',root+'/../other','--source',candidate,'--source-ref',ref],
  ['preview','--root',root+'\nSECRET','--source',candidate,'--source-ref',ref],
  ['preview','--root',root,'--source','../source','--source-ref',ref],
  ['preview','--root',root,'--source',candidate,'--source-ref','BAD_REF'],
  upgrade.slice(0,-1),[...upgrade,'false'],[...upgrade,'--confirm-upgrade'],
  upgrade.map(value=>value===selector?'bad-hash':value),upgrade.map(value=>value===source?'A'.repeat(64):value),
  ['status','--root',root,'--operation-id','invalid'],['status','--root',root,'--operation-id',operationId,'--confirm-upgrade'],
  ['recover','--root',root,'--operation-id',operationId],
].map(argv=>[argv] as const))('rejects malformed or unconfirmed arguments before every API: %j',async argv=>{
  const result=await runClassicUpgradeCli(argv);expect(result).toMatchObject({exitCode:1,frame:{state:'error',code:'TZ_CLASSIC_ARGUMENTS'}});noApi();
});
mac.each(['published','recovered','rescued','cancelled'] as const)('explicit recovery handles %s without invoking upgrade or retrying',async state=>{
  const journalPath=root+'/.local/classic-upgrades/'+operationId+'/intent.json';
  vi.mocked(recoverClassicUpgrade).mockResolvedValue({state,operationId,journalPath});
  const result=await runClassicUpgradeCli(recover);
  expect(result).toMatchObject({exitCode:state==='published'?0:2,frame:{state,operationId,journalPath,launchAuthorized:false}});
  expect(recoverClassicUpgrade).toHaveBeenCalledExactlyOnceWith({projectRoot:root,operationId,expectedJournalHash:'a'.repeat(64),expectedLeaseHash:'b'.repeat(64),expectedSelectorHash:selector});
  if(state==='published')expect(result.frame.message).toContain('先前发布');else expect(result.frame.message).toMatch(/未升级|没有升级/);
  expect(upgradeClassicService).not.toHaveBeenCalled();expect(inspectClassicUpgrade).not.toHaveBeenCalled();
});
it.each(['--root','--operation-id','--expected-journal-hash','--expected-lease-hash','--expected-selector-hash','--confirm-recovery'])('recovery refuses missing %s before every API',async key=>{
  const argv=[...recover],at=argv.indexOf(key);argv.splice(at,key==='--confirm-recovery'?1:2);
  expect(await runClassicUpgradeCli(argv)).toMatchObject({exitCode:1,frame:{code:'TZ_CLASSIC_ARGUMENTS'}});noApi();
});
it.each(['--expected-journal-hash','--expected-lease-hash','--expected-selector-hash'])('recovery refuses malformed %s before every API',async key=>{
  const argv=[...recover];argv[argv.indexOf(key)+1]='BAD_HASH';
  expect(await runClassicUpgradeCli(argv)).toMatchObject({exitCode:1,frame:{code:'TZ_CLASSIC_ARGUMENTS'}});noApi();
});
mac('recovery failure retains exact typed operation identity and performs no second action',async()=>{
  const journalPath=root+'/.local/classic-upgrades/'+operationId+'/intent.json';
  vi.mocked(recoverClassicUpgrade).mockRejectedValue(new ClassicUpgradeError('PRIVATE_STAGE',operationId,journalPath,Error('PRIVATE_RECOVERY_BODY')));
  const result=await runClassicUpgradeCli(recover);
  expect(result).toMatchObject({exitCode:1,frame:{code:'TZ_CLASSIC_UNVERIFIED',operationId,journalPath}});
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|cause|stack/);expect(recoverClassicUpgrade).toHaveBeenCalledTimes(1);
  expect(upgradeClassicService).not.toHaveBeenCalled();expect(inspectClassicUpgrade).not.toHaveBeenCalled();
});
it('the actual CLI rejects an arbitrary command path with one safe frame before opening any project',()=>{
  const cli=fileURLToPath(new URL('../scripts/distribution/classic-upgrade-cli.ts',import.meta.url));
  const loader=fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['--import',loader,cli,'preview','--cmd','/bin/PRIVATE_COMMAND'],{
    encoding:'utf8',timeout:15000,env:{PATH:dirname(process.execPath),NODE_OPTIONS:'',NODE_PATH:'',NODE_NO_WARNINGS:'1',
      TSX_TSCONFIG_PATH:fileURLToPath(new URL('../tsconfig.json',import.meta.url))}});
  expect(result.error).toBeUndefined();expect(result.status,result.stderr).toBe(1);
  const lines=result.stdout.trim().split('\n');expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({state:'error',code:'TZ_CLASSIC_ARGUMENTS'});
  expect(result.stdout+result.stderr).not.toMatch(/PRIVATE_COMMAND|stack|cause/);
});
