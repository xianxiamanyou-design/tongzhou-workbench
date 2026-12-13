/** Informational daily discovery while this service is online. No catch-up loops. */
export function scheduleUpstreamChecks(refresh:()=>Promise<unknown>,enabled:boolean){
 if(!enabled)return()=>{};
 let closed=false,busy=false;
 const timer=setInterval(()=>{
  if(closed||busy)return;
  busy=true;
  void refresh().catch(()=>{/* Bounded discovery records unknown/stale; never installs or retries. */}).finally(()=>{busy=false;});
 },24*60*60*1000);
 timer.unref();
 return()=>{closed=true;clearInterval(timer);};
}
