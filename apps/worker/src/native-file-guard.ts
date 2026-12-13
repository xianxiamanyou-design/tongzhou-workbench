import { lstat } from 'node:fs/promises';

export const unsupportedMacNativeFiles = '此原生接入链尚未支持 Windows；未检查或启动 Mac 运行时';
export type NativeFilePermissionAuthority = (path: string, privatePath: boolean) => Promise<void>;

/** Internal contract seam for an explicitly supplied, trusted file-permission
 * authority. No CLI, environment, URL or connection setting can supply it.
 * Byte/path/link checks stay in their callers. This is not an isolation boundary.
 */
export function nativeFileGuard(authority?: NativeFilePermissionAuthority) {
  if (authority !== undefined && typeof authority !== 'function') throw Error('内部文件权限检查必须是明确的函数');
  return {
    assertHost() {
      if (!authority && process.platform === 'win32') throw Error(unsupportedMacNativeFiles);
    },
    async permissions(path: string, privatePath: boolean) {
      if (authority) return authority(path, privatePath);
      const info = await lstat(path);
      if ((privatePath ? info.mode & 0o077 : info.mode & 0o022) || (process.getuid && info.uid !== process.getuid()))
        throw Error('原生接入文件权限不安全，必须仅本人控制');
    },
  };
}
