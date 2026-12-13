export type MacBackupNotificationStatus='requested'|'unavailable';
export function notifyMacBackupFailure():Promise<MacBackupNotificationStatus>;
export interface BackupCycleNotificationResult {
  format:'tongzhou-backup-cycle-notification-result-v1';
  status:'requested'|'suppressed'|'unavailable'|'unknown'|'reset';
  code:string;
}
/** The caller's result is checked against the exact private persisted status. */
export function notifyBackupCycleResult(input:{stateRoot:string;configurationSha256:string;result:unknown},options?:{notify?:()=>MacBackupNotificationStatus|Promise<MacBackupNotificationStatus>}):Promise<BackupCycleNotificationResult>;
