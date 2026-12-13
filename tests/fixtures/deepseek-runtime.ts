/** Synthetic package metadata only; no executable vendor code or credentials. */
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
export function syntheticDeepSeekProfile(directory:string){
  mkdirSync(directory,{recursive:true,mode:0o700});
  writeFileSync(join(directory,'package.json'),JSON.stringify({private:true,dsh:{profile:{bundles:[]}}}),{mode:0o600});
}
export function syntheticDeepSeekRuntime(root:string){
  const scope=join(root,'node_modules','@deepseek-ai'),version='0.2.0-rc.2';
  for(const short of ['dsh','dsh-mcp-client','dsh-tools','dsh-system-prompt']){
    const directory=join(scope,short);mkdirSync(join(directory,'lib'),{recursive:true,mode:0o700});
    writeFileSync(join(directory,'package.json'),JSON.stringify({name:'@deepseek-ai/'+short,version,type:'module',main:'lib/index.js',exports:{'.':'./lib/index.js','./package.json':'./package.json'},
      ...(short==='dsh'?{bin:{dsh:'lib/index.js'},dependencies:{'@deepseek-ai/dsh-mcp-client':version}}:{}),
      ...(short==='dsh-mcp-client'?{peerDependencies:{'@deepseek-ai/dsh-tools':version,'@deepseek-ai/dsh-system-prompt':version}}:{})}),{mode:0o600});
    writeFileSync(join(directory,'lib/index.js'),'throw Error("SYNTHETIC_MODULE_MUST_NEVER_EXECUTE");\n',{mode:0o600});
  }
  return join(scope,'dsh','package.json');
}
