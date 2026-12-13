import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join, resolve} from 'node:path';

const {
  readEncryptedBackupDelivery: read,
  validateEncryptedBackupDeliveryDescriptor: validateDescriptor,
  validateEncryptedBackupDeliveryReaderRequest: validateRequest,
  parseEncryptedBackupDeliveryReaderMessages: parseMessages,
  encryptedDeliveryReaderCli: cli,
} = await import(new URL('../scripts/cloud-backup-delivery-reader.mjs', import.meta.url).href);
const uid = process.getuid!(), gid = process.getgid!();
const artifacts = resolve('.local/aliyun-deployment-20261011/daily-prepared-20261013/receiver-protocol-20261013/broker');
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const binding = {jobId: '11111111-2222-4333-8444-555555555555', operationsConfigSha256: '1'.repeat(64), sourceIdentity: '2'.repeat(64), serviceConfigurationIdentity: '3'.repeat(64), backupManifestSha256: '4'.repeat(64), outboxConfigSha256: '5'.repeat(64)};
const pins = {expectedDeliveryConfigurationSha256: '6'.repeat(64), expectedOutboxConfigSha256: binding.outboxConfigSha256, expectedOperationsConfigSha256: binding.operationsConfigSha256, expectedSourceIdentity: binding.sourceIdentity, expectedServiceConfigurationIdentity: binding.serviceConfigurationIdentity, recipientSpkiSha256: '7'.repeat(64), maxItemBytes: 1024 ** 2};
const itemId = sha(JSON.stringify({...binding, recipientSpkiSha256: pins.recipientSpkiSha256}));
const id = {dev: '1', ino: '2', size: '27000', mode: '33184', uid: '994', gid: '991', nlink: '1', mtimeNs: '1791840000000000000', ctimeNs: '1791840000000000000'};
const listRequest = {op: 'list', after: null, limit: 20};
const blockRequest = () => ({op: 'read', itemId, descriptorSha256: '8'.repeat(64), fileIdentity: {...id}, offset: 0, length: 32768});
const config = (deliveryRoot: string, sourcePublisherUid = uid + 1) => ({format: 'tongzhou-encrypted-backup-delivery-reader-v1', deliveryRoot, sourcePublisherUid, deliveryGid: gid, readerUid: uid, ...pins});
afterEach(() => vi.restoreAllMocks());

// These descriptor bytes and metadata are explicitly synthetic protocol data.
// No root ownership, independent reader account, SSH or successful broker file
// reading is simulated or claimed on this current non-root Mac process.
function syntheticDescriptor() {
  const ready: any = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId, binding: {...binding}, recipientSpkiSha256: pins.recipientSpkiSha256, plaintextBytes: 26000, plaintextSha256: '9'.repeat(64), envelopeBytes: 27000, envelopeSha256: 'a'.repeat(64), archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}], delivery: 'not-configured'};
  const descriptor: any = {format: 'tongzhou-encrypted-backup-delivery-item-v1', status: 'ready', itemId, binding: ready.binding, recipientSpkiSha256: ready.recipientSpkiSha256, plaintextBytes: ready.plaintextBytes, plaintextSha256: ready.plaintextSha256, envelopeBytes: ready.envelopeBytes, envelopeSha256: ready.envelopeSha256, sourceReadySha256: sha(Buffer.from(JSON.stringify(ready, null, 2) + '\n')), deliveryConfigurationSha256: pins.expectedDeliveryConfigurationSha256, gcmAuthenticated: false};
  return {ready, descriptor};
}
async function* pieces(bytes: Buffer, chunkBytes = bytes.length) {for (let n = 0; n < bytes.length; n += chunkBytes) yield bytes.subarray(n, n + chunkBytes);}
async function parsed(bytes: Buffer, chunkBytes?: number) {const result = []; for await (const message of parseMessages(pieces(bytes, chunkBytes))) result.push(message); return result;}
async function fixture() {
  await fs.mkdir(artifacts, {recursive: true, mode: 0o700}); expect((await fs.lstat(artifacts)).mode & 0o7777).toBe(0o700);
  const root = await fs.mkdtemp(join(artifacts, 'synthetic-rejected-')); await fs.chmod(root, 0o700);
  const deliveryRoot = join(root, 'delivery'); await fs.mkdir(deliveryRoot, {mode: 0o2750}); await fs.chmod(deliveryRoot, 0o2750);
  const report = join(root, 'scope.safe.json'); await fs.writeFile(report, encode({format: 'synthetic-broker-rejection-fixture-v1', actualUid: uid, actualGid: gid, synthetic: true, positiveBrokerFileReadClaimed: false}), {mode: 0o600});
  return {root, deliveryRoot, report};
}

