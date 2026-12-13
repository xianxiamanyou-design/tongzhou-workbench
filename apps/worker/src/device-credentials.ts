import {constants,closeSync,fstatSync,openSync,readFileSync,writeFileSync,fsyncSync} from 'node:fs';
import {join} from 'node:path';
import {ensureDevicePrivateDirectory,assertDevicePrivateFile} from './device-private-storage.js';
import {deviceCredentialSchema,deviceServiceOrigin,type DeviceCredential} from './device-client.js';

/** Local executor storage, deliberately outside business data/backup directories.
 * POSIX permissions or Windows NTFS ACLs; neither protects against administrators.
 * Does not protect against the same OS user or administrator reading local files.
 */
export class DeviceCredentialFile {
 private path:string;
 constructor(directory:string){
  const root=ensureDevicePrivateDirectory(directory);
  this.path=join(root,'device-identity.json');
 }
 saveNew(raw:DeviceCredential){
  const value=deviceCredentialSchema.parse(raw);deviceServiceOrigin(value.origin);
  // Never replace another pairing silently; a new pairing uses a new directory.
  const fd=openSync(this.path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{assertDevicePrivateFile(this.path,fstatSync(fd),4096);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}
 }
 load():DeviceCredential{
  const fd=openSync(this.path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   assertDevicePrivateFile(this.path,fstatSync(fd),4096);
   const value=deviceCredentialSchema.parse(JSON.parse(readFileSync(fd,'utf8')));deviceServiceOrigin(value.origin);return value;
  }finally{closeSync(fd);}
 }
}
