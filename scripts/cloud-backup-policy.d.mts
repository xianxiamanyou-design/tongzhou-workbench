import type {BackupRestorationReceipt} from './cloud-backup-confirmation.mjs';
export interface BackupCandidatePolicy {
  format:'tongzhou-backup-candidate-policy-v1';role:'mac'|'cloud';copyRoot:string;registryRoot:string;
  capacityRoots:{original:string;'working-backup':string;recovery:string;outbox:string;delivery:string};
  maxSourceBytes:number;maxCipherBytes:number;maxStoredBytes:number;minimumFreeBytes:number;
  recipientSpkiSha256:string;signerPublicKey:string;signerSpkiSha256:string;deletionEnabled:boolean;
  cloudLifecycle?:{format:'tongzhou-cloud-backup-lifecycle-v1';registryRoot:string;maxSourceBytes:number;deletionEnabled:true;pipelineRoot:string;pipelineConfigPath:string};
}
export function registerBackupCopy(configuration:BackupCandidatePolicy,options:{itemId:string;receipt?:BackupRestorationReceipt}):Promise<any>;
export function confirmRegisteredBackupCopy(configuration:BackupCandidatePolicy,options:{receipt:BackupRestorationReceipt}):Promise<BackupRestorationReceipt&{reused:boolean}>;
export function inspectBackupCandidatePolicy(configuration:BackupCandidatePolicy,options?:{resumeItemId?:string;receiver?:any}):Promise<any>;
export function rotateBackupCopies(configuration:BackupCandidatePolicy):Promise<{format:string;deleted:string[];retainedRecoverable:number;pendingRetained:number}>;
export function prepareBackupPullCandidate(pullConfiguration:any,policy:BackupCandidatePolicy):any;
export interface RegisteredBackupMetadata {itemId:string;jobId:string;cipherSha256:string;recipientSpkiSha256:string;descriptorSha256:string;backupManifestSha256:string;plaintextSha256:string;envelopeBytes:number;generatedAt:string;receipt:BackupRestorationReceipt|null}
export function listRegisteredBackupMetadata(configuration:BackupCandidatePolicy):Promise<RegisteredBackupMetadata[]>;
export function registerExpectedBackupReceive(configuration:BackupCandidatePolicy,options:{receiver:any;remote:any;scanNextAfter?:string|null}):Promise<any>;
export function checkpointExpectedBackupReceive(configuration:BackupCandidatePolicy,options:{itemId:string;receiver:any}):Promise<any>;
export function expectedBackupReceiveForResume(configuration:BackupCandidatePolicy,options:{itemId:string;receiver:any}):Promise<any>;
