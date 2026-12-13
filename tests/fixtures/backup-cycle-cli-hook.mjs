/** Test-only preload: the actual cycle CLI keeps all production persistence,
 * crypto, restore and TLS paths. Only SSH is replaced with this bounded local
 * reader; process observations never contain key contents or backup bytes. */
import fs from 'node:fs/promises';
import {appendFileSync,readFileSync} from 'node:fs';
import {registerHooks,syncBuiltinESMExports} from 'node:module';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
// These are the actual offline checks. Only the network transport is replaced.
export {validateSshBackupTransportConfiguration,inspectSshBackupTransport} from '../../scripts/cloud-backup-ssh-transport.mjs';

const configuration=JSON.parse(readFileSync(process.env.TONGZHOU_SYNTHETIC_CYCLE_FIXTURE,'utf8'));
if(process.argv[1]!==configuration.cli)throw Error('synthetic cycle preload requires the exact real CLI');
const record=value=>appendFileSync(configuration.observations,JSON.stringify({pid:process.pid,...value})+'\n',{mode:0o600});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
record({kind:'cli-start',command:process.argv[2]});
const spawn=childProcess.spawn.bind(childProcess);
childProcess.spawn=(executable,args,options)=>{
  // Any accidental SSH, notification or shell call is refused in the fixture.
  if(![configuration.python,process.execPath].includes(executable)){
    record({kind:'blocked-child',executable});
    throw Error('synthetic cycle refused unrelated child');
  }
  record({kind:'verification-child',executable,args});
  return spawn(executable,args,options);
};
syncBuiltinESMExports();
registerHooks({resolve(specifier,context,nextResolve){
  const resolved=nextResolve(specifier,context);
  return resolved.url===pathToFileURL(configuration.transport).href?{...resolved,url:import.meta.url,shortCircuit:true}:resolved;
}});

export async function createSshBackupTransport(_trusted,{signal}={}){
  if(signal?.aborted)throw Error('synthetic request aborted');
  record({kind:'transport-connect'});
  const descriptorBytes=await fs.readFile(configuration.descriptor),descriptor=JSON.parse(descriptorBytes),
    ciphertext=await fs.readFile(configuration.cipher),identityKeys=['dev','ino','size','mode','uid','gid','nlink','mtimeNs','ctimeNs'];
  let closed=false;
  return {
    async close(){closed=true;record({kind:'transport-close'});return {exitCode:0,signal:null};},
    async request(request){
      if(closed||signal?.aborted)throw Error('synthetic request after close');
      record({kind:'transport-'+request.op,...(request.op==='read'?{offset:request.offset,length:request.length}:{})});
      if(request.op==='list')return {format:'tongzhou-encrypted-backup-delivery-reader-list-v1',items:[{
        itemId:descriptor.itemId,descriptorSha256:hash(descriptorBytes),envelopeBytes:ciphertext.length,envelopeSha256:hash(ciphertext),
      }],nextAfter:descriptor.itemId};
      if(request.op==='describe'){
        const metadata=await fs.lstat(configuration.cipher,{bigint:true});
        return {format:'tongzhou-encrypted-backup-delivery-reader-description-v1',descriptor,
          descriptorBase64:descriptorBytes.toString('base64'),descriptorSha256:hash(descriptorBytes),
          fileIdentity:Object.fromEntries(identityKeys.map(key=>[key,String(metadata[key])]))};
      }
      if(request.op!=='read'||!Number.isSafeInteger(request.offset)||!Number.isSafeInteger(request.length)||request.offset<0||request.length<1||request.length>262144)throw Error('invalid synthetic reader request');
      const bytes=ciphertext.subarray(request.offset,request.offset+request.length);
      return {format:'tongzhou-encrypted-backup-delivery-reader-chunk-v1',itemId:descriptor.itemId,
        descriptorSha256:request.descriptorSha256,fileIdentity:request.fileIdentity,offset:request.offset,
        length:request.length,dataBase64:bytes.toString('base64'),chunkSha256:hash(bytes)};
    },
  };
}
