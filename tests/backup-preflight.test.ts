import {afterEach,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import https from 'node:https';
import net from 'node:net';
import {syncBuiltinESMExports} from 'node:module';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {rootCertificates} from 'node:tls';

const ssh=await import(new URL('../scripts/cloud-backup-ssh-transport.mjs',import.meta.url).href);
const confirmation=await import(new URL('../scripts/cloud-backup-confirmation.mjs',import.meta.url).href);
const sha=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const roots:string[]=[];
let rsaPrivate:Buffer,signPrivate:Buffer,signPublic:string,recipient:string,signer:string;
let guards:ReturnType<typeof vi.spyOn>[]=[];
beforeAll(()=>{
  const rsa=generateKeyPairSync('rsa',{modulusLength:3072}),ed=generateKeyPairSync('ed25519');
  rsaPrivate=Buffer.from(rsa.privateKey.export({format:'pem',type:'pkcs8'}));signPrivate=Buffer.from(ed.privateKey.export({format:'pem',type:'pkcs8'}));
  signPublic=String(ed.publicKey.export({format:'pem',type:'spki'}));recipient=sha(rsa.publicKey.export({format:'der',type:'spki'}));signer=sha(ed.publicKey.export({format:'der',type:'spki'}));
});
beforeEach(()=>{
  const forbidden=()=>{throw Error('Preflight must not spawn or connect');};
  guards=[vi.spyOn(childProcess,'spawn').mockImplementation(forbidden),vi.spyOn(https,'request').mockImplementation(forbidden),vi.spyOn(net,'connect').mockImplementation(forbidden),vi.spyOn(net,'createConnection').mockImplementation(forbidden)];
  syncBuiltinESMExports();
});
afterEach(async()=>{
  try{for(const guard of guards)expect(guard).not.toHaveBeenCalled();}
  finally{vi.restoreAllMocks();syncBuiltinESMExports();for(const root of roots.splice(0))await fs.rm(root,{recursive:true,force:true});}
});
async function pin(path:string){const sum=createHash('sha256');for await(const bytes of createReadStream(path))sum.update(bytes);return {path,sha256:sum.digest('hex')};}
async function fixture(){
  // SSH's existing credential-path contract requires an ASCII private path.
  // Every file below is disposable synthetic test data; no real credential is read.
  const root=await fs.mkdtemp(join(homedir(),'.tongzhou-synthetic-backup-preflight-'));roots.push(root);await fs.chmod(root,0o700);
  for(const name of ['ssh','keys','received','work','receipts','acks'])await fs.mkdir(join(root,name),{mode:0o700});
  const privateIdentityPath=join(root,'ssh/identity'),knownHostsPath=join(root,'ssh/known_hosts'),host='# SYNTHETIC host record, no remote authentication\n';
  await fs.writeFile(privateIdentityPath,'SYNTHETIC private identity must never be read\n',{mode:0o600});await fs.writeFile(knownHostsPath,host,{mode:0o600});
  const transport={format:'tongzhou-backup-ssh-transport-v2',host:'192.0.2.1',port:22,user:'tongzhou-backup-pull',hostKeyAlias:'tongzhou-backup-cloud',privateIdentityPath,knownHostsPath,expectedKnownHostsSha256:sha(host),requestTimeoutMs:15000};
  const decryptionKeyFile=join(root,'keys/decrypt.pem'),signingKeyFile=join(root,'keys/sign.pem'),caFile=join(root,'keys/ca.pem');
  await fs.writeFile(decryptionKeyFile,rsaPrivate,{mode:0o600});await fs.writeFile(signingKeyFile,signPrivate,{mode:0o600});await fs.writeFile(caFile,rootCertificates[0],{mode:0o600});
  const verification={format:'tongzhou-backup-local-verification-v1',expectedDatabaseSchemaVersion:22,receivedRoot:join(root,'received'),workRoot:join(root,'work'),receiptsRoot:join(root,'receipts'),decryptionKeyFile,signingKeyFile,recipientSpkiSha256:recipient,signerSpkiSha256:signer,maxBytes:1024**2,minimumFreeBytes:1024**2,python:await pin(await fs.realpath('/usr/bin/python3')),extractor:await pin(resolve('scripts/cloud-backup-restore-archive.py')),node:await pin(process.execPath),restore:await pin(resolve('scripts/backup.ts')),loader:await pin(resolve('node_modules/tsx/dist/loader.mjs'))};
  const sender={format:'tongzhou-backup-signed-confirmation-https-v1',baseUrl:'https://192.0.2.1',acksRoot:join(root,'acks'),signerPublicKey:signPublic,signerSpkiSha256:signer,timeoutMs:5000,caFile,caSha256:sha(rootCertificates[0])};
  return {root,transport,verification,sender};
}
function trackOpenFiles(forbiddenPath?:string){
  const original=fs.open.bind(fs),handles:{closed:boolean;path:string}[]=[],privateReads=vi.fn(()=>{throw Error('SSH private body read');});
  vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
    const handle=await original(...args),entry={closed:false,path:String(args[0])};handles.push(entry);const close=handle.close.bind(handle);
    handle.close=async()=>{await close();entry.closed=true;};
    if(args[0]===forbiddenPath){handle.read=privateReads as any;handle.readFile=privateReads as any;handle.createReadStream=privateReads as any;}
    return handle;
  });
  return {handles,privateReads,assertClosed(){expect(handles.length).toBeGreaterThan(0);expect(handles.every(handle=>handle.closed)).toBe(true);expect(privateReads).not.toHaveBeenCalled();}};
}

