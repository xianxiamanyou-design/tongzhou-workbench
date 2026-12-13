import {afterEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {inspectDeepSeekConfigurationRuntime} from '../apps/server/src/deepseek-config-runtime.mjs';

const roots:string[]=[],version='0.2.0-rc.2',mcp='@deepseek-ai/dsh-mcp-client',tools='@deepseek-ai/dsh-tools',prompt='@deepseek-ai/dsh-system-prompt';
afterEach(()=>{vi.restoreAllMocks();syncBuiltinESMExports();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function fixture(){
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'同舟 DSH 静态 空格-')));roots.push(root);
  const profilePath=join(root,'选定 profile'),installation=join(root,'选定 runtime'),modules=join(installation,'node_modules');
  fs.mkdirSync(profilePath,{mode:0o700});
  fs.writeFileSync(join(profilePath,'package.json'),JSON.stringify({private:true,dsh:{profile:{bundles:[]}}}),{mode:0o600});
  const pkg=(name:string,options:Record<string,unknown>={},local=false)=>{
    const directory=join(local?join(profilePath,'node_modules'):modules,...name.split('/')),manifestPath=join(directory,'package.json');
    fs.mkdirSync(join(directory,'lib'),{recursive:true,mode:0o700});
    fs.writeFileSync(join(directory,'lib/index.js'),'throw new Error("VENDOR_MODULE_MUST_NOT_EXECUTE");\n',{mode:0o600});
    fs.writeFileSync(manifestPath,JSON.stringify({name,version,exports:{'.':{types:'./lib/types.d.ts',default:'./lib/index.js'}},...options}),{mode:0o600});
    return {directory,manifestPath,entry:join(directory,'lib/index.js')};
  };
  const runtime=pkg('@deepseek-ai/dsh',{bin:{dsh:'lib/index.js'},dependencies:{[mcp]:version}});
  const plugin=pkg(mcp,{peerDependencies:{[tools]:version,[prompt]:version}}),tool=pkg(tools),systemPrompt=pkg(prompt);
  const options={profilePath,runtimeManifestPath:runtime.manifestPath};
  return {root,profilePath,installation,modules,runtime,plugin,tool,systemPrompt,options,pkg,run:()=>inspectDeepSeekConfigurationRuntime(options)};
}
const code=(operation:()=>unknown,wanted:string)=>{try{operation();throw Error('expected rejection');}catch(error:any){expect(error.diagnosticCode).toBe(wanted);}};
const rewrite=(file:string,update:(value:any)=>void)=>{const data=JSON.parse(fs.readFileSync(file,'utf8'));update(data);fs.writeFileSync(file,JSON.stringify(data));};

