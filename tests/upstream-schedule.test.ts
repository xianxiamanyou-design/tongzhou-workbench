import {afterEach,it,expect,vi} from 'vitest';
import {scheduleUpstreamChecks} from '../apps/server/src/upstream-schedule.js';
afterEach(()=>vi.useRealTimers());
const day=24*60*60*1000;
it('在线每天一次；打开页面或关闭服务不会额外触发，模拟环境停用',async()=>{
 vi.useFakeTimers();const refresh=vi.fn(async()=>{}),close=scheduleUpstreamChecks(refresh,true);
 expect(refresh).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(day);expect(refresh).toHaveBeenCalledTimes(1);
 close();await vi.advanceTimersByTimeAsync(day*2);expect(refresh).toHaveBeenCalledTimes(1);
 const disabled=scheduleUpstreamChecks(refresh,false);await vi.advanceTimersByTimeAsync(day);expect(refresh).toHaveBeenCalledTimes(1);disabled();
});
it('发现失败不即时重试，未完成的检查不重入',async()=>{
 vi.useFakeTimers();let resolve:()=>void=()=>{};const refresh=vi.fn(()=>new Promise<void>(r=>{resolve=r;})),close=scheduleUpstreamChecks(refresh,true);
 await vi.advanceTimersByTimeAsync(day*2);expect(refresh).toHaveBeenCalledTimes(1);resolve();await Promise.resolve();await Promise.resolve();
 refresh.mockRejectedValue(Error('offline'));await vi.advanceTimersByTimeAsync(day);expect(refresh).toHaveBeenCalledTimes(2);
 await vi.advanceTimersByTimeAsync(60000);expect(refresh).toHaveBeenCalledTimes(2);close();
});
