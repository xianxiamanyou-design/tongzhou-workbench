import {constants,openSync,closeSync,fstatSync,readFileSync,writeFileSync,fsyncSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {DeviceCredentialFile} from './device-credentials.js';
import {assertDevicePrivateFile} from './device-private-storage.js';
import {deviceServiceOrigin} from './device-client.js';
import {deviceConnectionRegistrationSchema,deviceConnectionRegistrationReplySchema} from '../../../packages/contracts/src/device-connection.js';

const draftSchema=z.object({version:z.literal(1),origin:z.string(),deviceId:z.guid(),registration:deviceConnectionRegistrationSchema}).strict();
/** Per-product local registration, immutable and retryable. No login material. */
export class DeviceConnectionFile {
 constructor(private directory:string,private origin:string,private deviceId:string){
  new DeviceCredentialFile(directory); // POSIX or NTFS ACL, including link checks.
  this.origin=deviceServiceOrigin(origin);z.guid().parse(deviceId);
 }
 private path(agent:string){const product=deviceConnectionRegistrationSchema.shape.agent.parse(agent);return join(this.directory,`connection-${product}.json`);}
 private read(path:string){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{assertDevicePrivateFile(path,fstatSync(fd),4096);return JSON.parse(readFileSync(fd,'utf8'));}
  finally{closeSync(fd);}
 }
 prepare(agent:string,name:string){
  const registration=deviceConnectionRegistrationSchema.parse({agent,name,localConnectionId:randomUUID()});
  const value=draftSchema.parse({version:1,origin:this.origin,deviceId:this.deviceId,registration}),path=this.path(agent);
  let fd:number|undefined;
  try{fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);assertDevicePrivateFile(path,fstatSync(fd),4096);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  finally{if(fd!==undefined)closeSync(fd);}
  const saved=draftSchema.parse(this.read(path));
  if(saved.origin!==this.origin||saved.deviceId!==this.deviceId||saved.registration.agent!==registration.agent)throw Error('设备登记属于另一设备或服务，不会覆盖');
  return saved.registration;
 }
 load(agent:string){
  const path=this.path(agent),draft=draftSchema.parse(this.read(path));
  if(draft.origin!==this.origin||draft.deviceId!==this.deviceId||draft.registration.agent!==agent)throw Error('设备登记属于另一设备或服务');
  return draft.registration;
 }
 record(agent:string,raw:unknown){
  const result=deviceConnectionRegistrationReplySchema.parse(raw),path=this.path(agent),draft=draftSchema.parse(this.read(path));
  if(draft.origin!==this.origin||draft.deviceId!==this.deviceId||result.deviceId!==this.deviceId||result.localConnectionId!==draft.registration.localConnectionId)throw Error('设备登记回执身份不一致');
  let fd:number|undefined;
  try{fd=openSync(path+'.receipt',constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);assertDevicePrivateFile(path+'.receipt',fstatSync(fd),4096);writeFileSync(fd,JSON.stringify(result));fsyncSync(fd);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  finally{if(fd!==undefined)closeSync(fd);}
  const existing=deviceConnectionRegistrationReplySchema.parse(this.read(path+'.receipt'));
  if(existing.connectionId!==result.connectionId||existing.deviceId!==result.deviceId||existing.localConnectionId!==result.localConnectionId)throw Error('已有登记对应不同连接，未覆盖');
  // A registration receipt is an identity mapping, not a live config approval.
  return existing;
 }
}
