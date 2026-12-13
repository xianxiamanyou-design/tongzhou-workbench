import {expect,it} from 'vitest';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {runDistributionCommand} from '../scripts/distribution/control.mjs';
import {releaseTargets,verifyPinnedNpm,type ReleaseTarget} from '../scripts/distribution/manifest.mjs';

const supported=releaseTargets.includes(`${process.platform}-${process.arch}` as ReleaseTarget);

// Authenticate the actual pinned npm, then make one synthetic local registry
// connection reset. No public registry, user config, Agent or model is used.
it.runIf(supported)('reports a real pinned npm download reset through the production diagnostic boundary',async()=>{
  expect(process.versions.node).toBe('24.16.0');
  const npm=await verifyPinnedNpm(process.execPath,`${process.platform}-${process.arch}` as ReleaseTarget);
  const parent=resolve('.local/validation-setup-diagnostics');await mkdir(parent,{recursive:true,mode:0o700});
  const root=await realpath(await mkdtemp(join(parent,'真实 npm 中文 ')));
  let requests=0,closed=false;
  const registry=createServer(request=>{requests++;request.socket.destroy();});
  try {
    await new Promise<void>((accept,reject)=>{registry.once('error',reject);registry.listen(0,'127.0.0.1',accept);});
    const address=registry.address();if(!address||typeof address==='string')throw Error('Synthetic registry did not listen');
    const origin=`http://127.0.0.1:${address.port}`,name='synthetic-network-dependency';
    const dependencies={[name]:'1.0.0'};
    await writeFile(join(root,'package.json'),JSON.stringify({name:'synthetic-npm-diagnostic',version:'1.0.0',private:true,dependencies}));
    await writeFile(join(root,'package-lock.json'),JSON.stringify({name:'synthetic-npm-diagnostic',version:'1.0.0',lockfileVersion:3,requires:true,packages:{
      '':{name:'synthetic-npm-diagnostic',version:'1.0.0',dependencies},
      [`node_modules/${name}`]:{version:'1.0.0',resolved:`${origin}/${name}.tgz`,integrity:'sha512-'+createHash('sha512').update('SYNTHETIC_NOT_DOWNLOADED').digest('base64')},
    }}));
    const userconfig=join(root,'empty-user-config'),globalconfig=join(root,'empty-global-config');
    await writeFile(userconfig,'');await writeFile(globalconfig,'');
    const env:NodeJS.ProcessEnv={PATH:dirname(process.execPath),HOME:join(root,'home'),USERPROFILE:join(root,'home'),
      ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:process.env.TEMP,TMP:process.env.TMP}:{}),
      npm_config_cache:join(root,'cache'),npm_config_registry:origin,npm_config_userconfig:userconfig,npm_config_globalconfig:globalconfig,
      npm_config_update_notifier:'false',npm_config_fetch_retries:'0',npm_config_fetch_timeout:'1000'};
    let failure:Error|undefined;
    try {
      await runDistributionCommand(process.execPath,[npm,'--prefix',root,'ci','--ignore-scripts','--include=dev','--include=optional','--no-audit','--no-fund','--loglevel=http','--color=false'],root,env,1024*1024,false,true);
    } catch(error) {failure=error as Error;}
    // This boundary settles only on actual child close (or failed spawn).
    closed=true;
    expect(requests).toBe(1);
    expect(failure?.message).toContain('TZ_SETUP_NETWORK');
    expect(failure?.message).not.toContain(origin);
    expect(await readFile(userconfig,'utf8')).toBe('');expect(await readFile(globalconfig,'utf8')).toBe('');
  } finally {
    await new Promise<void>((accept,reject)=>registry.close(error=>error?reject(error):accept()));
    if(closed)await rm(root,{recursive:true,force:true});
  }
},30000);
