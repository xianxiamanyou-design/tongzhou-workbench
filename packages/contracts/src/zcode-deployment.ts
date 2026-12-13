export interface ZCodeDeploymentStatus {
  state: 'missing' | 'verified' | 'changed' | 'invalid' | 'simulated';
  checkedAt: string;
  fingerprint?: string;
  fileCount?: number;
  detail: string;
  nextStep: string;
  executable: false;
}