describe('DSH fixed static package availability, not loading or publisher trust',()=>{
  it('reads only the four named manifests and static files, preserving profile settings',()=>{
    const f=fixture();fs.writeFileSync(join(f.profilePath,'.env'),'SYNTHETIC_SECRET=DO_NOT_READ');fs.writeFileSync(join(f.profilePath,'cordis.patch.yml'),'SYNTHETIC_CONFIG=DO_NOT_READ');
    const originalOpen=fs.openSync,opened:string[]=[],expected=[join(f.profilePath,'package.json'),...[f.runtime,f.plugin,f.tool,f.systemPrompt].flatMap(p=>[p.manifestPath,p.entry])];
    vi.spyOn(fs,'openSync').mockImplementation(((file:any,...args:any[])=>{opened.push(String(file));expect(expected).toContain(String(file));return (originalOpen as any)(file,...args);}) as any);syncBuiltinESMExports();
    const result=f.run();
    expect(result).toMatchObject({kind:'static-package-metadata',profilePath:f.profilePath,loaded:false,publisherVerified:false,runtime:{name:'@deepseek-ai/dsh',version}});
    expect(result.packages.map(p=>p.name)).toEqual([mcp,tools,prompt]);
    expect(result.packages.every(p=>p.source==='installation'&&p.manifestSha256.length===64&&p.entrySha256.length===64)).toBe(true);
    expect(new Set(opened)).toEqual(new Set(expected));expect(JSON.stringify(result)).not.toContain('SYNTHETIC');
    vi.restoreAllMocks();syncBuiltinESMExports();expect(fs.readFileSync(join(f.profilePath,'cordis.patch.yml'),'utf8')).toBe('SYNTHETIC_CONFIG=DO_NOT_READ');
  });
  it('supports the official runtime bin-only layout without resolving a package main export',()=>{
    const f=fixture();rewrite(f.runtime.manifestPath,p=>{delete p.exports;delete p.main;});
    expect(f.run().runtime.entryPath).toBe(f.runtime.entry);
  });
  it.each(['absent','ordinary-package','invalid-bundles'])('rejects an uninitialized or non-profile folder: %s',which=>{
    const f=fixture(),file=join(f.profilePath,'package.json');
    if(which==='absent')fs.unlinkSync(file);
    if(which==='ordinary-package')fs.writeFileSync(file,'{"name":"ordinary-project"}');
    if(which==='invalid-bundles')fs.writeFileSync(file,'{"dsh":{"profile":{"bundles":"invalid"}}}');
    code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it('selects profile-local packages first and never substitutes a fallback for an invalid override',()=>{
    const f=fixture(),local=f.pkg(mcp,{peerDependencies:{[tools]:version,[prompt]:version}},true);
    expect(f.run().packages[0]).toMatchObject({source:'profile',manifestPath:local.manifestPath});
    rewrite(local.manifestPath,p=>{p.version='9.0.0';});
    code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it('does not treat absent/invalid runtime anchors as confirmed missing plugins',()=>{
    const f=fixture();code(()=>inspectDeepSeekConfigurationRuntime({profilePath:f.profilePath}),'TZ_CONFIG_PLUGIN_UNVERIFIED');
    code(()=>inspectDeepSeekConfigurationRuntime({...f.options,runtimeManifestPath:join(f.root,'unknown','package.json')}),'TZ_CONFIG_PLUGIN_UNVERIFIED');
    fs.unlinkSync(f.runtime.manifestPath);code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it('reports confirmed missing package and entry distinctly, without searching ancestors',()=>{
    const f=fixture();fs.rmSync(f.plugin.directory,{recursive:true});
    const unrelated=join(f.root,'node_modules','@deepseek-ai','dsh-mcp-client');fs.mkdirSync(unrelated,{recursive:true});fs.writeFileSync(join(unrelated,'package.json'),JSON.stringify({name:mcp,version}));
    code(f.run,'TZ_CONFIG_PLUGIN_MISSING');
    f.pkg(mcp,{peerDependencies:{[tools]:version,[prompt]:version}});fs.unlinkSync(f.tool.entry);code(f.run,'TZ_CONFIG_PLUGIN_MISSING');
  });
  it.each(['runtime-name','plugin-name','plugin-version','runtime-declaration','peer-declaration'])('rejects unverifiable exact identity: %s',which=>{
    const f=fixture();
    if(which==='runtime-name')rewrite(f.runtime.manifestPath,p=>{p.name='other';});
    if(which==='plugin-name')rewrite(f.plugin.manifestPath,p=>{p.name='other';});
    if(which==='plugin-version')rewrite(f.plugin.manifestPath,p=>{p.version='9.0.0';});
    if(which==='runtime-declaration')rewrite(f.runtime.manifestPath,p=>{p.dependencies[mcp]='^0.2.0';});
    if(which==='peer-declaration')rewrite(f.plugin.manifestPath,p=>{delete p.peerDependencies[tools];});
    code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it.each(['../../outside.js','/absolute.js','./lib/*.js','./lib\\index.js'])('rejects escaping or dynamic entry %s',entry=>{
    const f=fixture();rewrite(f.plugin.manifestPath,p=>{p.exports={'.':entry};});code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it('accepts static import/default and main only when they select a bounded file',()=>{
    const f=fixture();rewrite(f.plugin.manifestPath,p=>{p.exports={'.':{import:{default:'./lib/index.js'},default:'./lib/nonselected.js'}};});
    expect(f.run().packages[0].entryPath).toBe(f.plugin.entry);
    rewrite(f.plugin.manifestPath,p=>{delete p.exports;p.main='lib/index.js';});expect(f.run().packages[0].entryPath).toBe(f.plugin.entry);
    rewrite(f.plugin.manifestPath,p=>{p.exports={'.':{node:'./lib/index.js',default:'./lib/index.js'}};});code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it.each(['manifest','entry','package-directory','hardlink','oversized','malformed-json'])('blocks unsupported files without execution: %s',which=>{
    const f=fixture();
    if(which==='manifest'){fs.renameSync(f.plugin.manifestPath,f.plugin.manifestPath+'.original');fs.symlinkSync(f.plugin.manifestPath+'.original',f.plugin.manifestPath);}
    if(which==='entry'){fs.renameSync(f.plugin.entry,f.plugin.entry+'.original');fs.symlinkSync(f.plugin.entry+'.original',f.plugin.entry);}
    if(which==='package-directory'){fs.renameSync(f.plugin.directory,f.plugin.directory+'-original');fs.symlinkSync(f.plugin.directory+'-original',f.plugin.directory);}
    if(which==='hardlink')fs.linkSync(f.plugin.manifestPath,join(f.root,'copy.json'));
    if(which==='oversized')fs.writeFileSync(f.plugin.manifestPath,' '.repeat(256*1024+1));
    if(which==='malformed-json')fs.writeFileSync(f.plugin.manifestPath,'{bad');
    code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');
  });
  it('rejects a manifest changed during its own bounded read',()=>{
    const f=fixture(),original=fs.readSync;let changed=false;
    vi.spyOn(fs,'readSync').mockImplementation(((fd:any,...args:any[])=>{
      const result=(original as any)(fd,...args);
      if(!changed&&fs.fstatSync(fd).ino===fs.statSync(f.plugin.manifestPath).ino){changed=true;fs.appendFileSync(f.plugin.manifestPath,' ');}
      return result;
    }) as any);syncBuiltinESMExports();
    code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');expect(changed).toBe(true);
  });
  it('rechecks the runtime after support package inspection',()=>{
    const f=fixture(),original=fs.readSync;let changed=false;
    vi.spyOn(fs,'readSync').mockImplementation(((fd:any,...args:any[])=>{
      const result=(original as any)(fd,...args);
      if(!changed&&fs.fstatSync(fd).ino===fs.statSync(f.systemPrompt.entry).ino){changed=true;fs.appendFileSync(f.runtime.entry,'// concurrent update');}
      return result;
    }) as any);syncBuiltinESMExports();
    code(f.run,'TZ_CONFIG_PLUGIN_UNVERIFIED');expect(changed).toBe(true);
  });
});
