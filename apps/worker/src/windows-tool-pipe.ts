import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { windowsPowerShell51Context, windowsPowerShell51ModulePrelude } from './windows-powershell.js';

const sid = z.string().regex(/^S-1-(?:\d+-)*\d+$/).max(180);
const securitySchema = z.object({ currentSid: sid, ownerSid: sid, protected: z.literal(true),
  rules: z.array(z.object({ sid, type: z.literal('Allow'), rights: z.number().int().positive() }).strict()).length(3),
}).strict();
export function validateWindowsToolPipeSecurity(raw: unknown) {
  const report = securitySchema.parse(raw);
  const trusted = new Set([report.currentSid, 'S-1-5-18', 'S-1-5-32-544']);
  if (report.ownerSid !== report.currentSid || trusted.size !== 3 ||
      new Set(report.rules.map(rule => rule.sid)).size !== 3 ||
      report.rules.some(rule => !trusted.has(rule.sid) || rule.rights !== 2032031))
    throw Error('Windows工具管道必须只允许本人、SYSTEM和管理员访问');
  return report;
}

// Node's Windows pipe default DACL includes Everyone/anonymous read access.
// .NET Framework creates this pipe with its protected DACL atomically, before
// announcing readiness. No arbitrary script, PATH, profile or policy bypass.
export const windowsToolPipeProgram = String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$bridge = $null
try {
 if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'language-mode' }
 Add-Type -ReferencedAssemblies 'System.dll','System.Core.dll','System.Web.Extensions.dll' -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