describe('pure delivery descriptor validation (synthetic bytes; no owner evidence)', () => {
  it('accepts only canonical exact exporter fields and reconstructs the private source-ready digest', () => {
    const {ready, descriptor} = syntheticDescriptor(), bytes = encode(descriptor);
    expect(validateDescriptor(bytes, pins, itemId)).toEqual(descriptor);
    expect(descriptor.sourceReadySha256).toBe(sha(Buffer.from(JSON.stringify(ready, null, 2) + '\n')));
    expect(JSON.stringify(descriptor)).not.toContain(artifacts);
  });
  it.each(['operationsConfigSha256', 'sourceIdentity', 'serviceConfigurationIdentity', 'outboxConfigSha256'] as const)('rejects changed stream %s', field => {
    const {descriptor} = syntheticDescriptor(); descriptor.binding[field] = '0'.repeat(64);
    expect(() => validateDescriptor(encode(descriptor), pins, itemId)).toThrow('E_BINDING');
  });
  it.each(['recipientSpkiSha256', 'deliveryConfigurationSha256', 'itemId', 'status', 'format', 'gcmAuthenticated', 'plaintextBytes', 'envelopeBytes', 'plaintextSha256', 'sourceReadySha256', 'extra'] as const)('rejects descriptor %s defect', field => {
    const {descriptor} = syntheticDescriptor();
    if (field === 'gcmAuthenticated') descriptor[field] = true;
    else if (field === 'plaintextBytes') descriptor[field] = 0;
    else if (field === 'envelopeBytes') descriptor[field] = pins.maxItemBytes + 1;
    else if (field === 'plaintextSha256') descriptor[field] = 'not-a-sha';
    else if (field === 'status') descriptor[field] = 'uploading';
    else if (field === 'format') descriptor[field] = 'other-format';
    else if (field === 'extra') descriptor.secretPath = '/synthetic/not-read';
    else descriptor[field] = '0'.repeat(64);
    expect(() => validateDescriptor(encode(descriptor), pins, itemId)).toThrow();
  });
  it('binds the item ID calculation even when descriptor fields and source digest are rewritten together', () => {
    const {descriptor, ready} = syntheticDescriptor(); descriptor.binding.backupManifestSha256 = 'b'.repeat(64); ready.binding = descriptor.binding; descriptor.sourceReadySha256 = sha(Buffer.from(JSON.stringify(ready, null, 2) + '\n'));
    expect(() => validateDescriptor(encode(descriptor), pins, itemId)).toThrow('E_DESCRIPTOR');
  });
  it('rejects a compact re-encoding of the source-ready record used by the previous reader', () => {
    const {ready, descriptor} = syntheticDescriptor(); descriptor.sourceReadySha256 = sha(encode(ready));
    expect(() => validateDescriptor(encode(descriptor), pins, itemId)).toThrow('E_SOURCE_DESCRIPTOR');
  });
  it('requires the correct source-ready digest even with an otherwise valid descriptor', () => {
    const {descriptor} = syntheticDescriptor(); descriptor.envelopeSha256 = 'b'.repeat(64);
    expect(() => validateDescriptor(encode(descriptor), pins, itemId)).toThrow('E_SOURCE_DESCRIPTOR');
  });
  it.each(['extra-space', 'no-newline', 'duplicate-field', 'reorder-binding', 'reorder-record', 'invalid-utf8', 'too-big', 'zero'] as const)('rejects %s noncanonical bytes', condition => {
    const {descriptor} = syntheticDescriptor(); let bytes = encode(descriptor);
    if (condition === 'extra-space') bytes = Buffer.concat([bytes, Buffer.from(' ')]);
    if (condition === 'no-newline') bytes = bytes.subarray(0, bytes.length - 1);
    if (condition === 'duplicate-field') bytes = Buffer.from(bytes.toString().replace('"gcmAuthenticated":false', '"gcmAuthenticated":false,"gcmAuthenticated":false'));
    if (condition === 'reorder-binding') {descriptor.binding = Object.fromEntries(Object.entries(descriptor.binding).reverse()); bytes = encode(descriptor);}
    if (condition === 'reorder-record') bytes = encode(Object.fromEntries(Object.entries(descriptor).reverse()));
    if (condition === 'invalid-utf8') bytes = Buffer.from([0xff]);
    if (condition === 'too-big') bytes = Buffer.alloc(65537);
    if (condition === 'zero') bytes = Buffer.alloc(0);
    expect(() => validateDescriptor(bytes, pins, itemId)).toThrow();
  });
  it('rejects missing or unknown pin fields and unsafe item limits', () => {
    const {descriptor} = syntheticDescriptor();
    for (const bad of [{...pins, configOwnerUid: 0}, {...pins, maxItemBytes: Number.MAX_SAFE_INTEGER}, {...pins, expectedSourceIdentity: undefined}]) expect(() => validateDescriptor(encode(descriptor), bad, itemId)).toThrow('E_CONFIG');
  });
});

