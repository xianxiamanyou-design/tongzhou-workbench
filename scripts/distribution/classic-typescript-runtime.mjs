/** Fixed-Node native TypeScript compatibility for the classic maintenance CLI.
 * Preload with --experimental-transform-types --import this exact file.
 * This resolver is not a sandbox or a maintenance/startup authorization. It
 * never rewrites source, import.meta.url, child processes or filesystem APIs. */
import {lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';
import {verifyPinnedRuntime} from './manifest.mjs';

function fail(){const error=Error('经典维护入口需要准确固定的原生TypeScript运行链；未改用tsx或执行其他程序');error.code='ERR_CLASSIC_TYPESCRIPT_RUNTIME';throw error;}
const sourceRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const namespaces=['scripts/','apps/server/src/','apps/worker/src/','packages/contracts/src/','packages/examples/'];
const owner=process.getuid?.();
const identity=info=>({dev:info.dev,ino:info.ino,birthtimeMs:info.birthtimeMs,uid:info.uid,gid:info.gid,mode:info.mode});
function ordinary(path,directory=false){
  const info=lstatSync(path);
  if(info.isSymbolicLink()||!(directory?info.isDirectory():info.isFile())||info.uid!==owner||info.mode&0o022||!directory&&info.nlink!==1||realpathSync(path)!==path)fail();
  for(let at=dirname(path);;at=dirname(at)){const parent=lstatSync(at);if(!parent.isDirectory()||parent.isSymbolicLink()||realpathSync(at)!==at)fail();if(dirname(at)===at)break;}
  return info;
}
const rootPin=identity(ordinary(sourceRoot,true));
function rootUnchanged(){const now=identity(ordinary(sourceRoot,true));if(Object.keys(rootPin).some(key=>rootPin[key]!==now[key]))fail();}
function knownSource(path){
  const name=relative(sourceRoot,path).split(sep).join('/');
  return !!name&&!isAbsolute(name)&&!name.split('/').some(part=>!part||part==='..'||part.startsWith('.')||part==='node_modules')&&namespaces.some(prefix=>name.startsWith(prefix));
}
function sourceFile(path){if(!knownSource(path))fail();rootUnchanged();ordinary(path);}
function missing(path){try{lstatSync(path);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}}

if(owner===undefined||process.versions.node!=='24.16.0'||process.features.typescript!=='transform'||!['arm64','x64'].includes(process.arch)||process.platform!=='darwin')fail();
ordinary(fileURLToPath(import.meta.url));
await verifyPinnedRuntime(process.execPath,`${process.platform}-${process.arch}`);
rootUnchanged();

registerHooks({resolve(specifier,context,nextResolve){
  const parentURL=context.parentURL;
  // npm libraries and all unrelated Node specifiers keep Node's own loader.
  // In particular, this never strips TypeScript inside node_modules, resolves
  // aliases/extensionless imports, or offers an arbitrary root/program option.
  if(!parentURL?.startsWith('file:')||!/^\.{1,2}\//.test(specifier)||!specifier.endsWith('.js'))return nextResolve(specifier,context);
  const parent=fileURLToPath(parentURL);if(!knownSource(parent))return nextResolve(specifier,context);
  if(/[\\?#\x00-\x1f\x7f]/.test(specifier))fail();
  const javascript=new URL(specifier,parentURL),path=fileURLToPath(javascript);
  if(javascript.protocol!=='file:'||javascript.search||javascript.hash||!knownSource(path))fail();sourceFile(parent);
  try{
    const normal=nextResolve(specifier,context);
    sourceFile(path);if(normal.url!==javascript.href)fail();return normal;
  }catch(error){
    // Do not conceal syntax/package/permission errors, directory imports, or a
    // different missing module. Existing JS always wins; no catch-all rewrite.
    if(error.code!=='ERR_MODULE_NOT_FOUND'||error.url!==javascript.href||!missing(path))throw error;
    const typescript=path.slice(0,-3)+'.ts';sourceFile(typescript);
    const native=nextResolve(pathToFileURL(typescript).href,context);
    sourceFile(parent);sourceFile(typescript);if(native.url!==pathToFileURL(typescript).href)fail();return native;
  }
}});