public sealed class TongzhouPrivateToolPipe : IDisposable {
 const int Limit = 1024 * 1024;
 readonly object sync = new object(), output = new object();
 readonly CancellationTokenSource cancelled = new CancellationTokenSource();
 readonly SemaphoreSlim slots = new SemaphoreSlim(8,8);
 readonly Dictionary<int, Connection> clients = new Dictionary<int, Connection>();
 readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
 readonly UTF8Encoding utf8 = new UTF8Encoding(false,true);
 readonly string name;
 readonly PipeSecurity security;
 readonly string currentSid;
 NamedPipeServerStream listener;
 Task accepting;
 int sequence;
 sealed class Connection {
  public NamedPipeServerStream Pipe;
  public ManualResetEventSlim Done = new ManualResetEventSlim(false);
 }
 public TongzhouPrivateToolPipe(string pipeName) {
  name = pipeName;
  SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
  currentSid = user.Value;
  security = new PipeSecurity();
  security.SetOwner(user);
  security.SetAccessRuleProtection(true,false);
  foreach (string principal in new [] {currentSid,"S-1-5-18","S-1-5-32-544"})
   security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(principal), PipeAccessRights.FullControl, AccessControlType.Allow));
  listener = NewPipe();
 }
 NamedPipeServerStream NewPipe() {
  return new NamedPipeServerStream(name,PipeDirection.InOut,8,PipeTransmissionMode.Byte,PipeOptions.Asynchronous,65536,65536,security);
 }
 void Emit(object message) {
  lock(output) { Console.Out.WriteLine(json.Serialize(message)); Console.Out.Flush(); }
 }
 public void Ready() {
  PipeSecurity observed = listener.GetAccessControl();
  List<object> rules = new List<object>();
  foreach(PipeAccessRule rule in observed.GetAccessRules(true,true,typeof(SecurityIdentifier)))
   rules.Add(new {sid=rule.IdentityReference.Value,type=rule.AccessControlType.ToString(),rights=(int)rule.PipeAccessRights});
  Emit(new {kind="ready",security=new {currentSid=currentSid,ownerSid=observed.GetOwner(typeof(SecurityIdentifier)).Value,
    @protected=observed.AreAccessRulesProtected,rules=rules}});
  accepting = Task.Run((Action)Accept);
 }
 void Accept() {
  try {
   while(!cancelled.IsCancellationRequested) {
    slots.Wait(cancelled.Token);
    NamedPipeServerStream pipe;
    lock(sync) { if(cancelled.IsCancellationRequested) { slots.Release(); break; } pipe=listener; }
    pipe.WaitForConnection();
    int id = Interlocked.Increment(ref sequence);
    Connection client = new Connection {Pipe=pipe};
    lock(sync) { if(cancelled.IsCancellationRequested) { pipe.Dispose(); slots.Release(); break; }
     clients.Add(id,client); listener=null; }
    Task.Run(() => Read(id,client));
    // If eight connections are in flight, wait before creating a ninth pipe
    // instance. Every instance receives the same private DACL at creation.
    slots.Wait(cancelled.Token); slots.Release();
    lock(sync) { if(!cancelled.IsCancellationRequested) listener=NewPipe(); }
   }
  } catch { if(!cancelled.IsCancellationRequested) Emit(new {kind="failed"}); }
 }
 void Read(int id,Connection client) {
  using(Timer timeout=new Timer(_ => { try { client.Pipe.Dispose(); } catch {} client.Done.Set(); },null,600000,Timeout.Infinite)) {
   try {
    using(MemoryStream bytes=new MemoryStream()) {
     byte[] chunk=new byte[4096]; bool complete=false;
     while(!complete) {
      int count=client.Pipe.Read(chunk,0,chunk.Length);
      if(count==0 || bytes.Length+count>Limit) return;
      int newline=Array.IndexOf(chunk,(byte)10,0,count);
      if(newline>=0 && newline!=count-1) return;
      bytes.Write(chunk,0,newline>=0?newline:count); complete=newline>=0;
     }
     string data=utf8.GetString(bytes.ToArray());
     if(cancelled.IsCancellationRequested) return;
     Emit(new {kind="request",id=id,data=data});
     client.Done.Wait(600000,cancelled.Token);
    }
   } catch {} finally {
    lock(sync) { clients.Remove(id); }
    try {client.Pipe.Dispose();} catch {} slots.Release();
   }
  }
 }
 public void Reply(int id,string data) {
  Connection client;
  lock(sync) { if(cancelled.IsCancellationRequested || !clients.TryGetValue(id,out client)) return; }
  Task.Run(() => {
   try { byte[] bytes=utf8.GetBytes(data+"\n"); if(bytes.Length>Limit) return;
    client.Pipe.Write(bytes,0,bytes.Length); client.Pipe.Flush();
   } catch {} finally { client.Done.Set(); }
  });
 }
 public void Drop(int id) {
  Connection client;
  lock(sync) { if(!clients.TryGetValue(id,out client)) return; }
  try {client.Pipe.Dispose();} catch {} client.Done.Set();
 }
 public bool Control(string line) {
  if(utf8.GetByteCount(line)>8*Limit) throw new InvalidDataException();
  Dictionary<string,object> command;
  lock(output) {command=json.Deserialize<Dictionary<string,object>>(line);}
  string operation=command["operation"] as string;
  if(operation=="close" || operation=="revoke") return false;
  int id=Convert.ToInt32(command["id"]);
  if(id<1) throw new InvalidDataException();
  if(operation=="drop") {Drop(id);return true;}
  if(operation!="reply" || !(command["data"] is string)) throw new InvalidDataException();
  Reply(id,(string)command["data"]);return true;
 }
 public void Dispose() {
  cancelled.Cancel();
  lock(sync) {
   if(listener!=null) {listener.Dispose();listener=null;}
   foreach(Connection client in clients.Values) {client.Pipe.Dispose();client.Done.Set();}
  }
  if(accepting!=null) {try {accepting.Wait(5000);} catch {}}
 }
}
'@
 $start = [Console]::In.ReadLine() | ConvertFrom-Json
 if ($start.operation -ne 'start' -or [string]$start.name -cnotmatch '^tongzhou-tool-[a-f0-9]{32}$') { throw 'start' }
 $bridge = New-Object -TypeName TongzhouPrivateToolPipe -ArgumentList ([string]$start.name)
 $bridge.Ready()
 while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (!$bridge.Control($line)) { break }
 }
} catch { [Console]::Out.WriteLine('{"kind":"failed"}'); exit 1 }
finally { if ($null -ne $bridge) { $bridge.Dispose() } }
`;

export async function createWindowsToolPipe(receive: (line: string, reply: (data?: string) => void) => Promise<void>) {
  if (process.platform !== 'win32') throw Error('Windows工具管道只能在实际Windows系统创建');
  const name = `tongzhou-tool-${randomBytes(16).toString('hex')}`;
  const path = `\\\\.\\pipe\\${name}`;
  const { binary, env } = windowsPowerShell51Context();
  const child = spawn(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsToolPipeProgram],
    { env, windowsHide: true, stdio: 'pipe' });
  child.stderr.resume(); // Internal diagnostics never leave the fixed helper.
  let active = true, closed = false;
  const exited = new Promise<number | null>(resolve => { child.once('error', () => resolve(null)); child.once('close', resolve); });
  const send = (message: unknown) => { if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n'); };
  child.stdin.on('error', () => { active = false; });
  let closePromise: Promise<void> | undefined;
  const close = () => closePromise ??= (async () => {
    active = false; send({ operation: 'close' }); child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGTERM'), 5000);
    const code = await exited; clearTimeout(timer); closed = true;
    if (code !== 0) throw Error('Windows工具管道关闭未得到正常退出确认');
  })();
  let ready!: (value: ReturnType<typeof validateWindowsToolPipeSecurity>) => void;
  let denied!: (error: Error) => void;
  const started = new Promise<ReturnType<typeof validateWindowsToolPipeSecurity>>((resolve, reject) => { ready = resolve; denied = reject; });
  const timer = setTimeout(() => denied(Error('Windows私有工具管道启动超时')), 15000);
  void exited.then(() => { active = false; denied(Error('Windows私有工具管道已退出')); });
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      if (Buffer.byteLength(line) > 8 * 1024 * 1024) throw Error();
      const message = JSON.parse(line);
      if (message.kind === 'ready') { ready(validateWindowsToolPipeSecurity(message.security)); return; }
      if (message.kind !== 'request' || !Number.isSafeInteger(message.id) || message.id < 1 ||
          typeof message.data !== 'string' || Buffer.byteLength(message.data) > 1024 * 1024) throw Error();
      if (active) void receive(message.data, data => { if (active) send(data === undefined ? { operation: 'drop', id: message.id } : { operation: 'reply', id: message.id, data }); }).catch(() => send({ operation: 'drop', id: message.id }));
    } catch { active = false; denied(Error('Windows私有工具管道未通过检查')); send({ operation: 'revoke' }); }
  });
  send({ operation: 'start', name });
  try {
    const security = await started;
    return { path, security, revoke() { active = false; send({ operation: 'revoke' }); }, close };
  } catch (error) {
    await close().catch(() => {}); throw error;
  } finally { clearTimeout(timer); }
}
