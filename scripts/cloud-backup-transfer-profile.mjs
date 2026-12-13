// Explicit administrator-selected transfer limits. v1 remains unchanged;
// v2 changes block/framing budgets, never the allowed files or operations.
const formats = Object.freeze({
  reader: 'tongzhou-encrypted-backup-delivery-reader',
  receiver: 'tongzhou-encrypted-backup-receiver',
  ssh: 'tongzhou-backup-ssh-transport',
});
const legacy = Object.freeze({chunkBytes: 32768, responseBytes: 128 * 1024});
const boundedLargeBlock = Object.freeze({chunkBytes: 256 * 1024, responseBytes: 512 * 1024});

export function backupTransferProfile(format, component) {
  if (typeof component !== 'string' || !Object.hasOwn(formats, component)) return null;
  const prefix = formats[component];
  if (format === `${prefix}-v1`) return legacy;
  if (format === `${prefix}-v2`) return boundedLargeBlock;
  return null;
}
