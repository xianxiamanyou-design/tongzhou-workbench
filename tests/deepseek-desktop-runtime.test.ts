import {afterEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {inspectDeepSeekConfigurationRuntime} from '../apps/server/src/deepseek-config-runtime.mjs';

const roots:string[]=[],version='0.2.1-rc.2';
const names=['dsh','dsh-mcp-client','dsh-tools','dsh-system-prompt'];
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
afterEach(()=>{vi.restoreAllMocks();syncBuiltinESMExports();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function fixture(){
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'同舟 DSH 桌面 空格-')));roots.push(root);
  const profilePath=join(root,'配置 中文 空格'),archivePath=join(root,'DeepSeek 测试.app/Contents/Resources/app.asar');
  fs.mkdirSync(profilePath,{mode:0o700});fs.mkdirSync(join(archivePath,'..'),{recursive:true,mode:0o700});
  fs.writeFileSync(join(profilePath,'package.json'),JSON.stringify({private:true,dsh:{profile:{bundles:[]}}}),{mode:0o600});
  const files:Record<string,Buffer>={};const json=(path:string,value:unknown)=>{files[path]=Buffer.from(JSON.stringify(value));};
  json('package.json',{name:'@deepseek-ai/dsh-desktop',version,main:'lib/main.js',dshDesktopAppId:'com.deepseek.dsh'});
  files['lib/main.js']=Buffer.from('throw Error("MUST_NOT_EXECUTE_DESKTOP");');
  json('dsh/desktop-runtime.json',{schemaVersion:1,platform:process.platform,arch:process.arch,release:{version},sharedPackages:names.map(n=>({name:'@deepseek-ai/'+n,version,path:'node_modules/@deepseek-ai/'+n}))});
  for(const n of names){
    const dir='dsh/node_modules/@deepseek-ai/'+n;
    json(dir+'/package.json',{name:'@deepseek-ai/'+n,version,main:'lib/index.js',
      ...(n==='dsh'?{bin:{dsh:'lib/index.js'},dependencies:{'@deepseek-ai/dsh-mcp-client':version}}:{}),
      ...(n==='dsh-mcp-client'?{peerDependencies:{'@deepseek-ai/dsh-tools':version,'@deepseek-ai/dsh-system-prompt':version}}:{})});
    files[dir+'/lib/index.js']=Buffer.from('throw Error("MUST_NOT_EXECUTE_VENDOR");');
  }
  // No third-party runtime imported: this writes only a documented ASAR/Pickle
  // envelope around inert fixture bytes, with real per-member digests.
  function write(change?:(tree:any)=>void,corrupt?:(buffer:Buffer)=>void){
    const tree:any={files:{}},parts:Buffer[]=[];let offset=0;
    for(const [path,bytes] of Object.entries(files)){
      const segments=path.split('/'),name=segments.pop()!;let dir=tree;
      for(const c of segments)dir=dir.files[c]??=( {files:{}} );
      dir.files[name]={size:bytes.length,offset:String(offset),integrity:{algorithm:'SHA256',hash:sha(bytes),blockSize:4*1024*1024,blocks:[sha(bytes)]}};
      offset+=bytes.length;parts.push(bytes);
    }
    change?.(tree);const encoded=Buffer.from(JSON.stringify(tree)),headerSize=8+Math.ceil(encoded.length/4)*4;
    const lead=Buffer.alloc(8+headerSize);lead.writeUInt32LE(4);lead.writeUInt32LE(headerSize,4);lead.writeUInt32LE(headerSize-4,8);lead.writeUInt32LE(encoded.length,12);encoded.copy(lead,16);
    const bytes=Buffer.concat([lead,...parts]);corrupt?.(bytes);fs.writeFileSync(archivePath,bytes,{mode:0o600});return bytes;
  }
  write();const options={profilePath,runtimeManifestPath:archivePath};
  return {root,profilePath,archivePath,files,json,write,run:()=>inspectDeepSeekConfigurationRuntime(options)};
}
const reject=(fn:()=>unknown,code='TZ_CONFIG_PLUGIN_UNVERIFIED')=>expect(fn).toThrowError(expect.objectContaining({diagnosticCode:code}));
const member=(tree:any,path:string)=>path.split('/').reduce((o,p)=>o.files[p],tree);