describe.skipIf(process.platform==='win32')('offline backup configuration preflight',()=>{
  it('pure SSH validation reads no file and cannot modify the selected configuration',async()=>{
    const f=await fixture(),before=structuredClone(f.transport),open=vi.spyOn(fs,'open'),stat=vi.spyOn(fs,'lstat');
    expect(ssh.validateSshBackupTransportConfiguration(f.transport)).toEqual(before);expect(f.transport).toEqual(before);expect(open).not.toHaveBeenCalled();expect(stat).not.toHaveBeenCalled();
    expect(()=>ssh.validateSshBackupTransportConfiguration({...f.transport,user:'root'})).toThrow();expect(open).not.toHaveBeenCalled();
  });
  it('checks SSH selected metadata/host pin, never reads its private identity and closes every FD',async()=>{
    const f=await fixture(),tracked=trackOpenFiles(f.transport.privateIdentityPath);
    expect(await ssh.inspectSshBackupTransport(f.transport)).toEqual({format:'tongzhou-backup-ssh-local-preflight-v1',ready:true,scope:'local-configuration-and-selected-files',transferFormat:f.transport.format,privateIdentityBodyRead:false,networkChecked:false,remoteAuthenticated:false});tracked.assertClosed();
  });
  it.each(['extra','user','host','path','timeout','host-pin'] as const)('rejects SSH %s without a child or network',async issue=>{
    const f=await fixture(),c:any={...f.transport};if(issue==='extra')c.command='sh';if(issue==='user')c.user='root';if(issue==='host')c.host='-oProxyCommand=x';if(issue==='path')c.privateIdentityPath='relative-key';if(issue==='timeout')c.requestTimeoutMs=1;if(issue==='host-pin')c.expectedKnownHostsSha256='0'.repeat(64);
    await expect(ssh.inspectSshBackupTransport(c)).rejects.toBeInstanceOf(Error);
  });
  it.each(['symlink','hardlink','file-mode','parent-mode'] as const)('rejects SSH %s storage and releases opened FDs',async issue=>{
    const f=await fixture(),path=f.transport.knownHostsPath;
    if(issue==='symlink'){await fs.rename(path,path+'.saved');await fs.symlink(path+'.saved',path);}if(issue==='hardlink')await fs.link(path,path+'.extra');if(issue==='file-mode')await fs.chmod(path,0o644);if(issue==='parent-mode')await fs.chmod(dirname(path),0o750);
    const tracked=trackOpenFiles(f.transport.privateIdentityPath);await expect(ssh.inspectSshBackupTransport(f.transport)).rejects.toBeInstanceOf(Error);if(tracked.handles.length)tracked.assertClosed();expect(tracked.privateReads).not.toHaveBeenCalled();
  });
  it('closes SSH leases after a host pin mismatch, cancellation or file replacement',async()=>{
    const f=await fixture(),tracked=trackOpenFiles(f.transport.privateIdentityPath),read=fs.lstat.bind(fs);let checks=0;
    vi.spyOn(fs,'lstat').mockImplementation(async(...args:Parameters<typeof fs.lstat>)=>{if(args[0]===f.transport.knownHostsPath&&++checks===3)await fs.writeFile(f.transport.knownHostsPath,'replaced public host record\n',{mode:0o600});return read(...args) as any;});
    await expect(ssh.inspectSshBackupTransport(f.transport)).rejects.toMatchObject({code:'E_SSH_FILE_CHANGED'});tracked.assertClosed();
    await expect(ssh.inspectSshBackupTransport(f.transport,{signal:AbortSignal.abort()})).rejects.toMatchObject({code:'E_CANCELLED'});
  });
  it('does not report SSH readiness when a close fails, and still closes the remaining leases',async()=>{
    const f=await fixture(),open=fs.open.bind(fs),closed:string[]=[];let injected=false;
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{const handle=await open(...args),close=handle.close.bind(handle);handle.close=async()=>{await close();closed.push(String(args[0]));if(args[0]===f.transport.knownHostsPath&&!injected){injected=true;throw Error('synthetic close report failure');}};return handle;});
    await expect(ssh.inspectSshBackupTransport(f.transport)).rejects.toMatchObject({code:'E_SSH_FILE_CLOSE'});expect(injected).toBe(true);expect(closed).toHaveLength(4);expect(closed).toContain(f.transport.privateIdentityPath);
  });
  it('checks exact restore pins and only the selected backup key identities without creating work',async()=>{
    const f=await fixture(),before=await fs.readdir(f.root),tracked=trackOpenFiles();
    const result=await confirmation.inspectBackupVerificationConfiguration(f.verification);
    expect(result).toMatchObject({ready:true,scope:'local-configuration-and-selected-files',expectedDatabaseSchemaVersion:22,pinnedPrograms:5,selectedKeyIdentitiesMatched:true,restored:false,networkChecked:false});
    expect(JSON.stringify(result)).not.toContain('PRIVATE KEY');expect(JSON.stringify(result)).not.toContain(f.root);tracked.assertClosed();expect(await fs.readdir(f.root)).toEqual(before);
    for(const directory of ['work','receipts','received'])expect(await fs.readdir(join(f.root,directory))).toEqual([]);
  });
  it.each(['format','schema','deadline','budget','relative','pin','wrong-node','key-identity','signer-identity'] as const)('rejects verification %s without restoring or writing',async issue=>{
    const f=await fixture(),c:any=structuredClone(f.verification);
    if(issue==='format')c.format='unknown';if(issue==='schema')c.expectedDatabaseSchemaVersion=24;if(issue==='deadline')c.maxRunMs=1;if(issue==='budget')c.maxBytes=-1;if(issue==='relative')c.workRoot='relative';if(issue==='pin')c.python.sha256='0'.repeat(64);if(issue==='wrong-node')c.node.path=c.python.path;if(issue==='key-identity')c.recipientSpkiSha256='0'.repeat(64);if(issue==='signer-identity')c.signerSpkiSha256='0'.repeat(64);
    await expect(confirmation.inspectBackupVerificationConfiguration(c)).rejects.toBeInstanceOf(Error);for(const directory of ['work','receipts'])expect(await fs.readdir(join(f.root,directory))).toEqual([]);
  });
  it.each(['key-symlink','key-mode','parent-mode','program-symlink'] as const)('rejects verification %s and closes every opened FD',async issue=>{
    const f=await fixture();
    if(issue==='key-symlink'){await fs.rename(f.verification.signingKeyFile,f.verification.signingKeyFile+'.saved');await fs.symlink(f.verification.signingKeyFile+'.saved',f.verification.signingKeyFile);}if(issue==='key-mode')await fs.chmod(f.verification.decryptionKeyFile,0o644);if(issue==='parent-mode')await fs.chmod(dirname(f.verification.decryptionKeyFile),0o750);if(issue==='program-symlink'){const path=join(f.root,'python-link');await fs.symlink(f.verification.python.path,path);f.verification.python.path=path;}
    const tracked=trackOpenFiles();await expect(confirmation.inspectBackupVerificationConfiguration(f.verification)).rejects.toBeInstanceOf(Error);
    if(tracked.handles.length)tracked.assertClosed();
  });
  it('rejects a program changed after its exact hash was checked',async()=>{
    const f=await fixture(),program=join(f.root,'synthetic-restore.ts');await fs.copyFile(f.verification.restore.path,program);await fs.chmod(program,0o600);f.verification.restore=await pin(program);
    const open=fs.open.bind(fs);let changed=false;
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{if(args[0]===f.verification.decryptionKeyFile&&!changed){changed=true;await fs.appendFile(program,'\n// external replacement\n');}return open(...args);});
    await expect(confirmation.inspectBackupVerificationConfiguration(f.verification)).rejects.toMatchObject({code:'E_CONFIRM_PIN'});expect(changed).toBe(true);expect(await fs.readdir(f.verification.workRoot)).toEqual([]);
  });
  it('rejects a wrong selected key type instead of treating a readable file as a verified identity',async()=>{
    const f=await fixture();await fs.writeFile(f.verification.decryptionKeyFile,signPrivate,{mode:0o600});
    await expect(confirmation.inspectBackupVerificationConfiguration(f.verification)).rejects.toMatchObject({code:'E_CONFIRM_RECIPIENT'});await fs.writeFile(f.verification.decryptionKeyFile,rsaPrivate,{mode:0o600});await fs.writeFile(f.verification.signingKeyFile,rsaPrivate,{mode:0o600});
    await expect(confirmation.inspectBackupVerificationConfiguration(f.verification)).rejects.toMatchObject({code:'E_CONFIRM_SIGNER'});
  });
  it('stops aborted local inspections and closes a program FD when cancellation occurs during pin hashing',async()=>{
    const f=await fixture();await expect(confirmation.inspectBackupVerificationConfiguration(f.verification,{signal:AbortSignal.abort()})).rejects.toMatchObject({code:'E_CANCELLED'});
    await expect(confirmation.inspectBackupConfirmationConfiguration(f.sender,{signal:AbortSignal.abort()})).rejects.toMatchObject({code:'E_CANCELLED'});
    const control=new AbortController(),open=fs.open.bind(fs);let opened=false,closed=false;
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{const handle=await open(...args);if(args[0]===f.verification.node.path){opened=true;const close=handle.close.bind(handle);handle.close=async()=>{await close();closed=true;};control.abort();}return handle;});
    await expect(confirmation.inspectBackupVerificationConfiguration(f.verification,{signal:control.signal})).rejects.toMatchObject({code:'E_CANCELLED'});expect(opened).toBe(true);expect(closed).toBe(true);expect(await fs.readdir(f.verification.workRoot)).toEqual([]);
  });
  it('checks HTTPS configuration and exact public CA locally without producing an acknowledgement',async()=>{
    const f=await fixture(),tracked=trackOpenFiles();
    expect(await confirmation.inspectBackupConfirmationConfiguration(f.sender)).toEqual({format:'tongzhou-backup-confirmation-local-preflight-v1',ready:true,scope:'local-configuration-and-selected-files',caPinned:true,networkChecked:false,remoteAcknowledged:false});tracked.assertClosed();expect(await fs.readdir(f.sender.acksRoot)).toEqual([]);
    const systemTrust:any={...f.sender};delete systemTrust.caFile;delete systemTrust.caSha256;expect(await confirmation.inspectBackupConfirmationConfiguration(systemTrust)).toMatchObject({ready:true,caPinned:false,remoteAcknowledged:false});
  });
  it.each(['extra','http','url-credentials','url-path','timeout','signer','ca-pin','relative','ca-symlink','ca-mode','acks-mode'] as const)('rejects confirmation %s without a request or acknowledgement',async issue=>{
    const f=await fixture(),c:any={...f.sender};if(issue==='extra')c.headers={};if(issue==='http')c.baseUrl='http://192.0.2.1';if(issue==='url-credentials')c.baseUrl='https://user:pass@192.0.2.1';if(issue==='url-path')c.baseUrl='https://192.0.2.1/path';if(issue==='timeout')c.timeoutMs=1;if(issue==='signer')c.signerSpkiSha256='0'.repeat(64);if(issue==='ca-pin')c.caSha256='0'.repeat(64);if(issue==='relative')c.caFile='relative-ca';if(issue==='ca-symlink'){await fs.rename(c.caFile,c.caFile+'.saved');await fs.symlink(c.caFile+'.saved',c.caFile);}if(issue==='ca-mode')await fs.chmod(c.caFile,0o644);if(issue==='acks-mode')await fs.chmod(c.acksRoot,0o750);
    const tracked=trackOpenFiles();await expect(confirmation.inspectBackupConfirmationConfiguration(c)).rejects.toBeInstanceOf(Error);if(tracked.handles.length)tracked.assertClosed();expect(await fs.readdir(f.sender.acksRoot)).toEqual([]);
  });
});
