import type {BackupCandidatePolicy} from './cloud-backup-policy.mjs';
export interface BackupCycleConfiguration {
  format:'tongzhou-backup-candidate-cycle-v1';stateRoot:string;
  pull:{format:'tongzhou-encrypted-backup-pull-v2';maxItems:1;maxRunMs:3600000;candidatePolicy:BackupCandidatePolicy;[key:string]:any};
  verification:{format:'tongzhou-backup-local-verification-v1';expectedDatabaseSchemaVersion:21|22|23;[key:string]:any};
  confirmation:{format:'tongzhou-backup-signed-confirmation-https-v1';[key:string]:any};
  rotateConfirmedCopies:boolean;cleanupVerifiedWorkspace:boolean;
}
export function validateBackupCycleConfiguration(raw:unknown):BackupCycleConfiguration;
export function checkCandidateBackupCycle(configuration:BackupCycleConfiguration,options?:{signal?:AbortSignal}):Promise<any>;
export function runCandidateBackupCycle(configuration:BackupCycleConfiguration,options?:{signal?:AbortSignal;resumeAttemptId?:string}):Promise<any>;
export function backupCycleCli(argv:string[],options?:{signal?:AbortSignal}):Promise<any>;
