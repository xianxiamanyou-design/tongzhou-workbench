import {z} from 'zod';
import type {Connections} from './connections.js';
import type {AgentConnection} from '../../../packages/contracts/src/index.js';
import {refreshZCodeCatalog} from '../../worker/src/zcode-usage.js';

const entry=z.object({agent:z.enum(['codex','hermes','qoder-cn','zcode','model-api']),name:z.string().trim().min(1).max(80),model:z.string().max(150).optional()}).strict();
const recipe=z.object({format:z.literal('relay-connection-preferences'),version:z.literal(1),connections:z.array(entry).max(50)}).strict();
const guides:Record<string,string>={
 codex:'在本机安装并登录 Codex，再检查连接；平台按需启动独立任务，不需要保持原聊天窗口打开。',
 hermes:'在本机准备 Hermes 运行环境及其供应商登录，再检查连接；桌面应用登录不一定等于该运行环境已登录。',
 'qoder-cn':'使用平台支持的 CN CLI 和专用登录目录。已有本机登录无需重做；首次安装或版本不兼容时进入 Qoder 接入准备。不要复制别人的认证目录。',
 zcode:'平台按需启动已核验的独立 Host。桌面版登录与独立 Host 登录分开；新 Mac 的 Host 部署尚需准备，不能仅复制连接记录就使用。',
 'model-api':'通过“添加模型 API”填写自己的服务商地址和 Key。已保存的 Key 在本机加密保留；迁移后须重新填写，不放入偏好包。',
};
export class ConnectionSetup {
 private pending=new Map<string,Promise<unknown>>();
 private last=new Map<string,number>();
 constructor(private connections:Connections){}
 list(actor:string){
  return {automaticModelCalls:false,connections:this.connections.list(actor).map(c=>this.connections.get(c.id,actor)).filter(c=>!(c as any).removal).map(c=>{
   const remote=!!c.deviceLocalConnectionId,windowsNative=this.connections.engine.hostPlatform==='win32'&&!remote&&c.agent!=='model-api',gated=!remote&&['qoder-cn','zcode'].includes(c.agent)&&c.releaseState!=='ready';
   return {id:c.id,name:c.name??c.agent,agent:c.agent,model:c.defaultModel,checkedAt:c.checkedAt,
    status:c.state!=='enabled'?'disabled':windowsNative||gated?'verification_required':c.health==='ready'?'checked':'needs_check',
    guide:windowsNative?'Windows 请从“添加连接”创建设备连接并完成检查与真机验收；旧 Mac 记录只保留历史。':remote?'在所属设备依次运行 device -- check、authorize、execute。网页只管理昵称与共享项目；不借用服务器主机登录。':guides[c.agent]??'当前产品没有已实现的自助连接流程。',
    canCheck:!windowsNative&&!remote&&c.state==='enabled'&&(c.agent==='model-api'||actor==='local-owner'),
    note:windowsNative?'旧主机连接不能代替 Windows 设备验收；历史记录保留。':c.state!=='enabled'?'已停用或归档，不会自动启用。':gated?'配置已保留；需检查当前环境和验收证据，不代表必须重新登录。':c.health==='ready'?'这是最近检查结果，不保证此刻网络和套餐可用。':'先检查连接；仅在明确认证失效时重新登录。'};
  })};
 }
 async check(id:string,actor:string){
  const c=this.connections.get(id,actor);
  if(c.deviceLocalConnectionId)throw Error('请在连接所属设备检查，不会刷新服务器主机目录');
  if(this.connections.engine.hostPlatform==='win32')this.connections.engine.assertNativeHostConnection(c);
  if((c as any).removal||c.state!=='enabled')throw Error('请先恢复并启用连接');
  if(c.agent!=='model-api'&&actor!=='local-owner')throw Object.assign(Error('本机原生登录只能由主机所有者检查'),{statusCode:403});
  const key=actor+':'+id;
  if(this.pending.has(key))return this.pending.get(key);
  if(this.connections.engine.store.all<any>('run').some(r=>['queued','running','waiting_approval','stopping','unknown'].includes(r.state)))throw Error('有执行或待核实运行，请先处理后再检查');
  if(Date.now()-(this.last.get(key)??0)<30000)throw Error('请等待30秒再检查；不会自动重复检查');
  this.last.set(key,Date.now());
  const promise=(async()=>{
   try {
    // Online catalog refresh is advisory. Its network failure must not skip
    // the mandatory independent-session, model and execution-protection check.
    // No cached green status is accepted in place of connections.check().
    let catalogRefreshed:boolean|undefined;
    if(c.agent==='zcode'&&!this.connections.engine.simulated){
     try{await refreshZCodeCatalog(this.connections.engine.root);catalogRefreshed=true;}
     catch{catalogRefreshed=false;}
    }
    await this.connections.check(id,actor);const ok=this.connections.get(id,actor).health==='ready';
    return {ok,...(catalogRefreshed!==undefined?{catalogRefreshed}:{}),message:ok?
     catalogRefreshed===false?'在线目录刷新失败；已按 Host 现有目录完成独立会话和执行保护检查。在线目录未更新，未发送任务正文。':'检查完成；没有发送任务正文。':
     '检查已结束，但连接未就绪；请打开连接查看诊断。没有发送任务正文。',...this.list(actor)};
   }
   catch {return {ok:false,message:'检查未通过。配置仍保留，请打开该连接查看安装、登录和权限检查详情；未发送任务正文。',...this.list(actor)};}
   finally {this.pending.delete(key);}
  })();
  this.pending.set(key,promise);return promise;
 }
 export(actor:string){
  // Explicit allowlist: no endpoint, key reference, owner ID, device path,
  // project grant, release flag, capabilities, session or executable command.
  return recipe.parse({format:'relay-connection-preferences',version:1,connections:this.connections.list(actor)
   .filter(c=>!(c as any).removal&&Object.hasOwn(guides,c.agent)).map(c=>({agent:c.agent,name:c.name??c.agent,model:c.defaultModel}))});
 }
 preview(actor:string,raw:unknown){
  const data=recipe.parse(raw),existing=this.list(actor).connections;
  return {connections:data.connections.map(c=>({...c,guide:guides[c.agent],matches:existing.filter(e=>e.agent===c.agent).map(e=>({id:e.id,name:e.name}))})),
   notice:'只迁移昵称和模型偏好，不含项目数据、地址、密钥、登录或执行授权；同产品多连接请明确选择，不自动绑定。'};
 }
 async apply(actor:string,raw:unknown){
  const data=z.object({connectionId:z.string().max(150),preference:entry}).strict().parse(raw);
  const c=this.connections.get(data.connectionId,actor);
  if((c as any).removal||c.agent!==data.preference.agent)throw Error('目标连接不匹配');
  if(data.preference.model&&!c.models?.some(m=>m.id===data.preference.model))throw Error('当前模型目录不包含此模型；请先检查连接或手动选择，不自动替换');
  await this.connections.update(c.id,actor,{name:data.preference.name,...(data.preference.model?{defaultModel:data.preference.model}:{})});
  return this.list(actor);
 }
}
