/** Explicit local offline standalone maintenance. No account/profile is opened.
 * Prepared-source builds use the preparer's live in-process capability; this
 * CLI deliberately accepts no prepared-source path, receipt or JSON authority. */
import { resolve } from 'node:path';
import { rebuildZCodeHost } from './distribution/zcode-host-rebuild.js';
process.umask(0o077);
const names=['--public-sdk-root','--runtime-host-root','--output-root'] as const;
const allArgs=process.argv.slice(2),resumePreparedCopy=allArgs[0]==='--resume-prepared-copy';
const args=resumePreparedCopy?allArgs.slice(1):allArgs,values=new Map<string,string>();
for(let i=0;i<args.length;i+=2) {
  if(!names.includes(args[i] as any)||!args[i+1]||values.has(args[i]))throw Error('需要三个准确本机路径；不接受其他参数');
  values.set(args[i],args[i+1]);
}
if(values.size!==3)throw Error('需要 --public-sdk-root、--runtime-host-root、--output-root；已有候选不能重放');
const result=await rebuildZCodeHost({platformRoot:resolve(import.meta.dirname,'..'),publicSdkRoot:values.get(names[0])!,
  runtimeHostRoot:values.get(names[1])!,outputRoot:values.get(names[2])!,...(resumePreparedCopy?{resumePreparedCopy:true}:{})});
console.log(JSON.stringify(result));
