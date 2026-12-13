import { deflateRawSync } from 'node:zlib';
import { releaseLimits, releasePath } from './manifest.mjs';

const table = Uint32Array.from({length: 256}, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});
const crc32 = (bytes: Buffer) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** Standard UTF-8 ZIP with Unix executable metadata. No external zip program. */
export function platformZip(entries: {path: string; bytes: Buffer; mode: number}[], at: string) {
  if (!entries.length || entries.length > releaseLimits.files + 1 || entries.reduce((sum, file) => sum + file.bytes.length, 0) > releaseLimits.totalBytes) throw Error('发行压缩包大小超限');
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) throw Error('发行时间无效');
  const dateBits = ((Math.max(1980, Math.min(2107, date.getUTCFullYear())) - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const timeBits = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const names = new Set<string>(), local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    releasePath(entry.path);
    const key = entry.path.normalize('NFC').toLowerCase();
    if (names.has(key) || ![0o644, 0o755].includes(entry.mode)) throw Error('发行压缩包路径或权限无效');
    names.add(key);
    const name = Buffer.from(entry.path, 'utf8'), crc = crc32(entry.bytes), compressed = deflateRawSync(entry.bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(8, 8);
    header.writeUInt16LE(timeBits, 10); header.writeUInt16LE(dateBits, 12); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(entry.bytes.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50); record.writeUInt16LE((3 << 8) | 20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800, 8); record.writeUInt16LE(8, 10); record.writeUInt16LE(timeBits, 12); record.writeUInt16LE(dateBits, 14);
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(entry.bytes.length, 24);
    record.writeUInt16LE(name.length, 28); record.writeUInt32LE(((0o100000 | entry.mode) << 16) >>> 0, 38); record.writeUInt32LE(offset, 42);
    central.push(record, name); offset += header.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
