import {afterEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import childProcess from 'node:child_process';
import {notifyBackupCycleResult,notifyMacBackupFailure} from '../scripts/cloud-backup-notification.mjs';

const roots:string[]=[],configurationSha256='c'.repeat(64),itemId='a'.repeat(64);
const read=async(path:string)=>JSON.parse(await fs.readFile(path,'utf8'));
const exists=async(path:string)=>fs.lstat(path).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
async function fixture(){
  const parent=resolve('.local/test-backup-notification');await fs.mkdir(parent,{recursive:true,mode:0o700});
  const root=await fs.mkdtemp(join(parent,'synthetic-'));roots.push(root);await fs.chmod(root,0o700);
  const stateRoot=join(root,'state');await fs.mkdir(stateRoot,{mode:0o700});
  const state:any={format:'tongzhou-backup-candidate-cycle-state-v1',configurationSha256,attemptId:randomUUID(),startedAt:'2026-10-15T01:00:00.000Z',updatedAt:'2026-10-15T01:01:00.000Z',phase:'received',pendingStage:null,error:'E_CONFIRM_SPACE',itemId,receiptId:null,receiveResumeItemId:null,rotation:null,cleanup:null,empty:false};
  const result:any={format:'tongzhou-backup-candidate-cycle-result-v1',status:'failed',attemptId:state.attemptId,itemId,phase:state.phase,code:state.error,reason:'untrusted /private/key server secret',unknown:false,resumeRequired:true,lockRetained:false,sshReadOnly:true,scheduled:false};
  const status=join(stateRoot,'status.json'),record=join(stateRoot,'notification.json'),lock=join(stateRoot,'.notification.lock');
  const save=async()=>fs.writeFile(status,JSON.stringify(state)+'\n',{mode:0o600});await save();
  const input={stateRoot,configurationSha256,result};return {root,stateRoot,state,result,status,record,lock,save,input};
}
afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});});

