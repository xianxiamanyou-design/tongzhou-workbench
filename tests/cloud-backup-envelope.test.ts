import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCipheriv, createHash, randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// Computed native import keeps this standalone Node .mjs tool dependency-free;
// it is executed unchanged rather than bundled by Vitest.
const toolPath = fileURLToPath(new URL('../scripts/cloud-backup-envelope.mjs', import.meta.url));
const {encryptBackupEnvelope: encrypt, decryptBackupEnvelope: decrypt} = await import(new URL('../scripts/cloud-backup-envelope.mjs', import.meta.url).href);
const roots: string[] = [];
afterEach(async () => {vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true});});
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function fixture(bytes = Buffer.from('合成备份，中文与空格。\n')) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tz-envelope-')); roots.push(root); await fs.chmod(root, 0o700);
  const source = join(root, '原件 中文 空格.bin'), output = join(root, '加密 中文 空格.envelope'), keyFile = join(root, '本轮.decryption-key'), restored = join(root, '还原 中文 空格.bin');
  await fs.writeFile(source, bytes, {flag: 'wx', mode: 0o600});
  return {root, source, output, keyFile, restored, bytes};
}
const enc = (f: any) => ({source: f.source, output: f.output, keyFile: f.keyFile});
async function noTemps(root: string) {expect((await fs.readdir(root)).filter(x => x.startsWith('.tongzhou-envelope-'))).toEqual([]);}
async function missing(path: string) {await expect(fs.lstat(path)).rejects.toMatchObject({code: 'ENOENT'});}

