import {createInterface} from 'node:readline/promises';
import {join} from 'node:path';
import {LocalWorkspaceStore} from '../apps/worker/src/local-workspace.js';
import {DeviceClient} from '../apps/worker/src/device-client.js';
import type {DeviceCredential} from '../apps/worker/src/device-client.js';
import {chooseLocalWorkspaceDirectory} from './local-workspace-dialog.js';

export const localWorkspaceRevisionProtocol=1;
export const localWorkspaceUsage='本机工作副本：npm run device -- workspace list | register | choose | receive | share <bindingId> | copy <bindingId> | inspect <copyId> | propose <copyId> | writeback [copyId] | recover <copyId> | discard <copyId>。receive取回已采纳人工文稿；writeback可在本机选择副本。register手动输入；仅choose会弹出目录选择器。';
/** This CLI is deliberately local/TTY only. No cloud payload can select or write an absolute path. */
export async function runLocalWorkspaceCli(directory:string,credential:DeviceCredential,args:string[]){
 const [command,id]=args;
 if(!command||!['list','register','choose','receive','share','copy','inspect','propose','writeback','recover','discard'].includes(command)){console.log(localWorkspaceUsage);return;}
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('工作副本操作须由本人在本机终端交互完成');
 if(command==='writeback'?![1,2].includes(args.length):['list','register','choose','receive'].includes(command)?args.length!==1:args.length!==2)throw Error('工作副本命令参数不符合要求');
 const privateRoot=join(directory,'local-workspaces');
 const store=command==='register'||command==='choose'?new LocalWorkspaceStore(privateRoot,{...(await new DeviceClient(credential.origin,credential).identity()),deviceId:credential.deviceId}):LocalWorkspaceStore.openExisting(privateRoot,credential.deviceId);
 const client=new DeviceClient(credential.origin,credential);
 const rl=createInterface({input:process.stdin,output:process.stdout});
 const select=async<T>(items:T[],label:(value:T)=>string,prompt:string)=>{
  if(!items.length){console.log('没有符合条件的项目；未创建副本或修改原件。');return;}
  items.forEach((item,index)=>console.log(`${index+1}. ${label(item)}`));
  const value=(await rl.question(prompt+'（输入编号，留空取消）：')).trim();if(!value)return;
  if(!/^[1-9][0-9]*$/.test(value)||Number(value)>items.length)throw Error('所选编号无效；未自动选择其他项目');
  return items[Number(value)-1]!;
 };
 const writeback=async(copyId:string)=>{
  const copy=store.publicCopy(copyId);if(!['ready','proposed','applied'].includes(copy.state))throw Error('工作副本存在非终态或冲突，须先核实或恢复');
  if(copy.state==='applied'){console.log('该工作副本已有写回回执；重复命令未再次写入。');return;}
  const proposal=store.propose(copyId),execution=store.execution(copyId),revision=store.revision(copyId);
  console.log(`写回成果：${proposal.proposalHash}`);if(revision)console.log(`人工文稿固定版本：${revision.versionId}；不是AI运行。`);
  for(const diff of store.diff(copyId))console.log(diff.patch);
  if((await rl.question('核对以上差异后输入“确认写回原目录”，其他输入退出：')).trim()!=='确认写回原目录')return;
  let adoption,currentRevision;
  try{
   adoption=execution?await client.adoption(execution.runId):undefined;
   currentRevision=revision?await client.workspaceRevision(revision.bindingId,revision.taskId,revision.versionId):undefined;
  }catch{throw Error('工作副本未取得当前准确已采纳版本；请核对网页采纳及连接，不会写回原件');}
  try{console.log(JSON.stringify(store.confirmWriteback({copyId,proposalHash:proposal.proposalHash,ownerId:copy.ownerId,confirmation:'WRITE_BACK',...(adoption?{adoption}:{}),...(currentRevision?{revision:currentRevision}:{})}),null,2));}
  finally{
   try{for(const location of store.recoveryLocations(copyId))console.log(`本机恢复副本（可能仍接收其他编辑器的未关闭保存，请保留）：${location.directory}`);}
   catch{console.log('原目录或父目录身份已经改变，恢复资料仍保留；请保留被移动的旧目录，不要在新目录重复写回。');}
  }
 };
 const upload=async(bindingId:string)=>{
  const binding=store.publicBinding(bindingId);console.log(`选定正文仅上传至已配对服务 ${credential.origin}；文件白名单：${binding.files.map(file=>file.path).join('、')}`);
  if((await rl.question('本人明确同意上传以上选定文件正文，输入“确认上传选定正文”：')).trim()!=='确认上传选定正文'){console.log('仅保留本机登记，正文未上传。');return;}
  const identity=await client.identity();if(identity.ownerId!==binding.ownerId)throw Error('工作副本当前设备所有者与本机登记不一致');
  const selected=store.registrationSnapshot(bindingId),reply=await client.registerWorkspace({binding:selected.binding,snapshot:selected.snapshot});console.log(JSON.stringify(reply,null,2));
 };
 try{
  if(command==='list'){console.log(JSON.stringify({bindings:store.list(),copies:store.listCopies()},null,2));return;}
  if(command==='share'){await upload(id!);return;}
  if(command==='receive'){
   console.log('取回当前已采纳的人工文稿，只准备独立副本；不会调用AI。原件写回仍须另行确认。');
   const binding=await select(store.list(),value=>value.files.map(file=>file.path).join('、'),'选择本机已登记目录');if(!binding)return;
   const choice=await select(await client.workspaceRevisions(binding.bindingId),value=>`${value.title} · ${value.documentPath} · 版本 ${value.versionId}`,'选择已采纳文稿');if(!choice)return;
   const revision=await client.workspaceRevision(binding.bindingId,choice.taskId,choice.versionId);
   if(revision.versionHash!==choice.versionHash)throw Error('所选文稿版本已变化，请重新取回');
   console.log(`将文稿版本 ${revision.versionId} 放入 ${revision.documentPath} 的独立副本，不写原件。`);
   if((await rl.question('本人确认取回选定成果，输入“确认取回到副本”：')).trim()!=='确认取回到副本')return;
   const copy=store.receiveRevision(revision,binding.ownerId);console.log(`工作副本：${copy.copyId}；状态：${copy.state}`);
   if(['ready','proposed','applied'].includes(copy.state))await writeback(copy.copyId);
   else console.log('同一成果已有未完成或已恢复的副本，保留原结果；请核实或恢复，不重复创建。');
   return;
  }
  if(command==='register'||command==='choose'){
   console.log('选择原目录与独立工作副本根；原目录不会在准备或运行时被改写。仅下列明确文件进入任务。');
   const originalDirectory=command==='choose'?chooseLocalWorkspaceDirectory():(await rl.question('原目录绝对路径：')).trim();
   const copyRoot=command==='choose'?chooseLocalWorkspaceDirectory():(await rl.question('工作副本根绝对路径（已存在、与原目录分开）：')).trim();
   const files:{path:string;writable:boolean}[]=[];
   for(let index=0;index<30;index++){
    const path=(await rl.question('相对文件路径（中文和空格可用；留空完成）：')).trim();if(!path)break;
    const writable=(await rl.question('允许AI修改这个文件？输入“允许”，其他输入为只读：')).trim()==='允许';files.push({path,writable});
   }
   if((await rl.question('确认本人拥有该原目录并授权建立本机白名单登记，输入“确认登记”：')).trim()!=='确认登记')return;
   const binding=store.register({originalDirectory,copyRoot,files});console.log(JSON.stringify(binding,null,2));await upload(binding.bindingId);return;
  }
  if(command==='copy'){console.log(JSON.stringify(store.createCopy(id!),null,2));return;}
  if(command==='inspect'){console.log(JSON.stringify({copy:store.publicCopy(id!),execution:store.execution(id!)},null,2));return;}
  if(command==='propose'){console.log(JSON.stringify(store.propose(id!),null,2));for(const diff of store.diff(id!))console.log(diff.patch);return;}
  if(command==='writeback'){
   const copyId=id??(await select(store.listCopies().filter(copy=>['ready','proposed'].includes(copy.state)),copy=>`${copy.files.map(file=>file.path).join('、')} · ${copy.copyId}`,'选择本机待写回副本'))?.copyId;
   if(copyId)await writeback(copyId);return;
  }
  if(command==='discard'){
   console.log('放弃只解除这个副本的后续执行／写回许可；副本文件保留，原件不会改动。状态未知或运行中的任务须先核实停止。');
   if((await rl.question('本人确认保留文件并放弃此副本，输入“确认放弃副本”：')).trim()!=='确认放弃副本')return;
   const copy=store.publicCopy(id!),execution=store.execution(id!),run=execution?await client.runStatus(execution.runId):undefined;
   console.log(JSON.stringify(store.discard({copyId:id!,ownerId:copy.ownerId,confirmation:'DISCARD_COPY',...(run?{run}:{})}),null,2));return;
  }
  console.log('恢复会按持久化备份还原本次写回前的原值；遇到新的外部修改会停止。');
  if((await rl.question('本人确认恢复该工作副本，输入“确认恢复”：')).trim()==='确认恢复')console.log(JSON.stringify(store.recover(id!),null,2));
 }finally{rl.close();}
}
