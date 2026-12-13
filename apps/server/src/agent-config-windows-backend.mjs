/** Windows preservation backend for the EXISTING configuration workflow.
 * Local trusted callers may construct a candidate backend for native checks.
 * Downloaded JSON, HTTP and MCP requests cannot supply this branded object.
 * The default Windows write gate remains closed until native integration and
 * the standalone fixed-component preparation have both been verified. */
import {win32} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createWindowsConfigurationOperations,WindowsConfigurationOperationError} from './agent-config-windows.mjs';
import {validateWindowsPreservationRequest,validateWindowsPreservationResponse,WindowsPreservationError,windowsPreservationComponentDirectory,prepareWindowsPreservationComponents,createWindowsPreservationClient} from '../../../packages/local-files/src/windows-preservation.mjs';

const bindings=new WeakMap();
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const hash=v=>createHash('sha256').update(v).digest('hex');
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const ordered=v=>Array.isArray(v)?v.map(ordered):object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
const equal=(a,b)=>JSON.stringify(ordered(a))===JSON.stringify(ordered(b));
const fail=(code,message,operation)=>{throw Object.assign(Error(message),{diagnosticCode:code,...(operation?{preservationOperation:operation}:{})});};
const unknown=operation=>fail('TZ_CONFIG_PRESERVATION_UNKNOWN','Windows配置保存或恢复尚未确认；保留原身份、原文件与独立操作记录，不重发旧操作。',operation);

export function assertWindowsConfigurationBackend(backend,binding){
 if(!bindings.has(backend)||!equal(bindings.get(backend),binding))fail('TZ_CONFIG_ID','Windows配置检查上下文与当前连接或路径不符；未改动原设置。');
}

/** Local standalone-candidate wiring. The public build does not call this.
 * Validate the exact backend binding before extracting any fixed component.
 * Inspection and rollback only locate existing components: neither recreates
 * a missing cache nor starts another configuration operation. */
export async function createStandaloneWindowsConfigurationBackend({configPath,journalRoot,scope,privacyCheck,prepareComponents=false}){
 if(process.platform!=='win32'||typeof prepareComponents!=='boolean')fail('TZ_CONFIG_ID','Windows候选配置上下文不匹配；原配置未改动。');
 let native;
 const backend=createWindowsConfigurationBackend({configPath,journalRoot,scope,privacyCheck,client:{execute:request=>native.execute(request)}});
 try{
  const componentDirectory=windowsPreservationComponentDirectory(journalRoot);
  if(prepareComponents){
   const prepared=await prepareWindowsPreservationComponents({storageRoot:journalRoot,checkPrivateStorage:privacyCheck});
   if(prepared.directory!==componentDirectory||prepared.state!=='prepared'||prepared.compiled!==false||prepared.dispatchValidated!==false)throw Error('component-preparation-context-invalid');
  }
  native=createWindowsPreservationClient({componentDirectory,checkPrivateStorage:privacyCheck});
  return backend;
 }catch(cause){
  const message=cause instanceof WindowsPreservationError&&cause.reason==='component-preparation-path-too-long'?'所选Windows私有目录过长，请选择较短的同舟资料位置；原配置和身份保留。':'Windows固定配置组件未就绪或已被更改；原身份与设置保留，请检查同舟环境和原私有组件，不改用普通覆盖。';
  throw Object.assign(Error(message,{cause}),{diagnosticCode:'TZ_CONFIG_WINDOWS_COMPONENTS'});
 }
}

