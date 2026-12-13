export interface ProtectedMaintenanceSource {
  workingDirectory: string;
  publicSourceManifestPath: string;
  publicSourceManifestSha256: string;
}
export function createProtectedMaintenanceSourceVerifier(source: ProtectedMaintenanceSource, owner?: number): Promise<{verify(): Promise<void>}>;
