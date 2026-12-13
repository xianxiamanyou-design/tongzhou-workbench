import type {BackupCycleConfiguration} from './cloud-backup-cycle.mjs';
import type {BackupCandidatePolicy} from './cloud-backup-policy.mjs';
export interface BackupCycleSetupInput {
  format:'tongzhou-backup-cycle-setup-v1';stateRoot:string;pull:Record<string,any>;policy:BackupCandidatePolicy;
  verification:BackupCycleConfiguration['verification'];confirmation:BackupCycleConfiguration['confirmation'];
  rotateConfirmedCopies:boolean;cleanupVerifiedWorkspace:boolean;
}
export interface BackupCycleScheduleInput {
  format:'tongzhou-backup-cycle-schedule-v1';
  node:{path:string;sha256:string};cycle:{path:string;sha256:string};configuration:{path:string;sha256:string};notify:boolean;
}
export function prepareCandidateBackupCycle(input:BackupCycleSetupInput):Promise<BackupCycleConfiguration>;
export function prepareMacBackupCycleSchedule(input:BackupCycleScheduleInput,options:{outputDirectory:string}):Promise<{
  format:'tongzhou-backup-cycle-schedule-prepared-v1';status:'prepared';directory:string;label:string;plistPath:string;
  files:{path:string;size:number;sha256:string;mode:384}[];
  installed:false;scheduled:false;backupExecuted:false;activeConfigurationChanged:false;credentialsRead:false;
}>;
