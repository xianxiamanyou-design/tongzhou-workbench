import {DatabaseSync} from 'node:sqlite';
import {constants,openSync,closeSync,fstatSync,lstatSync,readFileSync,writeFileSync,fsyncSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {DeviceCredentialFile} from './device-credentials.js';
import {assertDevicePrivateFile} from './device-private-storage.js';
import {DeviceRunJournal} from './device-run-journal.js';

function privateFile(path:string,create=false){
 let fd:number;
 try{fd=openSync(path,constants.O_RDWR|constants.O_NOFOLLOW|(create?constants.O_CREAT|constants.O_EXCL:0),0o600);}
 catch(e){if(!create||(e as NodeJS.ErrnoException).code!=='EEXIST')throw e;fd=openSync(path,constants.O_RDWR|constants.O_NOFOLLOW);}
 try{assertDevicePrivateFile(path,fstatSync(fd));return fd;}catch(e){closeSync(fd);throw e;}
}
/** A single process owns the journal. Stale starts stay unknown after restart. */
export function openDeviceJournal(directory:string){
 new DeviceCredentialFile(directory);
 const path=join(directory,'device-runs.sqlite'),lock=join(directory,'executor.lock');
 let lockFd:number;
 try{lockFd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
 catch(e){
  if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;
  const fd=privateFile(lock);let previous:{pid:number};
  try{const st=fstatSync(fd);if(st.size>200)throw Error('设备锁内容无效');previous=JSON.parse(readFileSync(fd,'utf8'));}finally{closeSync(fd);}
  if(!Number.isSafeInteger(previous.pid)||previous.pid<1)throw Error('设备锁内容无效');
  try{process.kill(previous.pid,0);throw Error('此设备已有执行端运行');}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
  unlinkSync(lock);lockFd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 }
 try{assertDevicePrivateFile(lock,fstatSync(lockFd),200);writeFileSync(lockFd,JSON.stringify({pid:process.pid}));fsyncSync(lockFd);}finally{closeSync(lockFd);}
 let db:DatabaseSync|undefined;
 try{
  const fd=privateFile(path,true);closeSync(fd);
  for(const suffix of ['-journal','-wal','-shm']){try{assertDevicePrivateFile(path+suffix,lstatSync(path+suffix));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw Error('本地运行记录附属文件不安全');}}
  db=new DatabaseSync(path);const journal=new DeviceRunJournal(db);journal.recoverInterrupted();
  let closed=false;return {journal,close:()=>{if(closed)return;closed=true;db!.close();unlinkSync(lock);}};
 }catch(e){db?.close();unlinkSync(lock);throw e;}
}
