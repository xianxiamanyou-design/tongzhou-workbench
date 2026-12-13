/** A private recovery hint for manual pairing only. Never a task permission. */
import {constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHmac, timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {assertDevicePrivateFile} from './device-private-storage.js';
import {deviceServiceOrigin, type DeviceCredential} from './device-client.js';

export const deviceConfirmationFilename = 'device-confirmation-code.json';
export const deviceConfirmationSchema = z.object({version: z.literal(1), deviceId: z.guid(), origin: z.string().max(300),
  expiresAt: z.string().datetime(), confirmationCode: z.string().regex(/^[A-F0-9]{8}$/), hmac: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
type Receipt = z.infer<typeof deviceConfirmationSchema>;
export class DeviceConfirmationCacheError extends Error {}
function hmac(value: Omit<Receipt, 'hmac'>, credential: DeviceCredential) {
  const key = createHmac('sha256', Buffer.from(credential.deviceToken, 'hex')).update('tongzhou-confirmation-cache-key-v1').digest();
  return createHmac('sha256', key).update(JSON.stringify({version: value.version, deviceId: value.deviceId, origin: value.origin,
    expiresAt: value.expiresAt, confirmationCode: value.confirmationCode})).digest('hex');
}
export function verifyDeviceConfirmationReceipt(raw: unknown, credential: DeviceCredential) {
  try {
    const receipt = deviceConfirmationSchema.parse(raw);
    if (receipt.deviceId !== credential.deviceId || receipt.origin !== deviceServiceOrigin(credential.origin) ||
      receipt.origin !== deviceServiceOrigin(receipt.origin) ||
      !timingSafeEqual(Buffer.from(receipt.hmac, 'hex'), Buffer.from(hmac(receipt, credential), 'hex'))) throw Error();
    return receipt;
  } catch {throw new DeviceConfirmationCacheError();}
}
export function saveDeviceConfirmationReceipt(directory: string, credential: DeviceCredential, expiresAt: string, confirmationCode: string) {
  try {
    const value = {version: 1 as const, deviceId: credential.deviceId, origin: deviceServiceOrigin(credential.origin), expiresAt, confirmationCode};
    const receipt = deviceConfirmationSchema.parse({...value, hmac: hmac(value, credential)}), path = join(directory, deviceConfirmationFilename);
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {assertDevicePrivateFile(path, fstatSync(fd), 4096); writeFileSync(fd, JSON.stringify(receipt)); fsyncSync(fd);}
    finally {closeSync(fd);}
  } catch {throw new DeviceConfirmationCacheError();}
}
/** Exact ordinary private file, bounded bytes and current or archived identity binding. */
export function readDeviceConfirmationReceipt(path: string, credential: DeviceCredential) {
  let fd: number | undefined;
  try {
    try {lstatSync(path);} catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error;}
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd); assertDevicePrivateFile(path, before, 4096);
    const buffer = Buffer.alloc(4097); let size = 0;
    for (;;) {const count = readSync(fd, buffer, size, buffer.length - size, null); if (!count) break; size += count; if (size === buffer.length) throw Error();}
    const after = fstatSync(fd); assertDevicePrivateFile(path, after, 4096);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || size !== after.size) throw Error();
    const bytes = buffer.subarray(0, size);
    const receipt = verifyDeviceConfirmationReceipt(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)), credential);
    return {receipt, bytes};
  } catch {throw new DeviceConfirmationCacheError();}
  finally {if (fd !== undefined) closeSync(fd);}
}