export function createWindowsConfigurationBackend({configPath,journalRoot,scope,privacyCheck,client}){
 if(typeof configPath!=='string'||typeof journalRoot!=='string'||!object(scope)||Object.keys(scope).length!==3||!uuid(scope.clientId)||typeof scope.target!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(scope.target)||!/^tongzhou_[a-f0-9]{16}$/.test(scope.entryName)||typeof privacyCheck!=='function'||!client||typeof client.execute!=='function')fail('TZ_CONFIG_ID','Windows本机配置检查上下文不完整。');
 // Validate a Windows path without probing or accepting a command from it.
 validateWindowsPreservationRequest({schemaVersion:1,action:'snapshot',parentPath:win32.dirname(configPath),expectedParent:{dev:'0',ino:'1'},basename:win32.basename(configPath)});
 const bound=Object.freeze({configPath,journalRoot,target:scope.target,clientId:scope.clientId,entryName:scope.entryName}),ownedScope=Object.freeze({...scope}),execute=client.execute.bind(client);
 let operations;
 const ops=()=>operations??=(createWindowsConfigurationOperations({journalRoot,checkPrivateStorage:privacyCheck,client:{execute}}));
 const base=parent=>({schemaVersion:1,parentPath:win32.dirname(configPath),expectedParent:{dev:parent.dev,ino:parent.ino},basename:win32.basename(configPath)});
 const goal=operation=>({operationId:operation.id,scope:ownedScope,parentPath:win32.dirname(configPath),expectedParent:{dev:operation.parent.dev,ino:operation.parent.ino},basename:win32.basename(configPath),before:operation.expectedSource,after:operation.desiredSha256===null?null:{sha256:operation.desiredSha256,bytes:operation.desiredBytes}});
 function journalBinding(journal){
  const operation=journal?.operation;
  if(journal?.version!==3||journal.target!==ownedScope.target||journal.clientId!==ownedScope.clientId||journal.entryName!==ownedScope.entryName||journal.configPath!==configPath||!operation||operation.platform!=='win32'||!uuid(operation.id)||!['configure','rollback'].includes(operation.kind)||!['started','complete','uncertain','rejected'].includes(operation.stage)||typeof operation.goalSha256!=='string'||!/^[a-f0-9]{64}$/.test(operation.goalSha256)||!object(operation.parent)||operation.expectedSha256!==(operation.expectedSource?.sha256??null)||operation.expectedAclSha256!==(operation.expectedSource?.aclSha256??null))unknown(operation);
  return operation;
 }
 async function checkedGoal(journal,hooks){
  const operation=journalBinding(journal);await hooks.assertParent(operation.parent);
  const saved=await (await ops()).describe(operation.id);
  if(saved.goalSha256!==operation.goalSha256||!equal(saved.goal,goal(operation)))unknown(operation);
  await hooks.assertParent(operation.parent);return operation;
 }
 function checkedOutcome(operation,outcome){if(outcome.operationId!==operation.id||outcome.goalSha256!==operation.goalSha256||outcome.dispatchValidated!==false||outcome.durability!=='file-flushed-directory-durability-unverified')unknown(operation);return outcome;}
 async function inspect(journal,hooks){
  const operation=await checkedGoal(journal,hooks),outcome=checkedOutcome(operation,await (await ops()).inspect(operation.id));await hooks.assertParent(operation.parent);
  if(journal.recovery){
   const recovery=journal.recovery;
   if(recovery.version!==2||!uuid(recovery.id)||recovery.id===operation.id||recovery.sourceOperationId!==operation.id||!['rollback','repair'].includes(recovery.decision)||!['started','complete','uncertain'].includes(recovery.stage)||outcome.state!=='recovered'||outcome.recoveryOperationId!==recovery.id)unknown(operation);
   return {operation,recovery:{...recovery,stage:'complete',result:outcome}};
  }
  if(operation.stage==='rejected'&&outcome.state==='not-started')return {operation};
  // target-changed proves the OLD mutation ended; it does not prove the
  // CURRENT MCP entry. The shared workflow re-reads that entry after verify,
  // allowing unrelated vendor saves to survive without another full rewrite.
  if(!['applied','conflict','target-changed'].includes(outcome.state))unknown(operation);
  return {receipt:{state:outcome.state},operation:{...operation,stage:'complete',result:outcome}};
 }
 async function write(before,text,journal,kind,hooks){
  if(!before||typeof before.text!=='string'||typeof before.exists!=='boolean'||!object(before.parent)||text!==null&&typeof text!=='string')fail('TZ_CONFIG_FILE','Windows配置输入不完整；原文件保留。');
  await hooks.assertParent(before.parent);
  const request=validateWindowsPreservationRequest({...base(before.parent),action:'snapshot'}),snapshot=validateWindowsPreservationResponse(await execute(request),request);
  await hooks.assertParent(before.parent);
  if(snapshot.format!=='tongzhou-windows-preservation-snapshot'||!!snapshot.source!==before.exists||snapshot.source&&(snapshot.source.sha256!==hash(before.text)||snapshot.source.bytes!==Buffer.byteLength(before.text)))fail('TZ_CONFIG_CHANGED','Windows配置在预览后被修改；保留新设置，请重新查看差异。');
  const operation={id:randomUUID(),platform:'win32',kind,stage:'started',parent:before.parent,expectedSha256:snapshot.source?.sha256??null,expectedAclSha256:snapshot.source?.aclSha256??null,expectedSource:snapshot.source,desiredSha256:text===null?null:hash(text),desiredBytes:text===null?0:Buffer.byteLength(text)};
  const prepared=await (await ops()).prepare(goal(operation));operation.goalSha256=prepared.goalSha256;
  const {recovery:priorRecovery,...retained}=journal,pending={...retained,version:3,state:'prepared',operation};let attempted=false;
  try{
   await hooks.rememberOperation(pending,operation);await hooks.saveJournal(pending);await hooks.assertParent(before.parent);attempted=true;
   const result=checkedOutcome(operation,await (await ops()).apply(operation.id,text));await hooks.assertParent(before.parent);
   const finished={...pending,operation:{...operation,stage:'complete',result}};
   if(result.state==='conflict'){await hooks.saveJournal({...finished,state:'needs-reconciliation'});fail('TZ_CONFIG_CHANGED','Agent同时保存了配置；实际原文件与冲突已保留，没有覆盖新设置。',finished.operation);}
   if(result.state!=='applied')unknown(operation);
   await hooks.saveJournal(finished);return finished;
  }catch(cause){
   if(cause.preservationOperation)throw cause;
   const rejected=!attempted||(cause instanceof WindowsConfigurationOperationError||cause instanceof WindowsPreservationError)&&cause.unknown===false;
   const uncertain={...operation,stage:rejected?'rejected':'uncertain'};
   try{await hooks.saveJournal({...pending,state:'needs-reconciliation',operation:uncertain});}catch{/* The immutable intent and one-way begun marker remain; never retry. */}
   fail(rejected?'TZ_CONFIG_PRESERVATION_UNAVAILABLE':'TZ_CONFIG_PRESERVATION_UNKNOWN',rejected?'Windows安全配置操作在写入前拒绝；原身份和设置保留，不改用普通覆盖。':'Windows配置写入结果待核实；保留原身份与操作记录，不自动重写。',uncertain);
  }
 }
 async function recover(journal,decision,hooks){
  const operation=await checkedGoal(journal,hooks);
  if(!['rollback','repair'].includes(decision))unknown(operation);
  if(journal.recovery){const observed=await inspect(journal,hooks);return {...journal,recovery:observed.recovery};}
  const recovery={version:2,id:randomUUID(),sourceOperationId:operation.id,decision,stage:'started'},pending={...journal,state:'needs-reconciliation',recovery};let reserved=false;
  try{
   await hooks.rememberRecovery(pending,operation,recovery);await hooks.saveJournal(pending);await hooks.assertParent(operation.parent);reserved=true;
   const result=checkedOutcome(operation,await (await ops()).recover(operation.id,recovery.id));await hooks.assertParent(operation.parent);
   if(result.state!=='recovered'||result.recoveryOperationId!==recovery.id)unknown(operation);
   const completed={...pending,recovery:{...recovery,stage:'complete',result}};await hooks.saveJournal(completed);return completed;
  }catch(cause){
   if(reserved){try{await hooks.saveJournal({...pending,recovery:{...recovery,stage:'uncertain'}});}catch{/* Keep the independent recovery reservation. */}}
   if(!reserved)throw cause;unknown(operation);
  }
 }
 const backend=Object.freeze({kind:'windows',write,inspect,recover});bindings.set(backend,bound);return backend;
}