describe.skipIf(process.platform!=='darwin')('macOS DSH packaged desktop metadata, not activation',()=>{
  it('reads only the selected archive and profile declaration, retaining private settings and reporting not loaded',()=>{
    const f=fixture(),secret=join(f.profilePath,'.env');fs.writeFileSync(secret,'DO_NOT_READ_PRIVATE_PROFILE');
    const open=fs.openSync,opened:string[]=[];
    vi.spyOn(fs,'openSync').mockImplementation(((p:any,...args:any[])=>{opened.push(String(p));return (open as any)(p,...args);}) as any);syncBuiltinESMExports();
    const r=f.run();expect(new Set(opened)).toEqual(new Set([f.archivePath,join(f.profilePath,'package.json')]));
    expect(r).toMatchObject({kind:'static-package-metadata',loaded:false,publisherVerified:false,runtime:{version},desktop:{layout:'macos-asar',version,archivePath:f.archivePath}});
    expect(r.packages.map(p=>p.name)).toEqual(names.slice(1).map(n=>'@deepseek-ai/'+n));
    expect(r.desktop?.archiveSha256).toBe(sha(fs.readFileSync(f.archivePath)));expect(JSON.stringify(r)).not.toContain('DO_NOT_READ');
  });
  it('never substitutes a bundled component for a local profile override',()=>{
    const f=fixture();fs.mkdirSync(join(f.profilePath,'node_modules/@deepseek-ai/dsh-mcp-client'),{recursive:true});reject(f.run);
  });
  it.each(['wrong-name','wrong-app-id','wrong-version','wrong-platform','wrong-arch','duplicate-component','missing-component','component-version'])('rejects inconsistent desktop release %s',which=>{
    const f=fixture();const change=(p:string,fn:(v:any)=>void)=>{const v=JSON.parse(f.files[p].toString());fn(v);f.json(p,v);};
    if(which==='wrong-name')change('package.json',v=>v.name='other');
    if(which==='wrong-app-id')change('package.json',v=>v.dshDesktopAppId='other');
    if(which==='wrong-version')change('package.json',v=>v.version='9.0.0');
    if(which==='wrong-platform')change('dsh/desktop-runtime.json',v=>v.platform='other');
    if(which==='wrong-arch')change('dsh/desktop-runtime.json',v=>v.arch='other');
    if(which==='duplicate-component')change('dsh/desktop-runtime.json',v=>v.sharedPackages.push(v.sharedPackages[0]));
    if(which==='missing-component')change('dsh/desktop-runtime.json',v=>v.sharedPackages.shift());
    if(which==='component-version')change('dsh/node_modules/@deepseek-ai/dsh-mcp-client/package.json',v=>v.version='9.0.0');
    f.write();reject(f.run);
  });
  it.each(['link','unpacked','offset','overlap','large-member','digest','truncated','large-header','bad-pickle','escape-entry','invalid-json'])('rejects ambiguous or tampered archive %s',which=>{
    const f=fixture(),target='dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js';
    if(which==='escape-entry'){const p='dsh/node_modules/@deepseek-ai/dsh-mcp-client/package.json';const v=JSON.parse(f.files[p].toString());v.main='../../outside.js';f.json(p,v);}
    if(which==='invalid-json')f.files['package.json']=Buffer.from('{broken');
    f.write(tree=>{
      const m=member(tree,target);
      if(which==='link')m.link='lib/main.js';
      if(which==='unpacked')m.unpacked=true;
      if(which==='offset')m.offset='9007199254740992';
      if(which==='overlap')m.offset=member(tree,'lib/main.js').offset;
      if(which==='large-member')m.size=17*1024*1024;
      if(which==='digest')m.integrity.hash='0'.repeat(64);
    },b=>{
      if(which==='large-header')b.writeUInt32LE(9*1024*1024,4);
      if(which==='bad-pickle')b.writeUInt32LE(0,8);
    });
    if(which==='truncated')fs.truncateSync(f.archivePath,100);
    reject(f.run);
  });
  it.each(['symlink','hardlink','writable'])('rejects unsafe archive identity %s',which=>{
    const f=fixture();
    if(which==='symlink'){fs.renameSync(f.archivePath,f.archivePath+'.original');fs.symlinkSync(f.archivePath+'.original',f.archivePath);}
    if(which==='hardlink')fs.linkSync(f.archivePath,join(f.root,'alias.asar'));
    if(which==='writable')fs.chmodSync(f.archivePath,0o666);
    reject(f.run);
  });
  it('rejects archive replacement during inspection',()=>{
    const f=fixture(),read=fs.readSync;let changed=false;
    vi.spyOn(fs,'readSync').mockImplementation(((fd:any,...args:any[])=>{const n=(read as any)(fd,...args);if(!changed&&fs.fstatSync(fd).ino===fs.statSync(f.archivePath).ino){changed=true;fs.appendFileSync(f.archivePath,'changed');}return n;}) as any);syncBuiltinESMExports();
    reject(f.run);expect(changed).toBe(true);
  });
  it.each(['new-override','replaced-profile'])('rechecks the selected profile after archive hashing: %s',which=>{
    const f=fixture(),read=fs.readSync;let changed=false;
    vi.spyOn(fs,'readSync').mockImplementation(((fd:any,b:Buffer,...args:any[])=>{
      const n=(read as any)(fd,b,...args);
      if(!changed&&b.length===1024*1024){changed=true;
        if(which==='new-override')fs.mkdirSync(join(f.profilePath,'node_modules/@deepseek-ai/dsh-tools'),{recursive:true});
        else{fs.renameSync(f.profilePath,f.profilePath+'-original');fs.mkdirSync(f.profilePath);fs.copyFileSync(join(f.profilePath+'-original','package.json'),join(f.profilePath,'package.json'));}
      }return n;
    }) as any);syncBuiltinESMExports();reject(f.run);expect(changed).toBe(true);
  });
  it('reports a missing required packed entry without consulting unpacked files',()=>{
    const f=fixture();delete f.files['dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js'];f.write();reject(f.run,'TZ_CONFIG_PLUGIN_MISSING');
  });
});
