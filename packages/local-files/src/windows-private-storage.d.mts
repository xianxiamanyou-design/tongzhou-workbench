export type WindowsStorageOperation='ensure-directory'|'audit-directory'|'audit-file';
export interface WindowsDeviceAclReport {
 filesystem:'NTFS';currentSid:string;ownerSid:string;protected:boolean;reparse:false;directory:boolean;
 rules:Array<{sid:string;type:'Allow'|'Deny';rights:number}>;
}
export interface WindowsStorageProcessResult {error?:Error;signal:NodeJS.Signals|null;status:number|null;stdout:string}
export const windowsDeviceAclProgram:string;
export const windowsUserDataFoldersProgram:string;
export function windowsDevicePrivacyRequest(path:string,operation:WindowsStorageOperation):string;
export function validateWindowsDeviceAcl(raw:unknown,directory:boolean,protectedRoot?:boolean):WindowsDeviceAclReport;
export function validateWindowsDeviceAuditProcess(result:WindowsStorageProcessResult,operation:WindowsStorageOperation):WindowsDeviceAclReport;
export function auditWindowsDevicePrivateStorageAsync(path:string,operation:WindowsStorageOperation):Promise<WindowsDeviceAclReport>;
export function validateWindowsUserDataFolders(raw:unknown):{local:string;roaming:string};
export function windowsUserDataFoldersAsync():Promise<{local:string;roaming:string}>;