describe.skipIf(process.platform==='win32')('private persisted cycle notification boundary; injected notifications only',()=>{
  it('persists intent before the one request, keeps backup result and state unchanged, and deduplicates after reopening',async()=>{
    const f=await fixture(),status=await fs.readFile(f.status),original=structuredClone(f.result);
    const notify=vi.fn(async()=>{expect(await read(f.record)).toMatchObject({entries:[{code:'E_CONFIRM_SPACE',disposition:'pending'}]});expect(await exists(f.lock)).toBe(true);return 'requested' as const;});
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'requested',code:'OK'});
    expect(await notifyBackupCycleResult(structuredClone(f.input),{notify})).toMatchObject({status:'suppressed',code:'E_NOTIFICATION_ALREADY_REQUESTED'});
    expect(notify).toHaveBeenCalledTimes(1);expect(notify).toHaveBeenCalledWith();expect(f.result).toEqual(original);expect(await fs.readFile(f.status)).toEqual(status);
    expect((await fs.stat(f.record)).mode&0o777).toBe(0o600);expect(await exists(f.lock)).toBe(false);
    const data=await fs.readFile(f.record,'utf8');expect(data).not.toContain('server secret');expect(data).not.toContain(f.root);
  });
  it('remembers each error of the same job instead of re-alerting when an earlier error returns',async()=>{
    const f=await fixture(),notify=vi.fn(async()=>'requested' as const);
    await notifyBackupCycleResult(f.input,{notify});f.state.error=f.result.code='E_CYCLE_SPACE';await f.save();
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'requested'});
    f.state.error=f.result.code='E_CONFIRM_SPACE';await f.save();expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'suppressed'});expect(notify).toHaveBeenCalledTimes(2);
  });
  it.each(['unavailable','throw','invalid'] as const)('records uncertain %s notification without changing the backup result or retrying',async mode=>{
    const f=await fixture(),original=structuredClone(f.result),notify=vi.fn(async()=>{if(mode==='throw')throw Error('secret');return mode as any;});
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unknown',code:'E_NOTIFICATION_REQUEST_UNVERIFIED'});
    expect((await read(f.record)).entries[0].disposition).toBe('unknown');expect(await exists(f.lock)).toBe(false);
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unknown'});expect(notify).toHaveBeenCalledTimes(1);expect(f.result).toEqual(original);
  });
  it('never resends a persisted pending intent even if its sender disappeared before saving the response',async()=>{
    const f=await fixture(),notify=vi.fn(async()=>'requested' as const);
    await fs.writeFile(f.record,JSON.stringify({format:'tongzhou-backup-cycle-notification-state-v1',configurationSha256,attemptId:f.state.attemptId,reset:false,entries:[{code:f.state.error,disposition:'pending',stateSha256:'d'.repeat(64)}]}),{mode:0o600});
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unknown'});expect(notify).not.toHaveBeenCalled();
  });
  it('allows one sender, and a concurrent observer does not interrupt or repeat it',async()=>{
    const f=await fixture();let finish!:(value:'requested')=>void;
    const notify=vi.fn(()=>new Promise<'requested'>(r=>{finish=r;})),first=notifyBackupCycleResult(f.input,{notify});await vi.waitFor(()=>expect(notify).toHaveBeenCalledTimes(1));
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unknown',code:'E_NOTIFICATION_LOCK_UNVERIFIED'});expect(notify).toHaveBeenCalledTimes(1);finish('requested');expect(await first).toMatchObject({status:'requested'});
  });
  it('resets only after persisted complete success; a later job may report the same new error',async()=>{
    const f=await fixture(),notify=vi.fn(async()=>'requested' as const);await notifyBackupCycleResult(f.input,{notify});
    f.state.phase='complete';f.state.error=null;await f.save();f.result={format:f.result.format,status:'passed',attemptId:f.state.attemptId,itemId};f.input.result=f.result;
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'reset'});expect(await read(f.record)).toMatchObject({reset:true,entries:[]});
    f.state.attemptId=randomUUID();f.state.phase='received';f.state.error='E_CONFIRM_SPACE';await f.save();
    f.input.result={format:f.result.format,status:'failed',attemptId:f.state.attemptId,itemId,phase:'received',code:'E_CONFIRM_SPACE',unknown:false,lockRetained:false};
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'requested'});expect(notify).toHaveBeenCalledTimes(2);
  });
  it.each(['no-state','wrong-config','wrong-attempt','wrong-item','wrong-phase','wrong-code','claimed-success','unknown','pending','business-lock','bad-error'] as const)('does not notify or reset an unverified %s result',async issue=>{
    const f=await fixture(),notify=vi.fn(async()=>'requested' as const);
    if(issue==='no-state')await fs.unlink(f.status);
    if(issue==='wrong-config')f.input.configurationSha256='d'.repeat(64);
    if(issue==='wrong-attempt')f.result.attemptId=randomUUID();
    if(issue==='wrong-item')f.result.itemId='b'.repeat(64);
    if(issue==='wrong-phase')f.result.phase='verified';
    if(issue==='wrong-code')f.result.code='E_CYCLE_SPACE';
    if(issue==='claimed-success')f.result.status='passed';
    if(issue==='unknown')f.result.unknown=true;
    if(issue==='pending'){f.state.pendingStage='verify';await f.save();}
    if(issue==='business-lock')await fs.writeFile(join(f.stateRoot,'.cycle.lock'),'unknown',{mode:0o600});
    if(issue==='bad-error'){f.state.error=f.result.code='E_/private/key';await f.save();}
    const response=await notifyBackupCycleResult(f.input,{notify});expect(response.status).toBe('unavailable');expect(notify).not.toHaveBeenCalled();expect(await exists(f.record)).toBe(false);expect(await exists(f.lock)).toBe(false);
    expect(JSON.stringify(response)).not.toContain(f.root);expect(JSON.stringify(response)).not.toContain('secret');
  });
  it.each(['public-root','status-symlink','status-hardlink','status-readable','record-symlink','record-hardlink','record-readable','record-corrupt','retained-lock','unknown-file'] as const)('fails closed on %s without changing private business evidence',async issue=>{
    const f=await fixture(),notify=vi.fn(async()=>'requested' as const),original=await fs.readFile(f.status);
    if(issue==='public-root')await fs.chmod(f.stateRoot,0o755);
    if(issue==='status-symlink'){await fs.rename(f.status,join(f.root,'original'));await fs.symlink(join(f.root,'original'),f.status);}
    if(issue==='status-hardlink')await fs.link(f.status,join(f.root,'alias'));
    if(issue==='status-readable')await fs.chmod(f.status,0o644);
    if(issue.startsWith('record-')){await fs.writeFile(join(f.root,'original'),'{}',{mode:0o600});if(issue==='record-symlink')await fs.symlink(join(f.root,'original'),f.record);else if(issue==='record-hardlink')await fs.link(join(f.root,'original'),f.record);else await fs.writeFile(f.record,issue==='record-corrupt'?'{broken':'{}',{mode:issue==='record-readable'?0o644:0o600});}
    if(issue==='retained-lock')await fs.writeFile(f.lock,'unverified sender',{mode:0o600});
    if(issue==='unknown-file')await fs.writeFile(join(f.stateRoot,'foreign.txt'),'keep',{mode:0o600});
    expect((await notifyBackupCycleResult(f.input,{notify})).status).toBe('unavailable');expect(notify).not.toHaveBeenCalled();expect(await fs.readFile(f.status)).toEqual(original);
    if(issue==='retained-lock')expect(await fs.readFile(f.lock,'utf8')).toBe('unverified sender');
  });
  it('keeps a recovery lock if persistence fails after the OS accepted a request; next call never sends again',async()=>{
    const f=await fixture(),notify=vi.fn(async()=>{vi.spyOn(fs,'open').mockRejectedValue(Object.assign(Error('secret'),{code:'ENOSPC'}));return 'requested' as const;});
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unknown',code:'E_NOTIFICATION_STATE_UNVERIFIED'});vi.restoreAllMocks();expect(await exists(f.lock)).toBe(true);expect((await read(f.record)).entries[0].disposition).toBe('pending');
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unknown'});expect(notify).toHaveBeenCalledTimes(1);
  });
  it('refuses changed business status after publishing intent and retains the uncertain notification lock',async()=>{
    const f=await fixture(),notify=vi.fn(async()=>'requested' as const),open=fs.open.bind(fs);
    const publishOpen=vi.spyOn(fs,'open').mockImplementation(async(path:any,...args:any[])=>{
      const h=await (open as any)(path,...args);
      if(path===f.record&&typeof args[0]==='number'&&Boolean(args[0]&constants.O_CREAT)){f.state.error='E_CYCLE_SPACE';await f.save();}
      return h;
    });
    expect(await notifyBackupCycleResult(f.input,{notify})).toMatchObject({status:'unavailable'});publishOpen.mockRestore();expect(notify).not.toHaveBeenCalled();expect(await exists(f.lock)).toBe(true);
  });
});

