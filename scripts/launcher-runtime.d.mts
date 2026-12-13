export function resolveLauncherRuntime(projectRoot: string): Promise<{
  configured: boolean; nodePath?: string; version?: string;
}>;
