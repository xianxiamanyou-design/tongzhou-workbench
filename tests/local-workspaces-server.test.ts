import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile, rename, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createMockHostEngine } from "./mock-host-engine.js";
import { Engine } from "../apps/server/src/engine.js";
import { Connections } from "../apps/server/src/connections.js";
import { configureRuntimeIntegration } from "../apps/server/src/runtime-integration.js";
import { createApp } from "../apps/server/src/app.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { fileHash, hash } from "../apps/server/src/files.js";
import { localServiceProfile } from "../apps/server/src/service-profile.js";
import { LocalWorkspaceStore } from "../apps/worker/src/local-workspace.js";
import { DeviceClient } from "../apps/worker/src/device-client.js";
import { deviceTaskHash } from "../packages/contracts/src/device-task.js";
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { HocuspocusProvider,HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const reportRoot = resolve(
  ".local/validation-c58-20261016/local-workspaces-http",
  `${Date.now()}-${process.pid}`,
);
const cleanups: (() => Promise<void>)[] = [];
const passed: string[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
type Person = {
  user: { id: string; username: string };
  token: string;
  csrf: string;
};
type Device = { id: string; token: string; owner: Person };
async function waitFor(check: () => boolean) {
  const until = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > until) throw Error("合成设备运行等待超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
async function record(name: string) {
  passed.push(name);
  await writeFile(
    join(reportRoot, "report.json"),
    JSON.stringify(
      {
        simulatedOnly: true,
        modelCalls: 0,
        platform: process.platform,
        node: process.version,
        passed,
        temporarySyntheticDataRemovedAfterTest: true,
      },
      null,
      2,
    ),
  );
}
async function fixture(nativeAdmission = false) {
  await mkdir(reportRoot, { recursive: true, mode: 0o700 });
  // This fixture must be outside the real repository: a nested original would
  // legitimately become a worktree of the host repo rather than a non-Git copy.
  const area = await mkdtemp(join(await realpath(tmpdir()), "同舟 C58 HTTP-"));
  let hostIdentityReads = 0;
  const engine = nativeAdmission ? new Engine(join(area, "source"), () => { throw Error("禁止借用服务主机运行 Agent"); }, false) : createMockHostEngine(join(area, "source")),
    auth = new Auth(engine.store),
    owner: Person = auth.bootstrap(
      auth.prepareBootstrap()!,
      "合成目录所有者",
      "synthetic-password",
    );
  const otherUser = auth.registerInvited(
      "合成其他所有者",
      "synthetic-password",
    ),
    other: Person = { user: otherUser, ...auth.createSession(otherUser.id) },
    collab = new Collab(engine, auth),
    project = collab.createProject(owner.user.id, {
      name: "设备目录API合成验收",
    });
  const profile = localServiceProfile(0),
    app = await createApp(engine, 0, undefined, undefined, profile);
  if (nativeAdmission) configureRuntimeIntegration(engine, new Connections(engine, collab), {
    identityReader: async () => { hostIdentityReads++; throw Error("禁止读取服务主机 Agent 身份或凭据"); },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as { port: number }).port,
    origin = `http://127.0.0.1:${port}`;
  (profile.hosts as Set<string>).add(`127.0.0.1:${port}`);
  (profile.origins as Set<string>).add(origin);
  cleanups.push(async () => {
    await app.close();
    await engine.shutdown();
    await rm(area, { recursive: true, force: true });
  });
  async function browser(path: string, body?: unknown, person = owner) {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        origin,
        cookie: `relay_session=${person.token}`,
        "x-relay-csrf": person.csrf,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() };
  }
  async function machine(
    path: string,
    token?: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() };
  }
  async function pair(person = owner): Promise<Device> {
    const pairing = await browser("/api/devices/pairings", {}, person);
    expect(pairing.status).toBe(200);
    const token = randomBytes(32).toString("hex"),
      claim = await machine("/executor/v1/claim", undefined, {
        pairingToken: pairing.value.pairingToken,
        deviceToken: token,
        name: "合成设备",
        platform: "darwin",
        arch: "arm64",
        clientVersion: "0.1.0",
        protocolVersion: 1,
      });
    expect(claim.status).toBe(200);
    expect(
      (await machine(`/executor/v1/devices/${claim.value.deviceId}`, token))
        .status,
    ).toBe(401);
    expect(
      (
        await browser(
          `/api/devices/${claim.value.deviceId}/approve`,
          { code: claim.value.confirmationCode },
          person,
        )
      ).status,
    ).toBe(200);
    return { id: claim.value.deviceId, token, owner: person };
  }
  async function local(device: Device) {
    const base = join(area, `local-${randomUUID()}`),
      original = join(base, "本人原目录 中文"),
      copies = join(base, "副本根"),
      privateRoot = join(base, "私有登记");
    for (const directory of [original, copies, privateRoot])
      await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(original, "稿件.md"), "本机合成原稿\n");
    await writeFile(join(original, "资料.txt"), "已选择只读资料\n");
    await writeFile(join(original, "未选择.txt"), "不应上传的未选择内容\n");
    const store = new LocalWorkspaceStore(privateRoot, {
        ownerId: device.owner.user.id,
        deviceId: device.id,
      }),
      binding = store.register({
        originalDirectory: original,
        copyRoot: copies,
        files: [
          { path: "稿件.md", writable: true },
          { path: "资料.txt", writable: false },
        ],
      }),
      packet = store.registrationSnapshot(binding.bindingId),
      body = { binding: packet.binding, snapshot: packet.snapshot };
    return { store, binding, packet, body, original, copies, privateRoot };
  }
  async function connection(device: Device) {
    const response = await machine(
      `/executor/v1/devices/${device.id}/connections`,
      device.token,
      {
        localConnectionId: randomUUID(),
        agent: "codex",
        name: "合成已登记Codex",
      },
    );
    expect(response.status).toBe(200);
    return response.value.connectionId as string;
  }
  async function ready(device: Device, connectionId: string) {
    expect(
      (
        await browser(
          `/api/connections/${connectionId}/update`,
          { projectIds: [project.id] },
          device.owner,
        )
      ).status,
    ).toBe(200);
    const c = engine.store.get<any>("agent_connection", connectionId),
      challenge = await machine(
        `/executor/v1/devices/${device.id}/inspections`,
        device.token,
        { connectionId, configVersion: c.configVersion },
      );
    expect(challenge.status).toBe(200);
    const policyFingerprint = "a".repeat(64);
    expect(
      (
        await machine(
          `/executor/v1/devices/${device.id}/inspection-reports`,
          device.token,
          {
            connectionId,
            inspectionId: challenge.value.inspectionId,
            configVersion: c.configVersion,
            version: "synthetic-v1",
            adapterVersion: "synthetic",
            policyFingerprint,
            checks: {
              installed: true,
              authenticated: true,
              protocol: true,
              controlledTools: true,
              stop: false,
              reconcile: false,
            },
            models: [{ id: "fixture-model", name: "合成模拟模型" }],
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await machine(
          `/executor/v1/devices/${device.id}/connection-grants`,
          device.token,
          {
            connectionId,
            configVersion: c.configVersion,
            approvalId: randomUUID(),
            policyFingerprint,
            model: "fixture-model",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await machine(
          `/executor/v1/devices/${device.id}/heartbeat`,
          device.token,
          { sequence: 1 },
        )
      ).status,
    ).toBe(200);
  }
  function task(connectionId?: string) {
    return engine.createTask(
      {
        title: "独立文稿绑定测试",
        goal: "仅验证选定本机文件",
        criteria: "不写回原目录",
        kind: "document",
        developer: "codex",
        reviewer: "hermes",
        ...(connectionId ? { developerConnectionId: connectionId } : {}),
      },
      project.id,
      owner.user.id,
    );
  }
  return {
    area,
    engine,
    auth,
    collab,
    owner,
    other,
    project,
    origin,
    browser,
    machine,
    pair,
    local,
    connection,
    ready,
    task,
    get hostIdentityReads() { return hostIdentityReads; },
  };
}

async function manualFixture(){
  const f=await fixture(),device=await f.pair(),selected=await f.local(device),connection=await f.connection(device),task=f.task(connection);
  const client=new DeviceClient(f.origin,{version:1,origin:f.origin,deviceId:device.id,deviceToken:device.token});
  await client.registerWorkspace(selected.body);
  const bound=await f.browser(`/api/tasks/${task.id}/local-workspace`,{bindingId:selected.binding.bindingId,documentPath:'稿件.md'});expect(bound.status).toBe(200);
  const save=async(content='共同编辑后的固定文稿\n',parentId=bound.value.versionId)=>{
    const version=await f.browser(`/api/tasks/${task.id}/manual-version`,{content,parentId});expect(version.status).toBe(200);expect(version.value.runId).toBeUndefined();
    const prior=f.engine.store.get<any>('task',task.id).adoptedVersionId??null;
    expect((await f.browser(`/api/tasks/${task.id}/adopt`,{versionId:version.value.id,expectedAdoptedVersionId:prior})).status).toBe(200);return version.value;
  };
  const path=(versionId:string)=>`/executor/v1/devices/${device.id}/workspaces/${selected.binding.bindingId}/revisions/${task.id}/${versionId}`;
  return {...f,createTask:f.task,device,selected,client,task,bound,save,path};
}

describe('已采纳人工文稿到本机副本的真实HTTP闭环（零模型）',()=>{
  it.skipIf(process.platform!=='darwin')('真实本机PTY取回后取消写回，重开另一交互再确认写回，使用同一真实HTTP服务',async()=>{
    const f=await manualFixture(),version=await f.save('通过真实本机交互取回的人工稿\n'),local=join(f.area,'CLI 本机状态');await mkdir(local,{mode:0o700});
    const privateRoot=join(local,'local-workspaces');await rename(f.selected.privateRoot,privateRoot);
    const inputFile=join(f.area,'synthetic-cli-input.json'),runner=join(f.area,'synthetic-cli-runner.mjs');
    await writeFile(inputFile,JSON.stringify({directory:local,credential:{version:1,origin:f.origin,deviceId:f.device.id,deviceToken:f.device.token}}),{mode:0o600});
    await writeFile(runner,`import{readFileSync}from'node:fs';import{runLocalWorkspaceCli}from${JSON.stringify(pathToFileURL(resolve('scripts/local-workspace.ts')).href)};const x=JSON.parse(readFileSync(process.argv[2],'utf8'));await runLocalWorkspaceCli(x.directory,x.credential,[process.argv[3]]);`,{mode:0o600});
    const python=String.raw`
import json,os,pty,select,signal,sys,time
data=json.load(sys.stdin);pid,fd=pty.fork()
if pid==0: os.execv(data['node'],[data['node'],'--import','tsx',data['runner'],data['input'],data['action']])
text='';answered=0;deadline=time.monotonic()+15;status=None
while time.monotonic()<deadline:
 ready,_,_=select.select([fd],[],[],0.1)
 if ready:
  try: part=os.read(fd,65536)
  except OSError: part=b''
  if not part: break
  text+=part.decode('utf-8',errors='replace')
  if len(text)>512*1024: break
  if answered<len(data['answers']) and data['answers'][answered][0] in text:
   os.write(fd,(data['answers'][answered][1]+'\n').encode());answered+=1
 got,observed=os.waitpid(pid,os.WNOHANG)
 if got: status=observed;break
if status is None:
 while time.monotonic()<deadline:
  got,observed=os.waitpid(pid,os.WNOHANG)
  if got: status=observed;break
  time.sleep(0.02)
 if status is None:
  os.kill(pid,signal.SIGTERM);_,status=os.waitpid(pid,0)
os.close(fd)
print(json.dumps({'exitCode':os.waitstatus_to_exitcode(status),'answered':answered,'expected':len(data['answers']),'applied':'"state": "applied"' in text,'transcript':text},ensure_ascii=False))
`;
    const interact=async(action:string,answers:[string,string][])=>{
      const child=spawn('/usr/bin/python3',['-c',python],{cwd:resolve('.'),stdio:['pipe','pipe','pipe']});let stdout='',stderr='';
      child.stdout.on('data',bytes=>stdout+=bytes.toString());child.stderr.on('data',bytes=>stderr+=bytes.toString());
      const closed=new Promise<void>((ok,no)=>{child.once('error',no);child.once('close',(code,signal)=>code===0&&!signal?ok():no(Error(`合成本机PTY监督未正常结束:${code}/${signal};${stderr}`)));});
      child.stdin.end(JSON.stringify({node:process.execPath,runner,input:inputFile,action,answers}));await closed;
      const result=JSON.parse(stdout);expect(result.exitCode,result.transcript).toBe(0);expect(result.answered).toBe(answers.length);return result;
    };
    await interact('receive',[
      ['选择本机已登记目录（输入编号，留空取消）：','1'],['选择已采纳文稿（输入编号，留空取消）：','1'],
      ['本人确认取回选定成果，输入“确认取回到副本”：','确认取回到副本'],['核对以上差异后输入“确认写回原目录”，其他输入退出：',''],
    ]);
    expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe('本机合成原稿\n');
    const reopened=LocalWorkspaceStore.openExisting(privateRoot,f.device.id),copy=reopened.listCopies()[0];expect(copy.state).toBe('proposed');expect(reopened.revision(copy.copyId)?.versionId).toBe(version.id);
    const done=await interact('writeback',[
      ['选择本机待写回副本（输入编号，留空取消）：','1'],['核对以上差异后输入“确认写回原目录”，其他输入退出：','确认写回原目录'],
    ]);
    expect(done.applied).toBe(true);expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe(version.files[0].content);
    expect(reopened.publicCopy(copy.copyId).state).toBe('applied');expect(f.engine.store.all('run')).toHaveLength(0);await record('manual-real-http-pty-pull-cancel-reopen-confirm-no-model');
  });
  it('三账号权限、两人真实共同编辑后固定采纳、设备取回、差异与本人写回，不生成AI运行',async()=>{
    const f=await manualFixture();
    const thirdUser=f.auth.registerInvited('合成旁观者','synthetic-password'),third={user:thirdUser,...f.auth.createSession(thirdUser.id)};
    f.engine.store.put('project',{...f.project,visibility:'shared'});
    const membership=f.engine.store.put('membership',{id:randomUUID(),projectId:f.project.id,userId:f.other.user.id,joinedVia:'social'});
    f.engine.store.put('work_access',{id:`work-access:${f.project.id}`,projectId:f.project.id,revision:1,writers:[{userId:membership.userId,membershipId:membership.id}],updatedAt:new Date().toISOString()});
    const connect=async(person:Person)=>{
      const ticket=await f.browser(`/api/tasks/${f.task.id}/shared-draft/ticket`,{},person);expect(ticket.status).toBe(200);
      const doc=new Y.Doc();class BrowserSocket extends WebSocket {constructor(url:string){super(url,{headers:{origin:f.origin,cookie:`relay_session=${person.token}`}});}}
      const socket=new HocuspocusProviderWebsocket({url:f.origin.replace('http:','ws:')+'/api/shared-drafts/ws',WebSocketPolyfill:BrowserSocket,autoConnect:false,maxAttempts:1});
      const provider=new HocuspocusProvider({document:doc,name:ticket.value.documentName,token:ticket.value.token,websocketProvider:socket,
        onAuthenticationFailed:()=>socket.disconnect(),onDisconnect:()=>socket.disconnect(),onClose:()=>socket.disconnect()});
      cleanups.push(async()=>{socket.disconnect();provider.destroy();socket.destroy();doc.destroy();});
      provider.attach();await socket.connect();await waitFor(()=>provider.isSynced);return {doc,provider,socket};
    };
    expect((await f.browser(`/api/tasks/${f.task.id}/shared-draft/ticket`,{},third)).status).toBe(404);
    const owner=await connect(f.owner),friend=await connect(f.other);
    friend.doc.getText('content').insert(friend.doc.getText('content').length,'朋友补充\n');
    await waitFor(()=>owner.doc.getText('content').toString().includes('朋友补充'));
    owner.doc.getText('content').insert(0,'本人整理\n');
    await waitFor(()=>friend.doc.getText('content').toString().includes('本人整理'));
    let state=await f.browser(`/api/tasks/${f.task.id}/shared-draft`);
    await waitFor(()=>owner.provider.unsyncedChanges===0&&friend.provider.unsyncedChanges===0);
    state=await f.browser(`/api/tasks/${f.task.id}/shared-draft`);expect(state.status).toBe(200);
    const fixed=await f.browser(`/api/tasks/${f.task.id}/shared-draft/publish`,{revision:state.value.revision,stateVector:state.value.stateVector});expect(fixed.status).toBe(200);
    expect(fixed.value.version.runId).toBeUndefined();
    expect((await f.browser(`/api/tasks/${f.task.id}/adopt`,{versionId:fixed.value.version.id,expectedAdoptedVersionId:null})).status).toBe(200);
    const choices=await f.client.workspaceRevisions(f.selected.binding.bindingId);expect(choices).toHaveLength(1);
    const packet=await f.client.workspaceRevision(f.selected.binding.bindingId,f.task.id,choices[0].versionId);
    expect(packet.content).toContain('本人整理');expect(packet.content).toContain('朋友补充');expect(JSON.stringify(packet)).not.toContain(f.selected.original);
    const copy=f.selected.store.receiveRevision(packet),proposal=f.selected.store.propose(copy.copyId);
    expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe('本机合成原稿\n');
    expect(f.selected.store.diff(copy.copyId)[0].patch).toContain('朋友补充');
    const current=await f.client.workspaceRevision(packet.bindingId,packet.taskId,packet.versionId);
    expect(f.selected.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:f.owner.user.id,confirmation:'WRITE_BACK',revision:current})).toMatchObject({state:'applied',duplicate:false});
    expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe(packet.content);
    expect(await readFile(join(f.selected.original,'资料.txt'),'utf8')).toBe('已选择只读资料\n');expect(await readFile(join(f.selected.original,'未选择.txt'),'utf8')).toBe('不应上传的未选择内容\n');
    expect(f.engine.store.all('run')).toHaveLength(0);await record('manual-real-shared-editor-fixed-adoption-device-copy-owner-writeback-no-run');
  });
  it('同账号另一设备、朋友设备和撤销设备不能取得该目录人工文稿',async()=>{
    const f=await manualFixture(),version=await f.save(),another=await f.pair(),foreign=await f.pair(f.other);
    for(const other of [another,foreign])expect((await f.machine(f.path(version.id).replace(f.device.id,other.id),other.token)).status).toBe(403);
    expect((await f.machine(f.path(version.id))).status).toBe(401);
    await f.browser(`/api/devices/${f.device.id}/revoke`,{});await expect(f.client.workspaceRevision(f.selected.binding.bindingId,f.task.id,version.id)).rejects.toThrow();
  });
  it('当前采纳改变后旧领取和旧副本不能自动变成新版，原件保持',async()=>{
    const f=await manualFixture(),first=await f.save(),packet=await f.client.workspaceRevision(f.selected.binding.bindingId,f.task.id,first.id),copy=f.selected.store.receiveRevision(packet),proposal=f.selected.store.propose(copy.copyId);
    const later=await f.save('较新的人工成果\n',first.id);
    expect((await f.machine(f.path(first.id),f.device.token)).status).toBe(409);
    const current=await f.client.workspaceRevision(packet.bindingId,packet.taskId,later.id);
    expect(()=>f.selected.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:f.owner.user.id,confirmation:'WRITE_BACK',revision:current})).toThrow('当前已采纳人工文稿');
    expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe('本机合成原稿\n');
  });
  it.each(['unknown','deleted'] as const)('同目录另一任务%s不会挡住可取回文稿，详情仍拒绝失效任务',async mode=>{
    const f=await manualFixture(),good=await f.save(),other=f.createTask(f.task.developerConnectionId);
    const bound=await f.browser(`/api/tasks/${other.id}/local-workspace`,{bindingId:f.selected.binding.bindingId,documentPath:'稿件.md'});expect(bound.status).toBe(200);
    const version=await f.engine.manualVersion(other.id,'另一任务的稿件',f.owner.user.id,bound.value.versionId);f.engine.adopt(other.id,version.id,f.owner.user.id,null);
    if(mode==='unknown')f.engine.store.put('run',{id:randomUUID(),taskId:other.id,state:'unknown'});
    else f.engine.store.put('task_management',{id:`task-management:${other.id}`,taskId:other.id,deleted:true});
    const list=await f.client.workspaceRevisions(f.selected.binding.bindingId);expect(list.map(value=>value.versionId)).toEqual([good.id]);
    const path=f.path(version.id).replace(f.task.id,other.id);expect((await f.machine(path,f.device.token)).status).toBe(409);
  });
  it.each(['root','complete-chain'] as const)('绑定前已采纳旧稿不挡住同目录另一份合格文稿，旧采纳与直接下载拒绝保持（%s）',async mode=>{
    const f=await manualFixture(),good=await f.save('可取回的合成人工稿\n'),oldTask=f.createTask(f.task.developerConnectionId);
    let parentId:string|undefined;
    if(mode==='complete-chain'){
      const parent=await f.browser(`/api/tasks/${oldTask.id}/manual-version`,{content:'旧分支的完整合成父稿\n'});expect(parent.status).toBe(200);parentId=parent.value.id;
    }
    const saved=await f.browser(`/api/tasks/${oldTask.id}/manual-version`,{content:'绑定前已采纳的合成旧稿\n',...(parentId?{parentId}:{})});expect(saved.status).toBe(200);
    expect((await f.browser(`/api/tasks/${oldTask.id}/adopt`,{versionId:saved.value.id,expectedAdoptedVersionId:null})).status).toBe(200);
    const bound=await f.browser(`/api/tasks/${oldTask.id}/local-workspace`,{bindingId:f.selected.binding.bindingId,documentPath:'稿件.md'});expect(bound.status).toBe(200);
    expect(bound.value.versionId).not.toBe(saved.value.id);
    expect(f.engine.store.get<any>('task',oldTask.id).adoptedVersionId).toBe(saved.value.id);
    const oldPath=f.path(saved.value.id).replace(f.task.id,oldTask.id),oldDownload=await f.machine(oldPath,f.device.token),goodDownload=await f.machine(f.path(good.id),f.device.token);
    expect(oldDownload.status).toBe(409);expect(goodDownload.status).toBe(200);
    const list=await f.machine(`/executor/v1/devices/${f.device.id}/workspaces/${f.selected.binding.bindingId}/revisions`,f.device.token);
    await writeFile(join(reportRoot,`old-adopted-list-${mode}.safe.json`),JSON.stringify({format:'tongzhou-c58-old-adopted-list',syntheticOnly:true,modelCalls:0,nativeHelpers:0,
      oldTaskId:oldTask.id,oldAdoptedVersionId:saved.value.id,newInitialVersionId:bound.value.versionId,eligibleVersionId:good.id,
      oldDownloadStatus:oldDownload.status,eligibleDownloadStatus:goodDownload.status,listStatus:list.status,listError:list.status===200?undefined:list.value.error,
      listVersionIds:list.status===200?list.value.map((choice:any)=>choice.versionId):undefined,
      originalUnchanged:await readFile(join(f.selected.original,'稿件.md'),'utf8')==='本机合成原稿\n',
      adoptedUnchanged:f.engine.store.get<any>('task',oldTask.id).adoptedVersionId===saved.value.id},null,2)+'\n',{flag:'wx',mode:0o600});
    expect(list.status,list.value.error).toBe(200);expect(list.value.map((choice:any)=>choice.versionId)).toEqual([good.id]);
    expect((await f.client.workspaceRevision(f.selected.binding.bindingId,f.task.id,good.id)).versionId).toBe(good.id);
    expect(f.engine.store.get<any>('task',oldTask.id).adoptedVersionId).toBe(saved.value.id);
    expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe('本机合成原稿\n');expect(f.engine.store.all('run')).toHaveLength(0);
  });
  it.each(['missing-baseline-id','missing-baseline','foreign-baseline','partial-baseline','hash-baseline','different-import','cycle','missing-parent','foreign-parent','partial-parent','hash-parent'] as const)('列表不隐藏%s损坏或错误来源，即使同目录另有合格稿',async mode=>{
    const f=await manualFixture(),good=await f.save(),other=f.createTask(f.task.developerConnectionId);
    const ancestor=await f.browser(`/api/tasks/${other.id}/manual-version`,{content:'合成旧分支的完整父稿\n'});expect(ancestor.status).toBe(200);
    const adopted=await f.browser(`/api/tasks/${other.id}/manual-version`,{content:'合成旧分支已采纳稿\n',parentId:ancestor.value.id});expect(adopted.status).toBe(200);
    expect((await f.browser(`/api/tasks/${other.id}/adopt`,{versionId:adopted.value.id,expectedAdoptedVersionId:null})).status).toBe(200);
    const bound=await f.browser(`/api/tasks/${other.id}/local-workspace`,{bindingId:f.selected.binding.bindingId,documentPath:'稿件.md'});expect(bound.status).toBe(200);
    const task=f.engine.store.get<any>('task',other.id),baseline=f.engine.store.get<any>('version',bound.value.versionId),parent=f.engine.store.get<any>('version',ancestor.value.id);
    if(mode==='missing-baseline-id')f.engine.store.put('task',{...task,localWorkspace:{...task.localWorkspace,initialVersionId:undefined}});
    if(mode==='missing-baseline')f.engine.store.put('task',{...task,localWorkspace:{...task.localWorkspace,initialVersionId:randomUUID()}});
    if(mode==='foreign-baseline')f.engine.store.put('version',{...baseline,taskId:f.task.id});
    if(mode==='partial-baseline')f.engine.store.put('version',{...baseline,partial:true});
    if(mode==='hash-baseline')f.engine.store.put('version',{...baseline,hash:'0'.repeat(64)});
    if(mode==='different-import'){
      const files=[{path:'document.md',content:'完整但不是本次导入的合成稿',hash:hash('完整但不是本次导入的合成稿')}];
      f.engine.store.put('version',{...baseline,files,hash:fileHash(files)});
    }
    if(mode==='cycle')f.engine.store.put('version',{...adopted.value,parentId:adopted.value.id});
    if(mode==='missing-parent')f.engine.store.put('version',{...adopted.value,parentId:randomUUID()});
    if(mode==='foreign-parent')f.engine.store.put('version',{...parent,taskId:f.task.id});
    if(mode==='partial-parent')f.engine.store.put('version',{...parent,partial:true});
    if(mode==='hash-parent')f.engine.store.put('version',{...parent,hash:'0'.repeat(64)});
    const list=await f.machine(`/executor/v1/devices/${f.device.id}/workspaces/${f.selected.binding.bindingId}/revisions`,f.device.token);
    expect(mode==='missing-baseline-id'?[409]:[404,409]).toContain(list.status);
    const badPath=f.path(adopted.value.id).replace(f.task.id,other.id);
    expect(mode==='missing-baseline-id'?[409]:[404,409]).toContain((await f.machine(badPath,f.device.token)).status);
    expect((await f.machine(f.path(good.id),f.device.token)).status).toBe(200);
    expect(f.engine.store.get<any>('task',other.id).adoptedVersionId).toBe(adopted.value.id);
    expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe('本机合成原稿\n');expect(f.engine.store.all('run')).toHaveLength(0);
  });
  it.each(['hash','partial','run','branch','binding','path','unknown'] as const)('拒绝%s不准确来源，不上传或写回原件',async mode=>{
    const f=await manualFixture(),version=await f.save(),task=f.engine.store.get<any>('task',f.task.id);
    if(mode==='hash')f.engine.store.put('version',{...version,hash:'0'.repeat(64)});
    if(mode==='partial')f.engine.store.put('version',{...version,partial:true});
    if(mode==='run')f.engine.store.put('version',{...version,runId:randomUUID()});
    if(mode==='branch')f.engine.store.put('version',{...version,parentId:undefined});
    if(mode==='binding')f.engine.store.put('task',{...task,localWorkspace:{...task.localWorkspace,baseManifestHash:'0'.repeat(64)}});
    if(mode==='path')f.engine.store.put('task',{...task,localWorkspace:{...task.localWorkspace,documentPath:'资料.txt'}});
    if(mode==='unknown')f.engine.store.put('run',{id:randomUUID(),taskId:task.id,state:'unknown'});
    expect((await f.machine(f.path(version.id),f.device.token)).status).toBe(409);
    expect(f.selected.store.listCopies()).toHaveLength(0);expect(await readFile(join(f.selected.original,'稿件.md'),'utf8')).toBe('本机合成原稿\n');
  });
});

describe("本机工作副本服务真实HTTP API与设备权限（仅合成数据）", () => {
  it("真实配对、本机选择快照登记不含原目录路径，元数据严格、幂等、内容摘要一致且跨身份与撤销被拒绝", async () => {
    const f = await fixture(),
      a = await f.pair(),
      b = await f.pair(f.other),
      selected = await f.local(a),
      client = new DeviceClient(f.origin, {
        version: 1,
        origin: f.origin,
        deviceId: a.id,
        deviceToken: a.token,
      });
    const wire = JSON.stringify(selected.body);
    for (const path of [
      selected.original,
      selected.copies,
      selected.privateRoot,
    ])
      expect(wire).not.toContain(path);
    expect(wire).not.toContain("不应上传的未选择内容");
    expect(Object.keys(selected.body).sort()).toEqual(["binding", "snapshot"]);
    const first = await client.registerWorkspace(selected.body);
    expect(await client.registerWorkspace(selected.body)).toEqual(first);
    expect(first.baseManifestHash).toBe(selected.packet.baseManifestHash);
    expect(f.engine.store.all("local_workspace")).toHaveLength(1);
    const stored = JSON.stringify(f.engine.store.all("local_workspace"));
    for (const path of [
      selected.original,
      selected.copies,
      selected.privateRoot,
    ])
      expect(stored).not.toContain(path);
    expect((await f.browser("/api/local-workspaces")).value).toHaveLength(1);
    expect(
      (await f.browser("/api/local-workspaces", undefined, f.other)).value,
    ).toEqual([]);
    const path = `/executor/v1/devices/${a.id}/workspaces`;
    for (const bad of [
      { ...selected.body, originalDirectory: selected.original },
      {
        ...selected.body,
        binding: { ...selected.binding, copyRoot: selected.copies },
      },
      {
        ...selected.body,
        binding: {
          ...selected.binding,
          files: [{ path: "../escape.md", writable: true }],
        },
      },
    ])
      expect((await f.machine(path, a.token, bad)).status).toBe(400);
    const wrongHash = structuredClone(selected.body);
    wrongHash.snapshot[0].hash = "0".repeat(64);
    expect(
      (await f.machine(path, a.token, wrongHash)).status,
    ).toBeGreaterThanOrEqual(400);
    const changed = structuredClone(selected.body);
    changed.snapshot[0].content += "新内容";
    changed.snapshot[0].hash = hash(changed.snapshot[0].content);
    expect((await f.machine(path, a.token, changed)).status).toBe(409);
    const duplicates = structuredClone(selected.body);
    duplicates.binding.files[1] = { ...duplicates.binding.files[0] };
    expect(
      (await f.machine(path, a.token, duplicates)).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await f.machine(path, b.token, selected.body)).status).toBe(401);
    expect(
      (
        await f.machine(
          `/executor/v1/devices/${b.id}/workspaces`,
          b.token,
          selected.body,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await f.machine(path, a.token, {
          ...selected.body,
          binding: { ...selected.binding, ownerId: f.other.user.id },
        })
      ).status,
    ).toBe(403);
    expect(
      (await f.machine(path, a.token, selected.body, { origin: f.origin }))
        .status,
    ).toBe(403);
    expect((await f.browser(`/api/devices/${a.id}/revoke`, {})).status).toBe(
      200,
    );
    expect((await f.machine(path, a.token, selected.body)).status).toBe(401);
    expect(f.engine.store.all("run")).toHaveLength(0);
    expect(await readFile(join(selected.original, "稿件.md"), "utf8")).toBe(
      "本机合成原稿\n",
    );
    await record(
      "pairing-selected-snapshot-strict-idempotent-owner-token-revocation",
    );
  });

  it("绑定独立文稿生成准确固定基础版本，只接受所有者和同一设备已登记Agent并保持重复幂等", async () => {
    const f = await fixture(),
      a = await f.pair(),
      anotherDevice = await f.pair(),
      b = await f.pair(f.other),
      selected = await f.local(a),
      remote = await f.connection(a),
      wrongDeviceConnection = await f.connection(anotherDevice),
      otherConnection = await f.connection(b);
    expect(
      (
        await f.machine(
          `/executor/v1/devices/${a.id}/workspaces`,
          a.token,
          selected.body,
        )
      ).status,
    ).toBe(200);
    const body = {
      bindingId: selected.binding.bindingId,
      documentPath: "稿件.md",
    };
    for (const connectionId of [
      undefined,
      wrongDeviceConnection,
      otherConnection,
    ]) {
      const wrong = f.task(connectionId);
      expect(
        (await f.browser(`/api/tasks/${wrong.id}/local-workspace`, body))
          .status,
      ).toBe(409);
    }
    const task = f.task(remote);
    expect(
      (await f.browser(`/api/tasks/${task.id}/local-workspace`, body, f.other))
        .status,
    ).toBe(404);
    expect(
      (
        await f.browser(`/api/tasks/${task.id}/local-workspace`, {
          ...body,
          documentPath: "资料.txt",
        })
      ).status,
    ).toBe(409);
    const first = await f.browser(
      `/api/tasks/${task.id}/local-workspace`,
      body,
    );
    expect(first.status).toBe(200);
    const version = f.engine.store.get<any>("version", first.value.versionId);
    expect(version.files).toEqual([
      {
        path: "document.md",
        content: "本机合成原稿\n",
        hash: hash("本机合成原稿\n"),
      },
    ]);
    expect(version.hash).toBe(fileHash(version.files));
    expect(version.runId).toBeUndefined();
    expect(first.value.binding).toMatchObject({
      deviceId: a.id,
      initialVersionId: version.id,
      baseManifestHash: selected.packet.baseManifestHash,
    });
    expect(
      (await f.browser(`/api/tasks/${task.id}/local-workspace`, body)).value,
    ).toEqual(first.value);
    expect(f.engine.detail(task.id).versions).toHaveLength(1);
    const sessionTask = f.task(remote);
    f.engine.store.put("task", {
      ...sessionTask,
      sessionBindingId: randomUUID(),
    });
    expect(
      (await f.browser(`/api/tasks/${sessionTask.id}/local-workspace`, body))
        .status,
    ).toBe(403);
    await f.browser(`/api/devices/${a.id}/revoke`, {});
    const later = f.task(remote);
    expect(
      (await f.browser(`/api/tasks/${later.id}/local-workspace`, body)).status,
    ).toBe(409);
    expect(f.engine.store.all("run")).toHaveLength(0);
    await record("bind-fixed-base-same-device-owner-idempotency");
  });

  it("采纳凭据绑定succeeded运行、准确采纳版本、版本runId及内容/整体hash，其他设备与已撤销token不能读取", async () => {
    const f = await fixture(),
      a = await f.pair(),
      sameOwnerOtherDevice = await f.pair(),
      b = await f.pair(f.other),
      connectionId = await f.connection(a),
      task = f.task(connectionId),
      runId = randomUUID();
    const version = await f.engine.manualVersion(
      task.id,
      "唯一准确模拟成果\n",
      f.owner.user.id,
    );
    f.engine.store.put("version", { ...version, runId });
    const adopted = {
        ...task,
        adoptedVersionId: version.id,
        adoptedById: f.owner.user.id,
      },
      run = {
        id: runId,
        taskId: task.id,
        connectionId,
        state: "succeeded",
        outputVersionId: version.id,
        executionOwnerId: f.owner.user.id,
        confirmedById: f.owner.user.id,
        simulated: true,
      };
    f.engine.store.put("task", adopted);
    f.engine.store.put("run", run);
    const path = `/executor/v1/devices/${a.id}/adoptions/${runId}`;
    const good = await f.machine(path, a.token);
    expect(good.status).toBe(200);
    expect(good.value).toEqual({
      runId,
      taskId: task.id,
      versionId: version.id,
      versionHash: version.hash,
      documentHash: hash("唯一准确模拟成果\n"),
    });
    for (const state of ["running", "failed", "unknown"]) {
      f.engine.store.put("run", { ...run, state });
      expect((await f.machine(path, a.token)).status).toBe(409);
    }
    f.engine.store.put("run", run);
    f.engine.store.put("task", { ...adopted, adoptedVersionId: undefined });
    expect((await f.machine(path, a.token)).status).toBe(409);
    f.engine.store.put("task", adopted);
    f.engine.store.put("run", { ...run, outputVersionId: randomUUID() });
    expect((await f.machine(path, a.token)).status).toBe(409);
    f.engine.store.put("run", run);
    const corruptions = [
      { ...version, runId: randomUUID() },
      { ...version, runId, partial: true },
      {
        ...version,
        runId,
        files: version.files.map((file) => ({ ...file, hash: "0".repeat(64) })),
      },
      { ...version, runId, hash: "0".repeat(64) },
      { ...version, runId, taskId: randomUUID() },
    ];
    const corruptionNames = [
      "版本runId改变",
      "部分成果",
      "正文hash损坏",
      "整体version hash损坏",
      "版本taskId改变",
    ];
    for (const [index, corrupted] of corruptions.entries()) {
      f.engine.store.put("version", corrupted);
      expect(
        (await f.machine(path, a.token)).status,
        corruptionNames[index],
      ).toBe(409);
    }
    f.engine.store.put("version", { ...version, runId });
    expect(
      (
        await f.machine(
          `/executor/v1/devices/${sameOwnerOtherDevice.id}/adoptions/${runId}`,
          sameOwnerOtherDevice.token,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await f.machine(
          `/executor/v1/devices/${b.id}/adoptions/${runId}`,
          b.token,
        )
      ).status,
    ).toBe(403);
    expect((await f.machine(path, b.token)).status).toBe(401);
    await f.browser(`/api/devices/${a.id}/revoke`, {});
    expect((await f.machine(path, a.token)).status).toBe(401);
    await record("adoption-exact-run-version-content-and-device");
  });
  it.each([false, true])("首轮develop不带versionId仍从已绑定原稿读取，真实设备协议完成后成果parent精确指向固定基础版本（非模拟准入=%s，零模型）", async (nativeAdmission) => {
    const f = await fixture(nativeAdmission),
      device = await f.pair(),
      selected = await f.local(device),
      connectionId = await f.connection(device);
    await f.ready(device, connectionId);
    expect(
      (
        await f.machine(
          `/executor/v1/devices/${device.id}/workspaces`,
          device.token,
          selected.body,
        )
      ).status,
    ).toBe(200);
    const task = f.task(connectionId),
      bound = await f.browser(`/api/tasks/${task.id}/local-workspace`, {
        bindingId: selected.binding.bindingId,
        documentPath: "稿件.md",
      });
    expect(bound.status).toBe(200);
    const request = await f.browser(`/api/tasks/${task.id}/requests`, {
      requestId: randomUUID(),
      role: "develop",
      connectionId,
      model: "fixture-model",
      noteIds: [],
      sourceIds: [],
      messageIds: [],
      feedback: "只验证合成设备链路",
      allowTests: false,
      useSkill: false,
    });
    expect(request.status).toBe(200);
    expect(request.value.data.versionId).toBeUndefined();
    expect(request.value.input).toContain("本机合成原稿");
    expect(request.value.input).toContain(bound.value.versionId);
    const started = await f.browser(
      `/api/requests/${request.value.id}/confirm`,
      {},
    );
    expect(started.status).toBe(200);
    const runId = started.value.id;
    let offered: any;
    const deadline = Date.now() + 8000;
    while (!offered?.packet) {
      const current = f.engine.store.get<any>("run", runId);
      if (["failed", "unknown", "stopped"].includes(current.state))
        throw Error(`设备任务在发包前结束：${current.state} ${current.error ?? current.failureReason ?? JSON.stringify(current)}`);
      const response = await f.machine(
        `/executor/v1/devices/${device.id}/task`,
        device.token,
      );
      expect(response.status).toBe(200);
      offered = response.value;
      if (Date.now() > deadline) throw Error("没有取得固定设备包");
      if (!offered?.packet)
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const packet = offered.packet;
    expect(packet.protocolVersion).toBe(2);
    expect(packet.parentVersionId).toBe(bound.value.versionId);
    expect(
      packet.files.find((file: any) => file.path === "document.md").content,
    ).toBe("本机合成原稿\n");
    expect(f.engine.store.get<any>("run", runId).inputVersionId).toBe(
      bound.value.versionId,
    );
    const lease = `/executor/v1/leases/${packet.authorizationId}`;
    expect(
      (
        await f.machine(`${lease}/start`, device.token, {
          deviceId: device.id,
          packetHash: deviceTaskHash(packet),
        })
      ).status,
    ).toBe(200);
    const read = await f.machine(`${lease}/command`, device.token, {
      deviceId: device.id,
      command: {
        kind: "tool",
        sequence: 1,
        args: { action: "read", path: "document.md" },
      },
    });
    expect(read.status).toBe(200);
    expect(read.value.content).toBe("本机合成原稿\n");
    expect(
      (
        await f.machine(`${lease}/command`, device.token, {
          deviceId: device.id,
          command: {
            kind: "tool",
            sequence: 2,
            args: {
              action: "write",
              path: "document.md",
              content: "远程模拟首轮成果\n",
            },
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.machine(`${lease}/command`, device.token, {
          deviceId: device.id,
          command: {
            kind: "finish",
            sequence: 3,
            output: "仅模拟协议与工具",
            stopped: false,
          },
        })
      ).status,
    ).toBe(200);
    await waitFor(() => !f.engine.active);
    const run = f.engine.store.get<any>("run", runId),
      output = f.engine.store.get<any>("version", run.outputVersionId);
    expect(run.state).toBe("succeeded");
    expect(f.hostIdentityReads).toBe(0);
    expect(output.parentId).toBe(bound.value.versionId);
    expect(output.runId).toBe(runId);
    expect(output.files[0].content).toBe("远程模拟首轮成果\n");
    expect(
      (
        await f.browser(`/api/tasks/${task.id}/adopt`, {
          versionId: output.id,
          expectedAdoptedVersionId: null,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.machine(
          `/executor/v1/devices/${device.id}/adoptions/${runId}`,
          device.token,
        )
      ).value.versionHash,
    ).toBe(output.hash);
    expect(await readFile(join(selected.original, "稿件.md"), "utf8")).toBe(
      "本机合成原稿\n",
    );
    await record(
      "first-develop-default-base-real-device-protocol-output-parent",
    );
  });

  it("并发bind只应用一个目录；保存等待期间新增真实模拟运行会拒绝切换并保留已保存版本", async () => {
    const f = await fixture(),
      device = await f.pair(),
      a = await f.local(device),
      b = await f.local(device),
      connectionId = await f.connection(device);
    for (const selected of [a, b])
      expect(
        (
          await f.machine(
            `/executor/v1/devices/${device.id}/workspaces`,
            device.token,
            selected.body,
          )
        ).status,
      ).toBe(200);
    const task = f.task(connectionId),
      bind = (bindingId: string) =>
        f.browser(`/api/tasks/${task.id}/local-workspace`, {
          bindingId,
          documentPath: "稿件.md",
        });
    const races = await Promise.all([
      bind(a.binding.bindingId),
      bind(b.binding.bindingId),
    ]);
    expect(races.map((result) => result.status).sort()).toEqual([200, 409]);
    const winner = races.find((result) => result.status === 200)!.value,
      loser = winner.binding.bindingId === a.binding.bindingId ? b : a;
    expect(f.engine.store.get<any>("task", task.id).localWorkspace).toEqual(
      winner.binding,
    );
    expect(f.engine.detail(task.id).versions).toHaveLength(2);
    expect(
      (await f.browser("/api/connections/agent-connection-codex/check", {}))
        .status,
    ).toBe(200);
    expect(
      (
        await f.browser("/api/connections/agent-connection-codex/update", {
          projectIds: [f.project.id],
        })
      ).status,
    ).toBe(200);
    const nativeTask = f.task();
    const original = f.engine.manualVersion.bind(f.engine);
    let release!: () => void, entered!: (versionId: string) => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
      }),
      saved = new Promise<string>((resolve) => {
        entered = resolve;
      });
    const spy = vi
      .spyOn(f.engine, "manualVersion")
      .mockImplementation(async (...args) => {
        const version = await original(...args);
        entered(version.id);
        await gate;
        return version;
      });
    const pending = bind(loser.binding.bindingId);
    const savedVersionId = await Promise.race([
      saved,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error("没有进入本机绑定等待阶段")),
          8000,
        );
        timer.unref();
      }),
    ]);
    try {
      const request = await f.browser(`/api/tasks/${nativeTask.id}/requests`, {
        requestId: randomUUID(),
        role: "develop",
        connectionId: "agent-connection-codex",
        model: "simulated-a",
        noteIds: [],
        sourceIds: [],
        messageIds: [],
        allowTests: false,
        useSkill: false,
      });
      expect(request.status).toBe(200);
      expect(
        (await f.browser(`/api/requests/${request.value.id}/confirm`, {}))
          .status,
      ).toBe(200);
      expect(f.engine.active).toBeTruthy();
      expect((await bind(loser.binding.bindingId)).status).toBe(409);
      release();
      expect((await pending).status).toBe(409);
      expect(f.engine.store.get<any>("task", task.id).localWorkspace).toEqual(
        winner.binding,
      );
      expect(f.engine.store.get<any>("version", savedVersionId).taskId).toBe(
        task.id,
      );
      await waitFor(() => !f.engine.active);
    } finally {
      release();
      spy.mockRestore();
      await pending;
    }
    await record("concurrent-bind-and-active-run-switch-fence");
  });
});
