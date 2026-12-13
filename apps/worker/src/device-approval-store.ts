import {DatabaseSync} from 'node:sqlite';
import {constants,openSync,closeSync,fstatSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DeviceCredentialFile} from './device-credentials.js';
import {assertDevicePrivateFile} from './device-private-storage.js';
import {deviceServiceOrigin} from './device-client.js';
import {deviceBindingSchema,type DeviceBinding} from './device-binding.js';

/** Local-only approvals: never included in business backups or filled by polling.
 * Call grant only after an explicit local confirmation. No Agent credentials.
 */
export class DeviceApprovalStore {
 private db:DatabaseSync;
 constructor(directory:string,origin:string,private deviceId:string,private ownerId?:string){
  new DeviceCredentialFile(directory);
  const path=join(directory,'execution-approvals.sqlite');
  let fd:number;
  try{fd=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
  catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;fd=openSync(path,constants.O_RDWR|constants.O_NOFOLLOW);}
  try{assertDevicePrivateFile(path,fstatSync(fd));}finally{closeSync(fd);}
  // Refuse pre-existing SQLite sidecar links before the library can follow them.
  for(const suffix of ['-journal','-wal','-shm']){
   try{assertDevicePrivateFile(path+suffix,lstatSync(path+suffix));}
   catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw Error('本地授权附属文件不安全');}
  }
  this.db=new DatabaseSync(path);
  try{
   this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),origin TEXT NOT NULL,device TEXT NOT NULL,owner TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals(connection TEXT PRIMARY KEY,revision INTEGER NOT NULL,body TEXT NOT NULL,revoked INTEGER NOT NULL);`);
   const canonical=deviceServiceOrigin(origin);
   if(ownerId)this.db.prepare('INSERT OR IGNORE INTO identity VALUES(1,?,?,?)').run(canonical,deviceId,ownerId);
   const saved=this.db.prepare('SELECT origin,device,owner FROM identity WHERE singleton=1').get();
   if(!saved)throw Error('没有本地执行许可');
   if(saved.origin!==canonical||saved.device!==deviceId||(ownerId!==undefined&&saved.owner!==ownerId))throw Error('本地授权属于另一服务、设备或账号');
   this.ownerId=String(saved.owner);
  }catch(e){this.db.close();throw e;}
 }
 private transaction<T>(fn:()=>T){this.db.exec('BEGIN IMMEDIATE');try{const result=fn();this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 list(){return this.db.prepare('SELECT connection,revision,body,revoked FROM approvals ORDER BY connection').all().map(row=>({connectionId:String(row.connection),revision:Number(row.revision),revoked:!!row.revoked,binding:deviceBindingSchema.parse(JSON.parse(String(row.body)))}));}
 grant(raw:DeviceBinding,expectedRevision:number,now=Date.now()){
  const binding=deviceBindingSchema.parse({...raw,approvalId:randomUUID()});
  if(binding.deviceId!==this.deviceId||binding.ownerId!==this.ownerId||Date.parse(binding.expiresAt)<=now||Date.parse(binding.expiresAt)>now+24*60*60*1000)throw Error('本地许可身份或有效期不符合要求');
  return this.transaction(()=>{
   const row=this.db.prepare('SELECT revision FROM approvals WHERE connection=?').get(binding.connectionId);
   const revision=Number(row?.revision??0);if(revision!==expectedRevision)throw Error('本地许可已改变，请重新查看');
   this.db.prepare('INSERT INTO approvals VALUES(?,?,?,0) ON CONFLICT(connection) DO UPDATE SET revision=excluded.revision,body=excluded.body,revoked=0').run(binding.connectionId,revision+1,JSON.stringify(binding));
   return {binding,revision:revision+1};
  });
 }
 read(connectionId:string):DeviceBinding{
  const row=this.db.prepare('SELECT body,revoked FROM approvals WHERE connection=?').get(connectionId);
  if(!row||row.revoked)throw Error('本地执行许可不存在或已撤销');
  const binding=deviceBindingSchema.parse(JSON.parse(String(row.body)));
  if(Date.parse(binding.expiresAt)<=Date.now())throw Error('本地执行许可已过期');return binding;
 }
 revoke(connectionId:string,expectedRevision:number){
  return this.transaction(()=>{
   const result=this.db.prepare('UPDATE approvals SET revoked=1,revision=revision+1 WHERE connection=? AND revision=? AND revoked=0').run(connectionId,expectedRevision);
   if(result.changes!==1)throw Error('本地许可已改变，请重新查看');
  });
 }
 close(){this.db.close();}
}
