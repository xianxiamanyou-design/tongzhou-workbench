import type {Engine} from './engine.js';
import type {Task,AgentConnection,Run} from '../../../packages/contracts/src/index.js';
import {Devices} from './devices.js';
import {DeviceExecution} from './device-execution.js';
import {DeviceDispatch} from './device-dispatch.js';
import {assertDeviceDocumentAccess} from './device-access.js';
import type {LocalWorkspaces} from './local-workspaces.js';

/** Installs the existing Engine's remote path. Each step still starts through
 * Collab.confirmRequest, with either the individual owner's confirmation or
 * the exact bounded Goal grant checked by the scheduler and device. */
export function createDeviceCoordinator(engine:Engine,devices:Devices,workspaces?:LocalWorkspaces){
 const validate=(task:Task,c:AgentConnection)=>{
  assertDeviceDocumentAccess(c,task);
  workspaces?.assertTask(task,c);
  const device=devices.list(c.ownerId).find(d=>d.id===c.deviceId);
  if(!device?.online||device.state!=='active')throw Error('所属设备离线，请先启动设备端');
 };
 const authorize=(run:Run)=>{
  const current=engine.store.get<Run>('run',run.id),task=engine.store.get<Task>('task',current.taskId),c=engine.store.get<AgentConnection>('agent_connection',current.connectionId!);
  validate(task,c);assertDeviceDocumentAccess(c,task,current.requestedModel,current.requestedEffort);
  if(c.configVersion!==current.connectionConfigVersion||engine.publishAllowed?.(current)!==true)throw Error('项目或执行许可已失效');
 };
 const broker=new DeviceExecution(engine.store,devices,{authorize,lost:()=>{/* Runtime observes lease state and settles without relaunching. */}});
 const dispatch=new DeviceDispatch(devices,broker);
 engine.deviceExecution={validate,prepare:async run=>authorize(run),runtime:(run,files)=>dispatch.attach(run.id,engine.store.get<AgentConnection>('agent_connection',run.connectionId!).deviceId!,files)};
 const changed=()=>broker.sweep();engine.bus.on('authorization-changed',changed);
 return {dispatch,close:()=>{engine.bus.off('authorization-changed',changed);dispatch.close();engine.deviceExecution=undefined;}};
}