describe.skipIf(process.platform === 'win32')('offline streaming backup envelope (POSIX privacy)', () => {
  it('v2 authenticates exact bytes and header, uses independent keys/nonces, and handles Chinese spaces', async () => {
    const f = await fixture(); const first = await encrypt(enc(f));
    const recovered = await decrypt({source: f.output, output: f.restored, keyFile: f.keyFile});
    expect(first.plaintextSha256).toBe(hash(f.bytes)); expect(first.authenticatedHeader).toBe(true);
    expect(recovered.plaintextSha256).toBe(first.plaintextSha256); expect(recovered.plaintextHashBound).toBe(true);
    expect(await fs.readFile(f.restored)).toEqual(f.bytes);
    for (const p of [f.output, f.keyFile, f.restored]) {const s = await fs.stat(p); expect(s.mode & 0o777).toBe(0o600); expect(s.nlink).toBe(1);}
    const second = await encrypt({source: f.source, output: join(f.root, 'second.enc'), keyFile: join(f.root, 'second.key')});
    expect(first.envelopeSha256).not.toBe(second.envelopeSha256); expect(hash(await fs.readFile(f.keyFile))).not.toBe(hash(await fs.readFile(join(f.root, 'second.key'))));
    await noTemps(f.root);
  });
  it.each(['header', 'ciphertext', 'tag', 'truncated'] as const)('rejects %s damage without publishing plaintext or retaining its temporary file', async damage => {
    const f = await fixture(Buffer.alloc(128 * 1024, 7)); await encrypt(enc(f));
    let body = await fs.readFile(f.output); const headerLength = body.readUInt32BE(Buffer.byteLength('TONGZHOU-AES256GCM-v2\n')), payload = Buffer.byteLength('TONGZHOU-AES256GCM-v2\n') + 4 + headerLength;
    if (damage === 'header') {const i = body.indexOf(Buffer.from('plaintextSha256')) + 'plaintextSha256":"'.length; body[i] = body[i] === 97 ? 98 : 97;}
    if (damage === 'ciphertext') body[payload + 7] ^= 1;
    if (damage === 'tag') body[body.length - 1] ^= 1;
    if (damage === 'truncated') body = body.subarray(0, body.length - 1);
    await fs.writeFile(f.output, body);
    await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile})).rejects.toBeTruthy();
    await missing(f.restored); await noTemps(f.root);
  });
  it('wrong key and independent expected hash cannot publish plaintext', async () => {
    const f = await fixture(); await encrypt(enc(f)); const wrong = join(f.root, 'wrong.key'); await fs.writeFile(wrong, randomBytes(32), {mode: 0o600});
    await expect(decrypt({source: f.output, output: f.restored, keyFile: wrong})).rejects.toMatchObject({code: 'E_AUTHENTICATION_FAILED'});
    await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile, expectedSha256: '0'.repeat(64)})).rejects.toMatchObject({code: 'E_EXPECTED_HASH'});
    await missing(f.restored); await noTemps(f.root);
  });
  it.each(['plaintextSha256', 'nonce'] as const)('canonical malformed array %s is rejected before key access or plaintext temporary', async field => {
    const f = await fixture(); await encrypt(enc(f)); const old = await fs.readFile(f.output), magicBytes = Buffer.byteLength('TONGZHOU-AES256GCM-v2\n'), oldLength = old.readUInt32BE(magicBytes);
    const header = JSON.parse(old.subarray(magicBytes + 4, magicBytes + 4 + oldLength).toString('utf8')); header[field] = [header[field]];
    const encoded = Buffer.from(JSON.stringify(header)), length = Buffer.alloc(4); length.writeUInt32BE(encoded.length);
    await fs.writeFile(f.output, Buffer.concat([old.subarray(0, magicBytes), length, encoded, old.subarray(magicBytes + 4 + oldLength)]));
    await expect(decrypt({source: f.output, output: f.restored, keyFile: join(f.root, 'never-access-this-missing.key')})).rejects.toMatchObject({code: 'E_FORMAT'});
    await missing(f.restored); await noTemps(f.root);
  });
  it('existing encrypted/key/plaintext targets are preserved and never overwritten', async () => {
    const f = await fixture(); const sentinel = Buffer.from('existing private file'); await fs.writeFile(f.output, sentinel, {mode: 0o600});
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); await missing(f.keyFile); expect(await fs.readFile(f.output)).toEqual(sentinel);
    await fs.unlink(f.output); await fs.writeFile(f.keyFile, randomBytes(32), {mode: 0o600});
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); await missing(f.output);
    await fs.unlink(f.keyFile); await encrypt(enc(f)); await fs.writeFile(f.restored, sentinel, {mode: 0o600});
    await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile})).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); expect(await fs.readFile(f.restored)).toEqual(sentinel); await noTemps(f.root);
  });
  it('reads exact legacy v1 only with explicit opt-in and never claims AAD or bound plaintext hash', async () => {
    const f = await fixture(); const key = randomBytes(32), nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
    const encrypted = Buffer.concat([cipher.update(f.bytes), cipher.final()]);
    await fs.writeFile(f.output, Buffer.concat([Buffer.from('TONGZHOU-AES256GCM-v1\n'), nonce, cipher.getAuthTag(), encrypted]), {mode: 0o600});
    await fs.writeFile(f.keyFile, key, {mode: 0o600});
    await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile})).rejects.toMatchObject({code: 'E_LEGACY_V1_REQUIRES_EXPLICIT_OPT_IN'});
    const result = await decrypt({source: f.output, output: f.restored, keyFile: f.keyFile, allowLegacyV1: true, expectedSha256: hash(f.bytes)});
    expect(result.gcmAuthenticated).toBe(true); expect(result.authenticatedHeader).toBe(false); expect(result.plaintextHashBound).toBe(false); expect(await fs.readFile(f.restored)).toEqual(f.bytes); await noTemps(f.root);
  });
  it('an output publication race preserves the existing file and source while removing only this operation key and temporaries', async () => {
    const f = await fixture(), sentinel = Buffer.from('another operation completed this target'); const actualLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
      if (target === f.output) await fs.writeFile(f.output, sentinel, {flag: 'wx', mode: 0o600});
      return actualLink(source, target);
    });
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'});
    expect(await fs.readFile(f.output)).toEqual(sentinel); expect(await fs.readFile(f.source)).toEqual(f.bytes);
    await missing(f.keyFile); await noTemps(f.root);
  });
  it.each(['short-success', 'zero', 'ENOSPC', 'EDQUOT'] as const)('handles controlled real fd %s writes without publishing an incomplete output', async kind => {
    const f = await fixture(); const originalOpen = fs.open.bind(fs); let hooked = false, actualPartialBytes = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (!hooked && String(args[0]).includes('.tongzhou-envelope-')) {
        hooked = true; const actualWrite = h.write.bind(h); let calls = 0;
        h.write = async (...writeArgs: any[]) => {
          calls++;
          if (kind === 'zero') return {bytesWritten: 0, buffer: writeArgs[0]};
          if (calls === 1) {const result = await actualWrite(writeArgs[0], writeArgs[1], Math.min(5, writeArgs[2]), writeArgs[3]); actualPartialBytes += result.bytesWritten; return result;}
          if (kind !== 'short-success') throw Object.assign(Error('synthetic private path must not be reported'), {code: kind});
          return actualWrite(...writeArgs);
        };
      }
      return h;
    });
    if (kind === 'short-success') {await encrypt(enc(f)); expect(actualPartialBytes).toBe(5); vi.restoreAllMocks(); await decrypt({source: f.output, output: f.restored, keyFile: f.keyFile}); expect(await fs.readFile(f.restored)).toEqual(f.bytes);}
    else {await expect(encrypt(enc(f))).rejects.toMatchObject({code: kind === 'zero' ? 'E_WRITE' : 'E_STORAGE_FULL'}); await missing(f.output); await missing(f.keyFile); if (kind !== 'zero') expect(actualPartialBytes).toBe(5);}
    expect(await fs.readFile(f.source)).toEqual(f.bytes); await noTemps(f.root);
  });
  it.each(['zero', 'ENOSPC'] as const)('decrypt fd %s failure removes private plaintext temporary and preserves encrypted source/key', async kind => {
    const f = await fixture(Buffer.alloc(128 * 1024, 2)); await encrypt(enc(f)); const encryptedHash = hash(await fs.readFile(f.output)), keyHash = hash(await fs.readFile(f.keyFile));
    const originalOpen = fs.open.bind(fs); let partial = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (String(args[0]).includes('.tongzhou-envelope-')) {
        const actualWrite = h.write.bind(h); let calls = 0;
        h.write = async (...a: any[]) => {calls++; if (kind === 'zero') return {bytesWritten: 0, buffer: a[0]}; if (calls === 1) {const result = await actualWrite(a[0], a[1], 5, a[3]); partial += result.bytesWritten; return result;} throw Object.assign(Error('synthetic'), {code: 'ENOSPC'});};
      }
      return h;
    });
    await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile})).rejects.toMatchObject({code: kind === 'zero' ? 'E_WRITE' : 'E_STORAGE_FULL'});
    if (kind !== 'zero') expect(partial).toBe(5);
    await missing(f.restored); expect(hash(await fs.readFile(f.output))).toBe(encryptedHash); expect(hash(await fs.readFile(f.keyFile))).toBe(keyHash); await noTemps(f.root);
  });
  it('rejects hardlinks, symlinks, public source/key permissions and nonprivate output directories', async () => {
    const f = await fixture(); const alias = join(f.root, 'alias'); await fs.link(f.source, alias);
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_PRIVATE_FILE'}); await fs.unlink(alias);
    await fs.symlink(f.source, alias); await expect(encrypt({...enc(f), source: alias})).rejects.toBeTruthy(); await fs.unlink(alias);
    await fs.chmod(f.source, 0o644); await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_PRIVATE_FILE'}); await fs.chmod(f.source, 0o600);
    await fs.chmod(f.root, 0o755); await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_PRIVATE_DIRECTORY'}); await fs.chmod(f.root, 0o700);
    await encrypt(enc(f)); await fs.chmod(f.keyFile, 0o644); await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile})).rejects.toMatchObject({code: 'E_PRIVATE_FILE'}); await missing(f.restored); await noTemps(f.root);
  });
  it('detects a real same-size source mutation during the second read and publishes neither key nor ciphertext', async () => {
    const f = await fixture(Buffer.alloc(3 * 64 * 1024, 4)); const originalOpen = fs.open.bind(fs); let changed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (args[0] === f.source && args[1] === (constants.O_RDONLY | constants.O_NOFOLLOW)) {
        const read = h.read.bind(h); let readBytes = 0;
        h.read = async (...readArgs: any[]) => {const result = await read(...readArgs); readBytes += result.bytesRead;
          if (!changed && readBytes > f.bytes.length) {changed = true; const writer = await originalOpen(f.source, 'r+'); try {await writer.write(Buffer.from([9]), 0, 1, f.bytes.length - 1);} finally {await writer.close();}}
          return result;
        };
      }
      return h;
    });
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_SOURCE_CHANGED'}); expect(changed).toBe(true);
    await missing(f.output); await missing(f.keyFile); await noTemps(f.root);
  });
  it('abort after creating a private decrypt temporary never publishes plaintext', async () => {
    const f = await fixture(Buffer.alloc(128 * 1024, 1)); await encrypt(enc(f)); const controller = new AbortController(), originalOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {const h = await (originalOpen as any)(...args); if (String(args[0]).includes('.tongzhou-envelope-')) controller.abort(); return h;});
    await expect(decrypt({source: f.output, output: f.restored, keyFile: f.keyFile, signal: controller.signal})).rejects.toMatchObject({code: 'E_ABORTED'}); await missing(f.restored); await noTemps(f.root);
  });
  it.each(['chmod', 'stat'] as const)('temporary %s failure closes its created fd and removes its own inode', async kind => {
    const f = await fixture(); const originalOpen = fs.open.bind(fs); let closed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (String(args[0]).includes('.tongzhou-envelope-')) {
        const close = h.close.bind(h); h.close = async () => {await close(); closed = true;};
        if (kind === 'stat') {const stat = h.stat.bind(h); let calls = 0; h.stat = async (...a: any[]) => {if (++calls === 1) return stat(...a); throw Object.assign(Error('synthetic setup failure'), {code: 'EIO'});};}
        else h.chmod = async () => {throw Object.assign(Error('synthetic setup failure'), {code: 'EIO'});};
      }
      return h;
    });
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_IO'}); expect(closed).toBe(true);
    await missing(f.output); await missing(f.keyFile); expect(await fs.readFile(f.source)).toEqual(f.bytes); await noTemps(f.root);
  });
  it('replacement before the first temporary pathname observation preserves the foreign file and closes the created fd', async () => {
    const f = await fixture(), originalOpen = fs.open.bind(fs), originalLstat = fs.lstat.bind(fs); let replacement: string | undefined, createdClosed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (String(args[0]).includes('.tongzhou-envelope-')) {const close = h.close.bind(h); h.close = async () => {await close(); createdClosed = true;};}
      return h;
    });
    vi.spyOn(fs, 'lstat').mockImplementation(async (...args: any[]) => {
      if (!replacement && String(args[0]).includes('.tongzhou-envelope-')) {
        replacement = String(args[0]); await fs.unlink(replacement); await fs.writeFile(replacement, 'foreign before first observation', {flag: 'wx', mode: 0o600});
      }
      return (originalLstat as any)(...args);
    });
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_CLEANUP_INCOMPLETE'});
    expect(createdClosed).toBe(true); expect(replacement).toBeDefined(); expect(await fs.readFile(replacement!, 'utf8')).toBe('foreign before first observation');
    await missing(f.output); await missing(f.keyFile); expect(await fs.readFile(f.source)).toEqual(f.bytes);
    expect((await fs.readdir(f.root)).filter(x => x.startsWith('.tongzhou-envelope-'))).toEqual([replacement!.slice(f.root.length + 1)]);
  });
  it('unavailable created-fd identity reports incomplete cleanup and never guesses ownership from the pathname', async () => {
    const f = await fixture(), originalOpen = fs.open.bind(fs); let unknownPath: string | undefined, createdClosed = false, statCalls = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (String(args[0]).includes('.tongzhou-envelope-')) {
        unknownPath = String(args[0]); const close = h.close.bind(h); h.close = async () => {await close(); createdClosed = true;};
        h.stat = async () => {statCalls++; throw Object.assign(Error('synthetic unavailable fd identity'), {code: 'EIO'});};
      }
      return h;
    });
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_CLEANUP_INCOMPLETE'});
    expect(createdClosed).toBe(true); expect(statCalls).toBe(2); expect(unknownPath).toBeDefined(); expect((await fs.lstat(unknownPath!)).size).toBe(0);
    await missing(f.output); await missing(f.keyFile); expect(await fs.readFile(f.source)).toEqual(f.bytes);
  });
  it('source close failure still attempts key close and clears uncommitted private plaintext', async () => {
    const f = await fixture(); await encrypt(enc(f)); const wrong = join(f.root, 'wrong.key'); await fs.writeFile(wrong, randomBytes(32), {mode: 0o600});
    const originalOpen = fs.open.bind(fs); let sourceClosed = false, keyClosed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args), close = h.close.bind(h);
      if (args[0] === f.output) h.close = async () => {await close(); sourceClosed = true; throw Object.assign(Error('synthetic'), {code: 'EIO'});};
      if (args[0] === wrong) h.close = async () => {await close(); keyClosed = true;};
      return h;
    });
    await expect(decrypt({source: f.output, output: f.restored, keyFile: wrong})).rejects.toMatchObject({code: 'E_CLEANUP_INCOMPLETE'});
    expect(sourceClosed).toBe(true); expect(keyClosed).toBe(true); await missing(f.restored); await noTemps(f.root);
  });
  it('cleanup failure reports incomplete cleanup without deleting already verified committed artifacts', async () => {
    const f = await fixture(); const originalOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args);
      if (args[0] === f.source) {const close = h.close.bind(h); h.close = async () => {await close(); throw Object.assign(Error('synthetic'), {code: 'EIO'});};}
      return h;
    });
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_CLEANUP_INCOMPLETE'}); vi.restoreAllMocks();
    await decrypt({source: f.output, output: f.restored, keyFile: f.keyFile}); expect(await fs.readFile(f.restored)).toEqual(f.bytes); await noTemps(f.root);
  });
  it.each(['rewrite', 'replace'] as const)('a %s during fs.link cannot publish a falsely verified canonical envelope', async kind => {
    const f = await fixture(), originalLink = fs.link.bind(fs); let replacement: string | undefined;
    vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
      if (target === f.output) {
        if (kind === 'rewrite') {const h = await fs.open(source, 'r+'); try {await h.write(Buffer.from([0]), 0, 1, 0);} finally {await h.close();}}
        else {await fs.unlink(source); await fs.writeFile(source, 'foreign fixture replacement', {flag: 'wx', mode: 0o600}); replacement = String(source);}
      }
      return originalLink(source, target);
    });
    let error: unknown; try {await encrypt(enc(f));} catch (caught) {error = caught;}
    await missing(f.keyFile); expect(await fs.readFile(f.source)).toEqual(f.bytes);
    if (replacement) {
      // A successful link to a replacement does not prove ownership of that
      // replacement. Preserve both names rather than deleting foreign bytes.
      expect(await fs.readFile(replacement, 'utf8')).toBe('foreign fixture replacement');
      expect(await fs.readFile(f.output, 'utf8')).toBe('foreign fixture replacement');
    } else {await missing(f.output); await noTemps(f.root);}
    expect(error).toMatchObject({code: kind === 'rewrite' ? 'E_TEMP_CHANGED' : 'E_CLEANUP_INCOMPLETE'});
  });
  it('empty input roundtrips, limits are enforced, and CLI rejects ambiguous or unknown flags without output', async () => {
    const f = await fixture(Buffer.alloc(0)); const result = await encrypt(enc(f)); expect(result.plaintextBytes).toBe(0);
    await decrypt({source: f.output, output: f.restored, keyFile: f.keyFile}); expect((await fs.stat(f.restored)).size).toBe(0);
    await expect(encrypt({source: f.source, output: join(f.root, 'extra'), keyFile: join(f.root, 'extra.key'), maxBytes: Infinity})).rejects.toMatchObject({code: 'E_SIZE_LIMIT'});
    for (const args of [['encrypt', '--source', f.source, '--source', f.source], ['encrypt', '--shell', 'untrusted'], ['decrypt', '--allow-legacy-v1', '--allow-legacy-v1']]) {
      const child = spawnSync(process.execPath, [toolPath, ...args], {encoding: 'utf8'}); expect(child.status).toBe(65); expect(child.stdout).toBe(''); expect(JSON.parse(child.stderr).code).toBe('E_ARGUMENT');
    }
    await noTemps(f.root);
  });
});