describe('pure bounded wire requests and serial JSON-lines', () => {
  it('requires an explicit v2 profile for larger reads and keeps every request boundary', async () => {
    const format = 'tongzhou-encrypted-backup-delivery-reader-v2';
    const request = {...blockRequest(), length: 256 * 1024};
    expect(() => validateRequest(request)).toThrow('E_REQUEST');
    expect(validateRequest(request, format)).toEqual(request);
    const messages = [];
    for await (const m of parseMessages(pieces(encode({id: 1, request}), 7), format)) messages.push(m);
    expect(messages).toEqual([{id: 1, request}]);
    for (const bad of [{...request, length: 256 * 1024 + 1}, {...request, op: 'ack'}, {...request, path: '/not-authorized'}, {...request, offset: -1}])
      expect(() => validateRequest(bad, format)).toThrow('E_REQUEST');
    expect(() => validateRequest(request, 'unknown-profile')).toThrow('E_REQUEST');
  });
  it('accepts three exact operations, all unsigned metadata strings, and makes a private request copy', () => {
    for (const request of [listRequest, {op: 'describe', itemId}, blockRequest()]) expect(validateRequest(request)).toEqual(request);
    const request = blockRequest(), copy = validateRequest(request); request.fileIdentity.ino = '999'; expect(copy.fileIdentity.ino).toBe('2');
  });
  it('accepts the same exact file identity after another JSON encoder reorders its fields', async () => {
    const request = blockRequest(), reordered = {...request, fileIdentity: Object.fromEntries(Object.entries(request.fileIdentity).sort(([a], [b]) => a.localeCompare(b)))};
    expect(validateRequest(reordered)).toEqual(request);
    expect(await parsed(encode({id: 1, request: reordered}), 7)).toEqual([{id: 1, request}]);
    expect(() => validateRequest({...reordered, fileIdentity: {...reordered.fileIdentity, path: '/not-authorized'}})).toThrow('E_REQUEST');
    expect(() => validateRequest({...reordered, fileIdentity: {...reordered.fileIdentity, ino: '-2'}})).toThrow('E_REQUEST');
  });
  it.each(['shell', 'sftp', 'ack', 'delete', 'upload', 'forward', 'read-path', 'unknown-field', 'traversal', 'huge-offset', 'negative-offset', 'fraction-offset', 'zero-length', 'large-length', 'negative-time', 'leading-zero', 'extra-identity'] as const)('rejects %s request', condition => {
    const request: any = blockRequest();
    if (['shell', 'sftp', 'ack', 'delete', 'upload', 'forward'].includes(condition)) request.op = condition;
    if (condition === 'read-path') request.path = '/synthetic/not-read';
    if (condition === 'unknown-field') request.signal = null;
    if (condition === 'traversal') request.itemId = '../backup';
    if (condition === 'huge-offset') request.offset = Number.MAX_SAFE_INTEGER + 1;
    if (condition === 'negative-offset') request.offset = -1;
    if (condition === 'fraction-offset') request.offset = 0.5;
    if (condition === 'zero-length') request.length = 0;
    if (condition === 'large-length') request.length = 32769;
    if (condition === 'negative-time') request.fileIdentity.mtimeNs = '-1';
    if (condition === 'leading-zero') request.fileIdentity.dev = '01';
    if (condition === 'extra-identity') request.fileIdentity.path = '/synthetic/not-read';
    expect(() => validateRequest(request)).toThrow('E_REQUEST');
  });
  it.each([{...listRequest, limit: 51}, {...listRequest, limit: 0}, {...listRequest, after: '../'}, {...listRequest, root: '/'}, {op: 'describe', itemId, path: '/synthetic'}])('rejects unbounded listing or extra fields %#', request => expect(() => validateRequest(request)).toThrow('E_REQUEST'));
  it('decodes split serial frames in order and permits exactly 4096 bytes per line', async () => {
    const first = encode({id: 1, request: listRequest}), second = encode({id: 2, request: {op: 'describe', itemId}});
    expect(await parsed(Buffer.concat([first, second]), 7)).toEqual([{id: 1, request: listRequest}, {id: 2, request: {op: 'describe', itemId}}]);
    const padded = Buffer.concat([Buffer.alloc(4096 - first.length, 32), first]);
    expect(padded.length).toBe(4096); expect(await parsed(padded, 1)).toHaveLength(1);
    await expect(parsed(Buffer.concat([Buffer.from(' '), padded]), 1)).rejects.toMatchObject({code: 'E_REQUEST_SIZE'});
  });
  it.each(['oversize', 'empty', 'empty-line', 'truncated', 'two-json', 'invalid-utf8', 'wrong-id', 'repeated-id', 'extra-field', 'malformed-request'] as const)('rejects %s framing without continuing', async condition => {
    const first = encode({id: 1, request: listRequest}); let bytes = first;
    if (condition === 'oversize') bytes = Buffer.concat([Buffer.alloc(4097, 32), first]);
    if (condition === 'empty') bytes = Buffer.alloc(0);
    if (condition === 'empty-line') bytes = Buffer.from('\n');
    if (condition === 'truncated') bytes = first.subarray(0, first.length - 1);
    if (condition === 'two-json') bytes = Buffer.from('{} {}\n');
    if (condition === 'invalid-utf8') bytes = Buffer.from([0xff, 10]);
    if (condition === 'wrong-id') bytes = encode({id: 2, request: listRequest});
    if (condition === 'repeated-id') bytes = Buffer.concat([first, first]);
    if (condition === 'extra-field') bytes = encode({id: 1, request: listRequest, command: 'shell'});
    if (condition === 'malformed-request') bytes = encode({id: 1, request: {...listRequest, path: '/synthetic'}});
    await expect(parsed(bytes, 11)).rejects.toBeTruthy();
  });
  it('supports a persistent session beyond 10000 blocks without buffering its requests', async () => {
    async function* messages() {for (let n = 1; n <= 10001; n++) yield encode({id: n, request: listRequest});}
    let count = 0; for await (const message of parseMessages(messages())) {count++; expect(message.id).toBe(count);} expect(count).toBe(10001);
  });
  it('caps a streamed session after 524300 accepted messages without collecting them', async () => {
    async function* messages() {for (let n = 1; n <= 524301; n++) yield encode({id: n, request: listRequest});}
    let count = 0;
    const consume = async () => {for await (const message of parseMessages(messages())) {count++; if (message.id !== count) throw Error('synthetic sequence mismatch');}};
    await expect(consume()).rejects.toMatchObject({code: 'E_REQUEST'}); expect(count).toBe(524300);
  });
});