describe.skipIf(process.platform!=='darwin')('fixed macOS request; mocked spawn only, no system notification',()=>{
  function child(){const c:any=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.kill=vi.fn();return c;}
  it('uses the original fixed executable, script and sanitized environment, and waits for actual close',async()=>{
    const c=child(),spawn=vi.spyOn(childProcess,'spawn').mockReturnValue(c),work=notifyMacBackupFailure();let ended=false;void work.then(()=>{ended=true;});await Promise.resolve();expect(ended).toBe(false);
    c.emit('close',0,null);expect(await work).toBe('requested');expect(spawn).toHaveBeenCalledExactlyOnceWith('/usr/bin/osascript',['-e','display notification "云端备份收取未完成，文件和进度已保留。请查看项目中的备份状态说明。" with title "同舟备份需要检查"'],{shell:false,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},stdio:['ignore','pipe','pipe']});
  });
  it('returns within five seconds even if the killed process never emits close',async()=>{
    vi.useFakeTimers();const c=child();vi.spyOn(childProcess,'spawn').mockReturnValue(c);const work=notifyMacBackupFailure();await vi.advanceTimersByTimeAsync(5000);expect(await work).toBe('unavailable');expect(c.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');c.emit('close',0,null);
  });
  it('counts both outputs without retaining them and stops at 4097 bytes',async()=>{
    const c=child();vi.spyOn(childProcess,'spawn').mockReturnValue(c);const work=notifyMacBackupFailure();c.stdout.write(Buffer.alloc(2048));c.stderr.write(Buffer.alloc(2049));expect(await work).toBe('unavailable');expect(c.kill).toHaveBeenCalledTimes(1);
  });
  it.each(['throw','error','exit'] as const)('returns only unavailable after %s without exposing process content',async mode=>{
    const c=child();vi.spyOn(childProcess,'spawn').mockImplementation(()=>{if(mode==='throw')throw Error('/private/key');return c;});const work=notifyMacBackupFailure();if(mode==='error')c.emit('error',Error('/private/key'));if(mode==='exit')c.emit('close',1,null);expect(await work).toBe('unavailable');
  });
});
