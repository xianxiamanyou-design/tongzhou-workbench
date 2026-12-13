/** Tongzhou owns one MCP entry, never the Agent's account, provider or permissions.
 * Independent implementation inspired by Magpie's per-format adapters.
 * The parsers are bundled into the downloadable client, not installed by it. */
import * as fs from 'node:fs';
import * as paths from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {parse as parseToml} from '@iarna/toml';
import {parseDocument,stringify as stringifyYaml} from 'yaml';
import {parseTree, getNodeValue, findNodeAtLocation, modify, applyEdits} from 'jsonc-parser';
import {preserveFileSync,inspectPreservedFileSync,recoverPreservedFileSync} from '../../../packages/local-files/src/preserve-file.mjs';
import {assertWindowsConfigurationBackend} from './agent-config-windows-backend.mjs';
import {inspectDeepSeekConfigurationRuntime} from './deepseek-config-runtime.mjs';

export const configurationAdapters = [
  {id:'codex',label:'Codex',format:'toml',path:['.codex','config.toml'],key:['mcp_servers'],env:'CODEX_HOME'},
  {id:'hermes',label:'Hermes',format:'yaml',path:['.hermes','config.yaml'],key:['mcp_servers'],env:'HERMES_HOME'},
  {id:'qoder',label:'Qoder',format:'jsonc',path:['.qoder','settings.json'],key:['mcpServers']},
  {id:'qoder-cn',label:'Qoder CN',format:'jsonc',path:['.qoder-cn','settings.json'],key:['mcpServers'],env:'QODERCN_CONFIG_DIR'},
  {id:'zcode',label:'ZCode CLI',format:'jsonc',path:['.zcode','cli','config.json'],key:['mcp','servers']},
  {id:'claude-code',label:'Claude Code',format:'jsonc',path:['.claude.json'],key:['mcpServers']},
  {id:'gemini-cli',label:'Gemini CLI',format:'jsonc',path:['.gemini','settings.json'],key:['mcpServers']},
  {id:'opencode',label:'OpenCode',format:'jsonc',path:['.config','opencode','opencode.json'],key:['mcp']},
  {id:'deepseek-harness',label:'DeepSeek Harness',format:'dsh-patches',path:['cordis.patch.yml'],key:[],profileRequired:true},
].map(v=>({...v,platforms:['darwin','win32','linux'],nativeExecution:false}));

const digest=v=>createHash('sha256').update(v).digest('hex');
const fail=(code,message)=>{throw Object.assign(Error(message),{diagnosticCode:code});};
const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
const ordered=v=>Array.isArray(v)?v.map(ordered):object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
const equal=(a,b)=>JSON.stringify(ordered(a))===JSON.stringify(ordered(b));
function literalPlugin(node){
  if(!node||typeof node!=='object')return;
  if(node.tag||node.anchor||node.constructor?.name==='Alias')fail('TZ_CONFIG_CONFLICT','同舟插件项含动态表达式或引用，不能自动覆盖；原设置保留。');
  for(const item of node.items??[])literalPlugin(item);
  literalPlugin(node.key);literalPlugin(node.value);
}
function nodeAt(value,keys) { for(const key of keys){if(!object(value))return undefined;value=value[key];}return value; }
function withoutEntry(value,keys) {
  const copy=structuredClone(value);let parent=copy;
  for(const key of keys.slice(0,-1)){if(!object(parent[key]))return copy;parent=parent[key];}
  delete parent[keys.at(-1)];
  // A newly created empty MCP namespace is equivalent to an absent namespace.
  const prune=(v)=>{for(const key of Object.keys(v)){if(object(v[key])){prune(v[key]);if(!Object.keys(v[key]).length && keys.includes(key))delete v[key];}}};prune(copy);return copy;
}
function document(text,format) {
  if(!text.trim())text=format==='jsonc'?'{}':'';
  try {
    if(format==='toml')return {value:parseToml(text)};
    if(format==='yaml'||format==='dsh-patches') {
      const doc=parseDocument(text,{uniqueKeys:true,maxAliasCount:0});
      if(doc.errors.length)throw Error('invalid yaml');
      const value=doc.toJS({maxAliasCount:0});
      if(format==='dsh-patches'){
        const rows=value??[];
        if(!Array.isArray(rows)||rows.some(row=>!object(row)||('insert' in row?!Array.isArray(row.insert):typeof row.id!=='string'||!row.id)))throw Error('ambiguous patch list');
        if(rows.length&&doc.contents?.flow)throw Error('flow plugin list');
        // DSH patches update existing ids; only {insert:[entry]} adds a plugin.
        // Keep unrelated patches as an ordered list (repeated ids are legal).
        const owned={},indices=new Map(),unmanaged=[];
        const ownedIds=node=>Array.isArray(node)?node.flatMap(ownedIds):object(node)?[...(/^tongzhou_[a-f0-9]{16}$/.test(node.id)?[node.id]:[]),...Object.values(node).flatMap(ownedIds)]:[];
        rows.forEach((row,index)=>{
          const ids=ownedIds(row);if(!ids.length){unmanaged.push(row);return;}
          const plugin=row.insert?.[0];
          if(ids.length!==1||Object.keys(row).length!==1||!Array.isArray(row.insert)||row.insert.length!==1||!object(plugin)||plugin.id!==ids[0]||indices.has(plugin.id))fail('TZ_CONFIG_CONFLICT','同舟插件插入项被合并、重复或另外覆盖；原设置保留，请先核实冲突。');
          literalPlugin(doc.contents.items[index]);owned[plugin.id]=plugin;indices.set(plugin.id,index);
        });
        return {value:{...owned,__unmanagedPatches:unmanaged},rows,indices,doc};
      }
      return {value:value??{},doc};
    }
    const errors=[],tree=parseTree(text,errors,{allowTrailingComma:true,disallowComments:false});
    if(errors.length||!tree||tree.type!=='object')throw Error('invalid json');
    const unique=n=>{if(n.type==='object'){const seen=new Set();for(const child of n.children??[]){const key=child.children?.[0]?.value;if(seen.has(key))throw Error('duplicate key');seen.add(key);}}for(const child of n.children??[])unique(child);};unique(tree);
    return {value:getNodeValue(tree),tree};
  } catch(error) {if(error.diagnosticCode)throw error;fail('TZ_CONFIG_SYNTAX','Agent 配置存在重复字段、语法错误或不支持的引用；原文件保留，请先修复配置。');}
}