describe.skipIf(process.platform === 'win32' || uid === 0)('real current UID/GID rejection boundaries (no root or independent-owner fixture)', () => {
  it('rejects the actual same reader/publisher identity before reading any filesystem content', async () => {
    const open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'lstat');
    await expect(read(config('/synthetic/not-read', uid), listRequest)).rejects.toMatchObject({code: 'E_READER'});
    expect(open).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled();
  });
  it.each(['root-reader', 'root-publisher', 'false-reader', 'false-group', 'owner-override', 'unknown-config', 'relative-root', 'command-request'] as const)('rejects %s before file IO', async condition => {
    const c: any = config('/synthetic/not-read'), open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'lstat'); let request: any = listRequest;
    if (condition === 'root-reader') c.readerUid = 0;
    if (condition === 'root-publisher') c.sourcePublisherUid = 0;
    if (condition === 'false-reader') c.readerUid = uid + 2;
    if (condition === 'false-group') c.deliveryGid = 4294967294;
    if (condition === 'owner-override') c.configOwnerUid = 0;
    if (condition === 'unknown-config') c.command = '/bin/sh';
    if (condition === 'relative-root') c.deliveryRoot = 'relative';
    if (condition === 'command-request') request = {op: 'shell', command: '/bin/sh'};
    await expect(read(c, request)).rejects.toBeTruthy(); expect(open).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled();
  });
  it('rejects an actual current-UID delivery tree claimed as another publisher, preserving bytes and metadata', async () => {
    const f = await fixture(), marker = join(f.deliveryRoot, 'private-marker'); await fs.writeFile(marker, 'synthetic retained rejection marker\n', {mode: 0o600});
    const before = await fs.lstat(marker, {bigint: true}), open = vi.spyOn(fs, 'open');
    await expect(read(config(f.deliveryRoot), listRequest)).rejects.toMatchObject({code: 'E_DIRECTORY'});
    expect(open).not.toHaveBeenCalled(); expect(await fs.lstat(marker, {bigint: true})).toMatchObject({ino: before.ino, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs}); expect(await fs.readFile(marker, 'utf8')).toBe('synthetic retained rejection marker\n');
  });
  it('CLI rejects actual non-root immutable-looking configuration without consuming stdin or leaking its path', async () => {
    const f = await fixture(), path = join(f.root, 'config.json'); await fs.writeFile(path, encode(config(f.deliveryRoot)), {mode: 0o444});
    const outputs: any[] = []; let consumed = false;
    async function* input() {consumed = true; yield encode({id: 1, request: listRequest});}
    expect(await cli(['--config', path], input(), (value: unknown) => {outputs.push(value);})).toBe(1);
    expect(consumed).toBe(false); expect(outputs).toEqual([{format: 'tongzhou-encrypted-backup-delivery-reader-error-v1', status: 'failed', error: 'E_DIRECTORY'}]); expect(JSON.stringify(outputs)).not.toContain(f.root);
  });
  it('CLI accepts no request, owner, shell or path argv and returns only safe error fields', async () => {
    for (const args of [[], ['--config', '/synthetic', '--owner', String(uid)], ['shell'], ['--config', '/synthetic', '--path', '/private']]) {
      const outputs: any[] = []; expect(await cli(args, pieces(Buffer.alloc(0)), (value: unknown) => outputs.push(value))).toBe(1);
      expect(outputs).toEqual([{format: 'tongzhou-encrypted-backup-delivery-reader-error-v1', status: 'failed', error: 'E_CLI'}]);
    }
  });
  it('CLI waits for its async output callback and contains arbitrary output errors', async () => {
    let completed = false;
    expect(await cli([], pieces(Buffer.alloc(0)), async () => {await Promise.resolve(); completed = true;})).toBe(1); expect(completed).toBe(true);
    expect(await cli([], pieces(Buffer.alloc(0)), async () => {throw Error('/synthetic/private/path');})).toBe(1);
  });
});
