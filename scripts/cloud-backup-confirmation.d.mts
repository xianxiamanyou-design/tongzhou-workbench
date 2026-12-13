export interface BackupRestorationReceipt {
  receiptId:string;
  payload:{format:'tongzhou-backup-restoration-confirmation-v1';jobId:string;itemId:string;cipherSha256:string;recipientSpkiSha256:string;descriptorSha256:string;backupManifestSha256:string;plaintextSha256:string;receivedAt:string;verifiedAt:string;verifiedFiles:number;restoreExitCode:0;gcmAuthenticated:true;restored:true;signerSpkiSha256:string};
  signature:string;
}
export function verifyBackupReceipt(raw:unknown, publicKey:string, expectedSigner?:string):BackupRestorationReceipt;
export function privateDirectory(path:string,mode?:number):Promise<unknown>;
export function readJson(path:string,options?:{limit?:number;collect?:boolean;mode?:number}):Promise<{value:any;sha256:string;before:any;bytes:Buffer}>;
export function publish(path:string,value:unknown,options?:{limit?:number}):Promise<void>;
export function receiptKey(publicKey:string,expected?:string):{key:import('node:crypto').KeyObject;sha256:string};
export interface BackupLocalPreflight {
  format:string;ready:true;scope:'local-configuration-and-selected-files';networkChecked:false;
}
export function inspectBackupVerificationConfiguration(configuration:any,options?:{signal?:AbortSignal}):Promise<BackupLocalPreflight&{expectedDatabaseSchemaVersion:21|22|23;pinnedPrograms:number;selectedKeyIdentitiesMatched:true;restored:false}>;
export function inspectBackupConfirmationConfiguration(configuration:any,options?:{signal?:AbortSignal}):Promise<BackupLocalPreflight&{caPinned:boolean;remoteAcknowledged:false}>;
export function authenticateAndRestoreBackup(configuration:any,options?:{itemId:string;signal?:AbortSignal;recordWorkspaceProof?:boolean}):Promise<BackupRestorationReceipt>;
export function cleanupVerifiedBackupWorkspace(configuration:any,options:{receipt:BackupRestorationReceipt;signal?:AbortSignal}):Promise<{format:string;receiptId:string;proofSha256:string;files:number;cleanedAt:string;reused:boolean}>;
export function sendBackupReceipt(configuration:any,options:{receipt:BackupRestorationReceipt;signal?:AbortSignal}):Promise<any>;
