import {it, expect, vi} from "vitest";
import {mkdtemp} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {Engine} from "../apps/server/src/engine.js";
import {MockRuntime} from "../apps/worker/src/mock.js";
import {refreshNativeProtection} from "../apps/server/src/native-protection.js";

async function fixture() {
  const engine=new Engine(await mkdtemp(join(tmpdir(),"relay-native-protection-")),()=>new MockRuntime(),true);
  engine.simulated=false;
  const connection:any={id:"protected-local",agent:"qoder-cn",deviceId:"local-mac",ownerId:"local-owner",health:"ready",releaseState:"ready",realTaskVerified:true,configVersion:4,name:"自选昵称",defaultModel:"qfmodel",projectIds:["shared"]};
  engine.store.put("agent_connection",connection);
  engine.store.put("product_inspection",{id:"qoder-cn",executable:true,realTaskVerified:true,isolation:{runtime:"verified",evidence:{kind:"local-offline-policy",digest:"history"}}});
  return {engine,connection};
}
it("保护未变化：重启不改登录偏好、连接或验收状态，不启动模型",async()=>{
  const {engine,connection}=await fixture();
  try {const check=vi.fn(async()=>true);expect(await refreshNativeProtection(engine,check)).toEqual([]);expect(engine.store.get("agent_connection",connection.id)).toEqual(connection);expect(check).toHaveBeenCalledOnce();expect(engine.store.all("run")).toHaveLength(0);}finally{await engine.shutdown();}
});
it.each(["qoder-cn","zcode"])("%s保护已变化：准确关闭绿标，旧历史保留，旧授权不复活",async agent=>{
  const {engine,connection}=await fixture();
  try {
    engine.store.put("agent_connection",{...connection,agent});
    const history={id:"history",state:"succeeded",simulated:false,connectionId:connection.id};engine.store.put("run",history);
    engine.store.put("execution_request",{id:"pending",connectionId:connection.id,state:"pending"});
    engine.store.put("work_goal",{id:"goal",state:"paused",developer:{connectionId:connection.id}});engine.store.put("goal_grant",{id:"grant",goalId:"goal",ownerId:"local-owner"});
    expect(await refreshNativeProtection(engine,async()=>false)).toEqual([agent]);
    const after:any=engine.store.get("agent_connection",connection.id);
    expect(after).toMatchObject({health:"unchecked",releaseState:"verification_only",configVersion:5,name:connection.name,defaultModel:connection.defaultModel,projectIds:connection.projectIds});
    expect(engine.store.get("run",history.id)).toEqual(history);expect(engine.store.get<any>("execution_request","pending").state).toBe("expired");expect(engine.store.get<any>("goal_grant","grant").revokedAt).toBeTruthy();
    expect(await refreshNativeProtection(engine,async()=>false)).toEqual([]);expect(engine.store.get<any>("agent_connection",connection.id).configVersion).toBe(5);
  }finally{await engine.shutdown();}
});
it("远程设备不借用主机证明，模拟环境不检查本机；读取错误保持待检查",async()=>{
  const {engine,connection}=await fixture();
  try {
    const check=vi.fn(async()=>true);engine.simulated=true;await refreshNativeProtection(engine,check);expect(check).not.toHaveBeenCalled();engine.simulated=false;
    engine.store.put("agent_connection",{...connection,deviceId:"windows-device",deviceLocalConnectionId:"local-device-binding"});await refreshNativeProtection(engine,check);expect(check).not.toHaveBeenCalled();
    engine.store.put("agent_connection",connection);expect(await refreshNativeProtection(engine,async()=>{throw Error("local secret path");})).toEqual(["qoder-cn"]);
    expect(JSON.stringify(engine.store.get("agent_connection",connection.id))).not.toContain("local secret path");
  }finally{await engine.shutdown();}
});