// DSH patches are ordered modifications/insertions. Replace one owned insert by its
// source range; never evaluate !!js or reserialize the user's other plugins.
function sequenceEdit(text,before,entryName,entry){
  const index=before.indices.get(entryName),newline=text.includes('\r\n')?'\r\n':'\n';
  const render=entry===undefined?'':stringifyYaml([{insert:[entry]}],{lineWidth:0}).replace(/\n/g,newline);
  if(index===undefined){
    if(entry===undefined)return text;
    const root=before.doc.contents;
    if(root?.flow){const [start,end]=root.range;return text.slice(0,start)+render+text.slice(end);}
    return text+(text&&!text.endsWith('\n')?newline:'')+render;
  }
  const node=before.doc.contents.items[index];
  literalPlugin(node);
  const start=text.lastIndexOf('\n',node.range[0]-1)+1,end=node.range[2];
  if(!/^- +$/.test(text.slice(start,node.range[0])))fail('TZ_CONFIG_CONFLICT','同舟插件项的排版暂不支持安全修改；原设置保留。');
  return text.slice(0,start)+render+text.slice(end);
}

/** Pure translation/editing: keeps all unrelated values, comments and JSONC edits. */
export function editAgentConfiguration(text,adapter,entryName,entry) {
  if(!/^tongzhou_[a-f0-9]{16}$/.test(entryName))fail('TZ_CONFIG_ID','同舟配置标识无效。');
  const before=document(text,adapter.format),keys=[...adapter.key,entryName];
  if(!object(before.value))fail('TZ_CONFIG_SYNTAX','Agent 配置必须是对象。');
  for(let i=1;i<keys.length;i++){const parent=nodeAt(before.value,keys.slice(0,i));if(parent!==undefined&&!object(parent))fail('TZ_CONFIG_CONFLICT','已有 MCP 配置格式不兼容；未覆盖原设置。');}
  const previous=nodeAt(before.value,keys);
  let next;
  const newline=text.includes('\r\n')?'\r\n':'\n';
  if(adapter.format==='dsh-patches') {
    if(entry!==undefined&&(!object(entry)||entry.id!==entryName))fail('TZ_CONFIG_ID','同舟插件标识不一致。');
    next=sequenceEdit(text,before,entryName,entry);
  } else if(adapter.format==='jsonc') {
    const base=text.trim()?text:'{}'+newline;
    next=applyEdits(base,modify(base,keys,entry,{formattingOptions:{insertSpaces:true,tabSize:2,eol:newline}}));
  } else if(adapter.format==='yaml') {
    if(entry===undefined)before.doc.deleteIn(keys);else before.doc.setIn(keys,entry);
    next=before.doc.toString({lineWidth:0}).replace(/\n/g,newline);
  } else {
    // Only a dedicated Tongzhou table is changed; inline tables and descendant
    // tables stop rather than risk altering a user-owned section.
    const section=`mcp_servers.${entryName}`;
    const headers=[...text.matchAll(/^\s*\[([^\]\n]+)\]\s*(?:#[^\n]*)?$/gm)];
    const owned=headers.filter(h=>h[1]===section);
    if(headers.some(h=>h[1].startsWith(section+'.'))||owned.length>1 || (previous!==undefined&&!owned.length))fail('TZ_CONFIG_CONFLICT','同舟配置表被改成了其他格式；原值保留，请先核实此项。');
    const render=entry===undefined?'':`[${section}]${newline}${Object.entries(entry).map(([k,v])=>`${k} = ${JSON.stringify(v)}`).join(newline)}${newline}`;
    if(owned.length){const start=owned[0].index,end=headers.find(h=>h.index>start)?.index??text.length;next=text.slice(0,start)+render+text.slice(end);}
    else next=text+(text&&!text.endsWith('\n')?newline:'')+(text?newline:'')+render;
  }
  const after=document(next,adapter.format);
  if(!equal(withoutEntry(before.value,keys),withoutEntry(after.value,keys))||!equal(nodeAt(after.value,keys),entry))fail('TZ_CONFIG_PRESERVATION','配置核验未通过，未写入文件；其他模型、账号和权限设置保留。');
  return {text:next,previous:previous??null};
}

function noLinks(path) {
  for(let p=path;;p=paths.dirname(p)){try{if(fs.lstatSync(p).isSymbolicLink())fail('TZ_CONFIG_PATH','配置路径不能经过符号链接。');}catch(e){if(e.code!=='ENOENT')throw e;}if(paths.dirname(p)===p)break;}
}
const sameConfigurationFile=(a,b)=>['dev','ino','birthtimeNs','ctimeNs','mtimeNs','size','nlink','uid','gid','mode'].every(key=>a[key]===b[key]);
function readConfig(path) {
  noLinks(path);
  const parent=parentIdentity(paths.dirname(path));
  let st;try{st=fs.lstatSync(path,{bigint:true});}catch(e){if(e.code==='ENOENT'){assertParent(path,parent);return {text:'',exists:false,mode:0o600,parent};}throw e;}
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size<0n||st.size>2n*1024n*1024n||(process.platform!=='win32'&&(st.uid!==BigInt(process.getuid())||(st.mode&0o022n))))fail('TZ_CONFIG_FILE','Agent 配置不是本人可安全修改的普通文件；原文件保留。');
  const fd=fs.openSync(path,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{
    if(!sameConfigurationFile(st,fs.fstatSync(fd,{bigint:true})))fail('TZ_CONFIG_CHANGED','配置正在被另一个程序修改；未覆盖新设置，请稍后核对。');
    // Read only the approved size. A growing file cannot turn this bounded
    // configuration read into an unbounded allocation or a different input.
    const bytes=Buffer.alloc(Number(st.size));let at=0;
    while(at<bytes.length){const count=fs.readSync(fd,bytes,at,bytes.length-at,at);if(!count)fail('TZ_CONFIG_CHANGED','读取期间配置发生变化；原文件保留。');at+=count;}
    if(fs.readSync(fd,Buffer.alloc(1),0,1,at)||!sameConfigurationFile(st,fs.fstatSync(fd,{bigint:true})))fail('TZ_CONFIG_CHANGED','读取期间配置发生变化；原文件保留。');
    let leaf;try{leaf=fs.lstatSync(path,{bigint:true});}catch{fail('TZ_CONFIG_CHANGED','读取期间配置路径发生变化；原文件保留。');}
    if(!leaf.isFile()||leaf.isSymbolicLink()||!sameConfigurationFile(st,leaf))fail('TZ_CONFIG_CHANGED','读取期间配置文件被替换；未覆盖新设置。');
    assertParent(path,parent);
    let text;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}catch{fail('TZ_CONFIG_SYNTAX','Agent 配置不是完整UTF-8文本；原字节保留，不能自动改写。');}
    return {text,exists:true,mode:Number(st.mode&0o777n),parent};
  }finally{fs.closeSync(fd);}
}
const directoryIdentity=st=>Object.fromEntries(['dev','ino','birthtimeNs','uid','gid','mode'].map(key=>[key,String(st[key])]));
function parentIdentity(path){noLinks(path);const st=fs.lstatSync(path,{bigint:true});if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(path)!==path||(process.platform!=='win32'&&(st.uid!==BigInt(process.getuid())||(st.mode&0o022n))))fail('TZ_CONFIG_PATH','Agent 配置目录不安全；未更改配置。');return directoryIdentity(st);}
function assertParent(path,expected){if(!equal(parentIdentity(paths.dirname(path)),expected))fail('TZ_CONFIG_CHANGED','Agent 配置目录已变化；原文件和冲突记录保留。');}
function syncDirectory(path){if(process.platform==='win32')return;const fd=fs.openSync(path,fs.constants.O_RDONLY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function atomic(path,text,mode=0o600,auditFile=()=>{}) {
  const tmp=paths.join(paths.dirname(path),`.tongzhou-${randomUUID()}.tmp`);let fd;
  try{fd=fs.openSync(tmp,'wx',mode);fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;auditFile(tmp);fs.renameSync(tmp,path);syncDirectory(paths.dirname(path));}
  finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
/** Only metadata enters the journal. Full vendor settings stay in the native
 * helper's private same-directory recovery bucket, never in reports/cloud. */
function preservationMetadata(result){return Object.fromEntries(['state','operationId','basename','recoveryDirectory','phase','code','captured','published','restored','parent','capturedIdentity','expectedSha256','draftSha256','draftBytes','expectedMode','desiredMode'].filter(key=>result[key]!==undefined).map(key=>[key,result[key]]));}
function preservationError(code,message,operation){return Object.assign(Error(message),{diagnosticCode:code,preservationOperation:operation});}
function rememberOperation(journalRoot,journal,operation){
  const path=paths.join(journalRoot,`config-operation-${operation.id}.json`),fd=fs.openSync(path,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,JSON.stringify({format:'tongzhou-config-operation',version:1,target:journal.target,clientId:journal.clientId,entryName:journal.entryName,configPath:journal.configPath,
    operation:{...operation,recoveryDirectory:`.tongzhou-preserve-${operation.id}`}}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  syncDirectory(journalRoot);
}
function rememberRecovery(journalRoot,journal,operation,recovery){
  const sidecar=paths.join(journalRoot,`config-recovery-${recovery.id}.json`),fd=fs.openSync(sidecar,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  const operationMetadata=Object.fromEntries(['id','kind','stage','parent','expectedSha256','desiredSha256','expectedMode','platform','expectedAclSha256','expectedSource','desiredBytes','goalSha256'].filter(key=>operation[key]!==undefined).map(key=>[key,operation[key]]));
  try{fs.writeFileSync(fd,JSON.stringify({format:'tongzhou-config-recovery',version:1,target:journal.target,clientId:journal.clientId,entryName:journal.entryName,configPath:journal.configPath,operation:operationMetadata,recovery}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  syncDirectory(journalRoot);
}
const configMode=value=>Number.isInteger(value)&&value>=0&&value<=0o777&&(value&0o022)===0;
function validateOperation(operation){
  if(!operation||!['configure','rollback'].includes(operation.kind)||!['started','complete','uncertain','rejected'].includes(operation.stage)||
    !/^[a-f0-9-]{36}$/.test(operation.id)||!(operation.expectedSha256===null||/^[a-f0-9]{64}$/.test(operation.expectedSha256))||
    !(operation.desiredSha256===null||/^[a-f0-9]{64}$/.test(operation.desiredSha256))||operation.expectedMode!==undefined&&!configMode(operation.expectedMode))fail('TZ_CONFIG_JOURNAL','原配置保存记录不完整；身份和保留件不删除。');
}
function validateRecovery(recovery,operation){
  if(!recovery||recovery.version!==1||!/^[a-f0-9-]{36}$/.test(recovery.id)||recovery.id===operation.id||recovery.sourceOperationId!==operation.id||
    !['rollback','repair'].includes(recovery.decision)||!['started','complete','uncertain'].includes(recovery.stage)||!configMode(recovery.expectedMode))fail('TZ_CONFIG_JOURNAL','配置恢复记录不完整；不会重放原保存操作。');
}
function recoveryInspection(parentFd,path,journal){
  const operation=journal.operation,recovery=journal.recovery;validateRecovery(recovery,operation);
  const base={parentFd,basename:paths.basename(path)},source=inspectPreservedFileSync({...base,operationId:operation.id}),result=inspectPreservedFileSync({...base,operationId:recovery.id});
  const context=source.recoveryContext,receipt=result.receipt;
  if(!source.retired||!source.inactive||source.capturedChanged||!result.terminal||!result.inactive||result.capturedChanged||!context||source.contextSha256!==result.contextSha256||!equal(context,result.recoveryContext)||
    context.originalOperationId!==operation.id||context.recoveryOperationId!==recovery.id||context.basename!==base.basename||context.expectedBeforeSha256!==operation.expectedSha256||context.expectedAfterSha256!==operation.desiredSha256||context.expectedMode!==recovery.expectedMode||context.parent.dev!==operation.parent.dev||context.parent.ino!==operation.parent.ino||
    !receipt||receipt.state!=='applied'||receipt.draftSha256!==operation.expectedSha256||receipt.desiredMode!==recovery.expectedMode||![operation.expectedSha256,operation.desiredSha256,null].includes(receipt.expectedSha256))fail('TZ_CONFIG_PRESERVATION_UNKNOWN','配置恢复尚无完整终态；保留原身份和两次操作资料，不会重发或反向恢复。');
  // The original operation is deliberately not made complete. Only this exact
  // independent recovery has proved that it cancelled the approved mutation.
  const again=inspectPreservedFileSync({...base,operationId:operation.id});
  if(again.contextSha256!==source.contextSha256||again.capturedChanged)fail('TZ_CONFIG_PRESERVATION_UNKNOWN','原配置保留件已变化；恢复结果需要核对。');
  return {...recovery,stage:'complete',result:{state:'recovered',contextSha256:source.contextSha256,receipt:preservationMetadata(receipt)}};
}
function inspectJournalOperation(path,journal){
  if(journal?.version!==2)return;
  const operation=journal.operation;validateOperation(operation);
  if(operation.stage==='rejected'&&!journal.recovery)return {operation}; // The helper proved it never mutated a selected file.
  assertParent(path,operation.parent);
  const parentFd=fs.openSync(paths.dirname(path),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try{
    if(!equal(directoryIdentity(fs.fstatSync(parentFd,{bigint:true})),operation.parent))fail('TZ_CONFIG_CHANGED','Agent 配置目录已变化；保留原记录。');
    if(journal.recovery){const recovery=recoveryInspection(parentFd,path,journal);assertParent(path,operation.parent);return {operation,recovery};}
    const result=inspectPreservedFileSync({parentFd,basename:paths.basename(path),operationId:operation.id}),receipt=result.receipt;
    assertParent(path,operation.parent);
    if(!receipt||!['applied','conflict'].includes(result.state)||receipt.expectedSha256!==operation.expectedSha256||receipt.draftSha256!==operation.desiredSha256||
      receipt.parent.dev!==operation.parent.dev||receipt.parent.ino!==operation.parent.ino)fail('TZ_CONFIG_PRESERVATION_UNKNOWN','原配置保存结果不完整；不能根据当前内容猜测成功或重写。');
    if(receipt.captured&&!receipt.restored){const captured=result.capturedFile;if(!captured||captured.unsafe||!equal(Object.fromEntries(['dev','ino','size','mode','sha256'].map(key=>[key,captured[key]])),receipt.capturedIdentity))
      fail('TZ_CONFIG_PRESERVATION_UNKNOWN','原文件保留件在操作后又发生变化；内容仍保留，请先核对冲突。');}
    return {receipt,operation:{...operation,stage:'complete',result:preservationMetadata(receipt)}};
  }finally{fs.closeSync(parentFd);}
}
function recoverJournalOperation(path,journalRoot,journal,decision){
  const operation=journal.operation;validateOperation(operation);assertParent(path,operation.parent);
  // A persisted recovery UUID is a one-way reservation. Response-loss recovery
  // is handled read-only above; an incomplete attempt is never dispatched again.
  if(journal.recovery)fail('TZ_CONFIG_PRESERVATION_UNKNOWN','上次恢复尚未确认完成；保留现场，不重复或反向执行恢复。');
  const parentFd=fs.openSync(paths.dirname(path),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  let recovery,pending,invoked=false;
  try{
    if(!equal(directoryIdentity(fs.fstatSync(parentFd,{bigint:true})),operation.parent))fail('TZ_CONFIG_CHANGED','Agent 配置目录已变化；未执行恢复。');
    let mode=operation.expectedMode;
    if(mode===undefined){
      const source=inspectPreservedFileSync({parentFd,basename:paths.basename(path),operationId:operation.id}),prepared=source.phases?.['prepared.json'];
      if(!prepared||prepared.expectedSha256!==operation.expectedSha256||prepared.draftSha256!==operation.desiredSha256||!configMode(prepared.desiredMode)||prepared.expectedMode!==(operation.expectedSha256===null?null:prepared.desiredMode))fail('TZ_CONFIG_PRESERVATION_UNKNOWN','旧保存记录缺少可信权限资料；原文件保留，不能默认权限后恢复。');
      mode=prepared.desiredMode;
    }
    assertParent(path,operation.parent);
    recovery={version:1,id:randomUUID(),sourceOperationId:operation.id,decision,stage:'started',expectedMode:mode};
    pending={...journal,state:'needs-reconciliation',recovery};
    rememberRecovery(journalRoot,journal,operation,recovery);atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify(pending));invoked=true;
    const result=recoverPreservedFileSync({parentFd,basename:paths.basename(path),operationId:operation.id,recoveryOperationId:recovery.id,expectedBeforeSha256:operation.expectedSha256,expectedAfterSha256:operation.desiredSha256,expectedMode:mode});
    assertParent(path,operation.parent);
    if(result.state!=='recovered')fail('TZ_CONFIG_PRESERVATION_UNKNOWN','恢复遇到新的并发保存；全部保留，不继续配置或回滚。');
    const completed={...pending,recovery:recoveryInspection(parentFd,path,pending)};assertParent(path,operation.parent);
    atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify(completed));return completed;
  }catch(cause){
    if(pending&&invoked){try{atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify({...pending,recovery:{...recovery,stage:'uncertain'}}));}catch{/* The durable started UUID remains authoritative; never redispatch. */}}
    if(!invoked)throw cause;
    throw Object.assign(preservationError('TZ_CONFIG_PRESERVATION_UNKNOWN','配置恢复尚未确认完成；原身份和保留件不删除，不重复原操作。',operation),{cause});
  }finally{fs.closeSync(parentFd);}
}
function writeConfiguration(path,before,text,journalRoot,journal,kind){
  if(process.platform!=='darwin')fail('TZ_CONFIG_PRESERVATION_UNSUPPORTED','此系统尚未提供经过核对的安全配置写入器；原身份和设置保留，不会改用普通覆盖。');
  const parent=before.parent??parentIdentity(paths.dirname(path));assertParent(path,parent);
  const operation={id:randomUUID(),kind,stage:'started',parent,expectedSha256:before.exists?digest(before.text):null,desiredSha256:text===null?null:digest(text),expectedMode:before.mode};
  const {recovery:priorRecovery,...base}=journal; // Its immutable sidecar remains discoverable.
  const pending={...base,version:2,state:'prepared',operation};
  const parentFd=fs.openSync(paths.dirname(path),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  let draftFd,draftPath,result,invoked=false;
  try{
    if(!equal(directoryIdentity(fs.fstatSync(parentFd,{bigint:true})),parent))fail('TZ_CONFIG_CHANGED','Agent 配置目录已变化，未写入设置。');
    assertParent(path,parent);
    if(text!==null){
      draftPath=paths.join(journalRoot,`draft-${operation.id}.tmp`);draftFd=fs.openSync(draftPath,fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
      fs.writeFileSync(draftFd,text);fs.fsyncSync(draftFd);fs.closeSync(draftFd);draftFd=undefined;
      draftFd=fs.openSync(draftPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    }
    rememberOperation(journalRoot,journal,operation);
    atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify(pending));invoked=true;
    result=preserveFileSync({parentFd,basename:paths.basename(path),operationId:operation.id,expectedSha256:operation.expectedSha256,
      ...(before.exists?{expectedMode:before.mode}:{}),desiredMode:before.mode,
      ...(draftFd===undefined?{}:{draftFd,draftSha256:operation.desiredSha256,draftBytes:Buffer.byteLength(text)})});
    try{assertParent(path,parent);}catch(cause){throw Object.assign(cause,{unknown:true,descriptor:preservationMetadata(result)});}
    const finished={...pending,operation:{...operation,stage:'complete',result:preservationMetadata(result)}};
    if(result.state==='conflict'){
      atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify({...finished,state:'needs-reconciliation'}));
      throw preservationError('TZ_CONFIG_CHANGED','Agent 同时保存了配置；未覆盖新设置，原文件和本次冲突已保留。请核对后使用原身份继续。',finished.operation);
    }
    atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify(finished));
    return finished;
  }catch(cause){
    if(cause.preservationOperation)throw cause;
    const rejected=!invoked||cause.unknown===false;
    const uncertain={...operation,stage:rejected?'rejected':'uncertain',...(cause.descriptor?{descriptor:cause.descriptor}:{})};
    try{atomic(paths.join(journalRoot,`config-${journal.target}.json`),JSON.stringify({...pending,state:'needs-reconciliation',operation:uncertain}));}catch{/* Keep the durable started operation; never retry a possibly completed helper. */}
    throw preservationError(rejected?'TZ_CONFIG_PRESERVATION_UNAVAILABLE':'TZ_CONFIG_PRESERVATION_UNKNOWN',rejected?'安全配置写入器未启动或已明确拒绝；原设置保留，不改用普通覆盖。':'配置写入结果尚未确认；原身份和保留件不删除，不能自动重写，请先核对恢复记录。',uncertain);
  }finally{
    if(draftFd!==undefined)fs.closeSync(draftFd);fs.closeSync(parentFd);
    // The helper has retained its own complete draft/capture on known outcomes.
    // An unknown operation keeps its input for explicit inspection/recovery.
    if(draftPath&&result){try{fs.unlinkSync(draftPath);syncDirectory(journalRoot);}catch{/* An owned private input may remain; never replace the native operation's outcome with a cleanup error. */}}
  }
}
export function resolveAgentConfiguration(target,{home=homedir(),env=process.env,platform=process.platform,profilePath}={}) {
  const adapter=configurationAdapters.find(a=>a.id===target);
  if(!adapter||!adapter.platforms.includes(platform))fail('TZ_CONFIG_UNSUPPORTED','此 Agent 尚无经过核对的自动配置格式；现有协作身份保留，可使用统一接口或标准 MCP 授权。');
  if(adapter.profileRequired&&!profilePath)fail('TZ_CONFIG_PROFILE_REQUIRED','请指定当前 dsh 会话使用的工作配置目录；不会猜选或切换其他 profile。');
  if(profilePath!==undefined&&(!adapter.profileRequired||typeof profilePath!=='string'||!paths.isAbsolute(profilePath)||paths.resolve(profilePath)!==profilePath||/[\u0000-\u001f]/.test(profilePath)))fail('TZ_CONFIG_PATH','Agent 工作配置目录必须是本机准确的绝对路径。');
  const custom=profilePath||(adapter.env&&env[adapter.env]);
  if(custom&&(!paths.isAbsolute(custom)||/[\u0000-\u001f]/.test(custom)))fail('TZ_CONFIG_PATH','Agent 自定义配置目录无效。');
  let configPath=custom?paths.join(custom,adapter.path.at(-1)):paths.join(home,...adapter.path);
  if(target==='opencode'&&!fs.existsSync(configPath)&&fs.existsSync(configPath.replace(/\.json$/,'.jsonc')))configPath=configPath.replace(/\.json$/,'.jsonc');
  if(target==='zcode'){
    const legacy=paths.join(home,'.zcode','cli','setting.json');
    if(fs.existsSync(legacy))fail('TZ_CONFIG_RUNTIME_VARIANT','此 ZCode 使用另一版桌面配置；未改动其账号或设置，请使用该客户端的 MCP 添加入口。无订阅仍不能执行任务。');
  }
  if(!fs.existsSync(paths.dirname(configPath)))fail('TZ_CONFIG_NOT_INSTALLED','未找到此 Agent 的配置目录。请先打开已安装的 Agent，再继续同一接入申请；不会自动安装。');
  noLinks(configPath);return {adapter,configPath};
}

/** Journal stores ONLY the owned entry, not a copy of other providers/credentials. */
export async function configureAgent({target,origin,clientId,identityPath,clientPath,journalRoot,action='configure',repair=false,privacyCheck=()=>{},home,env,platform,profilePath,runtimeManifestPath,verify=async()=>{},windowsBackend}) {
  const {adapter,configPath}=resolveAgentConfiguration(target,{home,env,platform,profilePath});
  if(!/^[a-f0-9-]{36}$/.test(clientId)||!paths.isAbsolute(identityPath)||!paths.isAbsolute(clientPath))fail('TZ_CONFIG_ID','本机连接身份或程序路径无效。');
  await privacyCheck(journalRoot,true);
  if(process.platform==='win32'&&fs.existsSync(configPath))await privacyCheck(configPath,false);
  if(adapter.id==='deepseek-harness'&&action!=='rollback'){
    const runtime=inspectDeepSeekConfigurationRuntime({profilePath,runtimeManifestPath}),originalVerify=verify;
    verify=async()=>{await originalVerify();if(!equal(runtime,inspectDeepSeekConfigurationRuntime({profilePath,runtimeManifestPath})))fail('TZ_CONFIG_RUNTIME_CHANGED','dsh 程序或插件在检查期间更新；保留原身份，请重新核对当前安装。');};
  }
  const entryName=`tongzhou_${digest(JSON.stringify([origin,clientId])).slice(0,16)}`;
  const entry=adapter.id==='deepseek-harness'?{id:entryName,name:'@deepseek-ai/dsh-mcp-client',disabled:false,config:{serverName:entryName,transport:'stdio',command:process.execPath,args:[clientPath,'--mcp',identityPath],failOnStartupError:false,reconnect:{enabled:false}}}:
    adapter.id==='opencode'?{type:'local',command:[process.execPath,clientPath,'--mcp',identityPath],enabled:true}:
    {command:process.execPath,args:[clientPath,'--mcp',identityPath],...(adapter.id==='zcode'||adapter.id==='claude-code'?{type:'stdio'}:{})};
  const journalPath=paths.join(journalRoot,`config-${adapter.id}.json`),lock=journalPath+'.lock';
  // Only an exact local backend object can reach the Windows candidate path.
  // Agent JSON/HTTP never supplies it; normal unsupported writes still stop.
  if(windowsBackend!==undefined)assertWindowsConfigurationBackend(windowsBackend,{configPath,journalRoot,target,clientId,entryName});
  const hooks={assertParent:expected=>assertParent(configPath,expected),saveJournal:value=>atomic(journalPath,JSON.stringify(value)),
    rememberOperation:(journal,operation)=>rememberOperation(journalRoot,journal,operation),rememberRecovery:(journal,operation,recovery)=>rememberRecovery(journalRoot,journal,operation,recovery)};
  const inspectOperation=journal=>{
    if(journal?.version!==3)return inspectJournalOperation(configPath,journal);
    if(!windowsBackend)fail('TZ_CONFIG_PRESERVATION_UNSUPPORTED','Windows新版配置记录尚待本机原生检查；原身份和设置保留，不改用其他系统的写入器。');
    return windowsBackend.inspect(journal,hooks);
  };
  const writeOperation=(before,text,journal,kind)=>windowsBackend?windowsBackend.write(before,text,journal,kind,hooks):writeConfiguration(configPath,before,text,journalRoot,journal,kind);
  const recoverOperation=(journal,decision)=>journal?.version===3?(windowsBackend?windowsBackend.recover(journal,decision,hooks):fail('TZ_CONFIG_PRESERVATION_UNSUPPORTED','Windows配置恢复检查尚未就绪；保留原操作，不重放。')):recoverJournalOperation(configPath,journalRoot,journal,decision);
  let lockFd;
  try{lockFd=fs.openSync(lock,'wx',0o600);}
  catch(e){
    if(e.code!=='EEXIST')throw e;
    await privacyCheck(lock,false);const st=fs.lstatSync(lock),old=JSON.parse(fs.readFileSync(lock,'utf8'));
    if(!st.isFile()||st.isSymbolicLink()||st.size>1000||old.clientId!==clientId||!Number.isSafeInteger(old.pid)||old.pid<1)fail('TZ_CONFIG_BUSY','原配置操作记录需要核实，未覆盖配置。');
    try{process.kill(old.pid,0);fail('TZ_CONFIG_BUSY','另一次配置操作仍在运行，请等待它收尾。');}catch(error){if(error.code!=='ESRCH')throw error;}
    const now=fs.lstatSync(lock);if(now.ino!==st.ino||now.dev!==st.dev)fail('TZ_CONFIG_BUSY','配置操作状态正在变化，请稍后再查。');
    fs.renameSync(lock,journalPath+'.interrupted-'+randomUUID()+'.json');
    lockFd=fs.openSync(lock,'wx',0o600);
  }
  fs.writeFileSync(lockFd,JSON.stringify({pid:process.pid,clientId}));
  try {
    let journal;try{fs.lstatSync(journalPath);await privacyCheck(journalPath,false);journal=JSON.parse(fs.readFileSync(journalPath,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
    if(journal&&(![1,2,3].includes(journal.version)||journal.target!==target||journal.configPath!==configPath||journal.entryName!==entryName||journal.clientId!==clientId||!['prepared','configured','rolled-back','needs-reconciliation'].includes(journal.state)))fail('TZ_CONFIG_JOURNAL','同舟原配置记录不匹配，未覆盖设置。');
    let original=readConfig(configPath);const keys=[...adapter.key,entryName];let current=nodeAt(document(original.text,adapter.format).value,keys);
    let operationInspection,operationError;
    try{operationInspection=await inspectOperation(journal);}catch(error){operationError=error;}
    const uncertain=!!operationError;
    if(action==='inspect')return {state:uncertain||journal?.state==='needs-reconciliation'?'needs-reconciliation':equal(current,entry)?'configured':current===undefined?'missing':'overwritten',target,configPath,entryName,recovery:'使用同一身份核对保留记录；结果未知时不重写。Agent 已运行时需要重新加载 MCP 或新开会话。'};
    const explicitRecovery=action==='rollback'||repair===true;
    if(uncertain){
      if(!explicitRecovery)throw operationError;
      journal=await recoverOperation(journal,action==='rollback'?'rollback':'repair');
      original=readConfig(configPath);current=nodeAt(document(original.text,adapter.format).value,keys);
    }
    if(operationInspection?.receipt)journal={...journal,operation:operationInspection.operation};
    if(operationInspection?.recovery){
      if(journal.state==='needs-reconciliation'&&!explicitRecovery)fail('TZ_CONFIG_PRESERVATION_UNKNOWN','恢复资料已保留；请明确选择回滚或修复后继续，不自动重配。');
      journal={...journal,recovery:operationInspection.recovery};
    }
    if(action==='rollback') {
      if(!journal)return {state:'unchanged',target,configPath,entryName};
      if(journal.recovery&&equal(current,journal.previous??undefined)){
        assertParent(configPath,journal.operation.parent);await inspectOperation(journal);
        if(!equal(nodeAt(document(readConfig(configPath).text,adapter.format).value,keys),journal.previous??undefined))fail('TZ_CONFIG_CHANGED','恢复核对期间同舟配置又被改动；保留新设置，不报告回滚完成。');
        atomic(journalPath,JSON.stringify({...journal,state:'rolled-back'}));return {state:'rolled-back',target,configPath,entryName,recovered:true};
      }
      if(!equal(current,journal.desired))fail('TZ_CONFIG_CHANGED','同舟配置已被其他程序改动，自动恢复已停止；不会覆盖新的设置。');
      const restored=editAgentConfiguration(original.text,adapter,entryName,journal.previous??undefined);
      const result=await writeOperation(original,restored.text,journal,'rollback');
      atomic(journalPath,JSON.stringify({...result,state:'rolled-back'}));return {state:'rolled-back',target,configPath,entryName};
    }
    if(current!==undefined&&!journal)fail('TZ_CONFIG_CONFLICT','发现同名配置但没有同舟管理记录；原项保留，请先核实冲突。');
    if(journal?.state==='prepared'&&equal(current,journal.desired)){
      // Crash/response-loss recovery checks the existing write, never creates identity.
      try{await verify();assertParent(configPath,original.parent);await inspectOperation(journal);if(!equal(nodeAt(document(readConfig(configPath).text,adapter.format).value,keys),entry))fail('TZ_CONFIG_CHANGED','检查期间同舟配置已变化，未覆盖新设置。');atomic(journalPath,JSON.stringify({...journal,state:'configured'}));return {state:'configured',target,configPath,entryName,recovered:true};}
      catch{assertParent(configPath,original.parent);await inspectOperation(journal);const latest=readConfig(configPath),owned=nodeAt(document(latest.text,adapter.format).value,keys);
        if(equal(owned,journal.desired)){const result=await writeOperation(latest,editAgentConfiguration(latest.text,adapter,entryName,journal.previous??undefined).text,journal,'rollback');atomic(journalPath,JSON.stringify({...result,state:'rolled-back'}));}
        else atomic(journalPath,JSON.stringify({...journal,state:'needs-reconciliation'}));
        fail('TZ_CONFIG_VERIFICATION_FAILED','中断后的配置检查未通过，原值已尝试恢复；原身份保留。');}
    }
    if(journal&&current!==undefined&&!equal(current,journal.desired)&&!(journal.state==='prepared'&&equal(current,journal.previous??undefined))&&!repair)fail('TZ_CONFIG_OVERWRITTEN','同舟配置被覆盖。现有连接身份仍保留；明确选择修复后只恢复这一项。');
    if(equal(current,entry)){await verify();assertParent(configPath,original.parent);await inspectOperation(journal);if(!equal(nodeAt(document(readConfig(configPath).text,adapter.format).value,keys),entry))fail('TZ_CONFIG_CHANGED','检查期间同舟配置已变化，未覆盖新设置。');if(journal?.state==='needs-reconciliation')atomic(journalPath,JSON.stringify({...journal,state:'configured'}));return {state:'configured',target,configPath,entryName,unchanged:true};}
    const edited=editAgentConfiguration(original.text,adapter,entryName,entry);
    const next={version:2,target,configPath,entryName,clientId,previous:edited.previous,desired:entry,state:'prepared'};
    const now=readConfig(configPath);
    if(now.text!==original.text||now.exists!==original.exists)fail('TZ_CONFIG_CHANGED','Agent 正在修改配置；未覆盖新设置，请稍后重试。');
    let written;
    try {
      written=await writeOperation(original,edited.text,next,'configure');await privacyCheck(journalPath,false);
      const actual=nodeAt(document(readConfig(configPath).text,adapter.format).value,keys);
      if(!equal(actual,entry))fail('TZ_CONFIG_CHANGED','写入后的同舟配置不一致。');
      await verify();assertParent(configPath,original.parent);await inspectOperation(written);if(!equal(nodeAt(document(readConfig(configPath).text,adapter.format).value,keys),entry))fail('TZ_CONFIG_CHANGED','检查期间同舟配置已变化，未覆盖新设置。');atomic(journalPath,JSON.stringify({...written,state:'configured'}));
    } catch(cause) {
      if(cause.preservationOperation)throw cause;
      if(!written)throw cause;
      // Never re-resolve a replacement parent for automatic rollback, even if
      // the new pathname happens to contain the old expected text.
      try{assertParent(configPath,original.parent);await inspectOperation(written);}
      catch{
        const operation={...written.operation,stage:'uncertain'};
        try{atomic(journalPath,JSON.stringify({...written,state:'needs-reconciliation',operation}));}catch{/* The persisted native operation still prevents a blind replay. */}
        throw preservationError('TZ_CONFIG_PRESERVATION_UNKNOWN','配置目录或原件保留资料已变化；写入结果需核对，不会对新路径自动恢复。',operation);
      }
      // Merge the old owned value into CURRENT settings, preserving intervening edits.
      const latest=readConfig(configPath),owned=nodeAt(document(latest.text,adapter.format).value,keys);
      if(equal(owned,entry)){
        assertParent(configPath,original.parent);
        const restored=!original.exists&&latest.text===edited.text?null:editAgentConfiguration(latest.text,adapter,entryName,edited.previous??undefined).text;
        const result=await writeOperation(latest,restored,written??next,'rollback');
        atomic(journalPath,JSON.stringify({...result,state:'rolled-back'}));
      }else atomic(journalPath,JSON.stringify({...written??next,state:'needs-reconciliation'}));
      throw Object.assign(Error('配置检查未完成；能确认的同舟改动已恢复，原连接身份保留。请检查服务或配置状态后继续。'),{diagnosticCode:'TZ_CONFIG_VERIFICATION_FAILED',cause});
    }
    return {state:'configured',target,configPath,entryName,reloadRequired:true};
  } finally {fs.closeSync(lockFd);fs.unlinkSync(lock);}
}
