import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth } from '../apps/server/src/auth.js';
import { Store } from '../apps/server/src/store.js';
import { preparePrivateBootstrap } from '../apps/server/src/friends-bootstrap.js';
import { backup } from '../scripts/backup.js';

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'tongzhou-private-bootstrap-'));
  const store = new Store(join(root, 'data')), auth = new Auth(store);
  return { root, store, auth, path: join(root, 'bootstrap-token'), close() { store.close(); rmSync(root, { recursive: true }); } };
};
const tokenAt = (path: string): string => JSON.parse(readFileSync(path, 'utf8')).token;

describe.skipIf(process.platform === 'win32')('friends 首次所有者私有凭证', () => {
  it('只创建固定600文件，数据库只留摘要；重启复用准确原文件与凭证', () => {
    const f = fixture();
    try {
      const first = preparePrivateBootstrap(f.auth, f.root), token = tokenAt(first.tokenFilePath!);
      const before = lstatSync(f.path), record = f.store.get<any>('bootstrap', 'owner');
      expect(before.mode & 0o7777).toBe(0o600); expect(before.nlink).toBe(1);
      expect(record.token).toBeUndefined(); expect(record.tokenHash).not.toBe(token);
      const again = preparePrivateBootstrap(new Auth(f.store), f.root);
      expect(again.tokenFilePath).toBe(first.tokenFilePath); expect(tokenAt(f.path)).toBe(token);
      expect(lstatSync(f.path).ino).toBe(before.ino); expect(f.store.get('bootstrap', 'owner')).toEqual(record);
    } finally { f.close(); }
  });
  it('成功建号后消费一次；重开不生成凭证，失败建号不能提前删除', () => {
    const f = fixture();
    try {
      const prepared = preparePrivateBootstrap(f.auth, f.root);
      expect(() => prepared.consume()).toThrow('不完整');
      expect(() => f.auth.bootstrap(tokenAt(f.path), '合成主人', 'bad')).toThrow();
      expect(lstatSync(f.path).isFile()).toBe(true);
      f.auth.bootstrap(tokenAt(f.path), '合成主人', 'synthetic-password');
      prepared.consume(); prepared.consume();
      expect(() => lstatSync(f.path)).toThrow();
      expect(preparePrivateBootstrap(new Auth(f.store), f.root).tokenFilePath).toBeUndefined();
      expect(f.store.all('bootstrap')).toEqual([]);
    } finally { f.close(); }
  });
  it('文件或DB缺一件时拒绝且不旋转、覆盖原记录', () => {
    for (const missing of ['file', 'db']) {
      const f = fixture();
      try {
        preparePrivateBootstrap(f.auth, f.root); const record = f.store.get('bootstrap', 'owner');
        if (missing === 'file') unlinkSync(f.path); else f.store.delete('bootstrap', 'owner');
        expect(() => preparePrivateBootstrap(f.auth, f.root)).toThrow('不完整');
        if (missing === 'file') expect(f.store.get('bootstrap', 'owner')).toEqual(record);
        else expect(tokenAt(f.path)).toBeTruthy();
      } finally { f.close(); }
    }
  });
  it('凭证与DB不一致、异常格式均拒绝且保留原字节', () => {
    for (const content of [JSON.stringify({ format: 'tongzhou-owner-bootstrap-v1', token: 'x'.repeat(48) }), 'not-json', 'a'.repeat(513)]) {
      const f = fixture();
      try {
        preparePrivateBootstrap(f.auth, f.root); const record = f.store.get('bootstrap', 'owner');
        writeFileSync(f.path, content, { mode: 0o600 });
        expect(() => preparePrivateBootstrap(f.auth, f.root)).toThrow('不完整');
        expect(readFileSync(f.path, 'utf8')).toBe(content); expect(f.store.get('bootstrap', 'owner')).toEqual(record);
      } finally { f.close(); }
    }
  });
  it('拒绝凭证软链接、硬链接与宽松权限；不改已有文件权限', () => {
    for (const variant of ['symlink', 'hardlink', 'permissions']) {
      const f = fixture();
      try {
        preparePrivateBootstrap(f.auth, f.root);
        if (variant === 'permissions') chmodSync(f.path, 0o640);
        else { renameSync(f.path, join(f.root, 'original')); if (variant === 'symlink') symlinkSync('original', f.path); else linkSync(join(f.root, 'original'), f.path); }
        expect(() => preparePrivateBootstrap(f.auth, f.root)).toThrow('不完整');
        if (variant === 'permissions') expect(lstatSync(f.path).mode & 0o7777).toBe(0o640);
      } finally { f.close(); }
    }
  });
  it('拒绝宽松或链接服务根；允许系统祖先链接规范化', () => {
    const f = fixture();
    try {
      chmodSync(f.root, 0o750); expect(() => preparePrivateBootstrap(f.auth, f.root)).toThrow('不完整'); chmodSync(f.root, 0o700);
      const alias = join(f.root, 'root-alias'); symlinkSync(f.root, alias);
      expect(() => preparePrivateBootstrap(f.auth, alias)).toThrow('不完整');
      const ancestor = join(f.root, 'ancestor'); symlinkSync(f.root, ancestor);
      const root = join(f.root, 'child'); mkdirSync(root, { mode: 0o700 });
      expect(preparePrivateBootstrap(f.auth, join(ancestor, 'child')).tokenFilePath).toBe(join(realpathSync(root), 'bootstrap-token'));
    } finally { f.close(); }
  });
  it('消费发现文件替换时保留外来文件；已有账号也不删除残余文件', () => {
    const f = fixture();
    try {
      const prepared = preparePrivateBootstrap(f.auth, f.root), original = readFileSync(f.path);
      f.auth.bootstrap(tokenAt(f.path), '合成主人', 'synthetic-password');
      renameSync(f.path, join(f.root, 'original')); writeFileSync(f.path, original, { mode: 0o600 });
      expect(() => prepared.consume()).toThrow('不完整'); expect(readFileSync(f.path)).toEqual(original);
      expect(preparePrivateBootstrap(new Auth(f.store), f.root).tokenFilePath).toBeUndefined(); expect(readFileSync(f.path)).toEqual(original);
    } finally { f.close(); }
  });
  it('只允许内部合成固定token；真实默认仍用随机值', () => {
    const f = fixture();
    try {
      preparePrivateBootstrap(f.auth, f.root, 'synthetic-friends-bootstrap-token-20261013');
      expect(tokenAt(f.path)).toBe('synthetic-friends-bootstrap-token-20261013');
      expect(f.store.all('user')).toEqual([]);
    } finally { f.close(); }
  });
  it('实际备份不包含私有凭证，并清除副本bootstrap/session而保留源', async () => {
    const area = mkdtempSync(join(tmpdir(), 'tongzhou-bootstrap-backup-')), root = join(area, 'source'), target = join(area, 'backup');
    mkdirSync(root, { mode: 0o700 });
    const store = new Store(join(root, 'data')), auth = new Auth(store);
    let closed = false;
    try {
      const prepared = preparePrivateBootstrap(auth, root, 'synthetic-backup-bootstrap-token-20261013');
      // A synthetic session row exercises credential removal without creating
      // an account, Engine, network listener or model runtime.
      auth.createSession('synthetic-uncreated-owner');
      const bootstrapBefore = store.all('bootstrap'), sessionsBefore = store.all('session'), credentialBefore = readFileSync(prepared.tokenFilePath!);
      expect(store.all('user')).toEqual([]);
      store.close(); closed = true;
      const dbPath = join(root, 'data/workbench.sqlite'), sourceBytes = readFileSync(dbPath), walPath = `${dbPath}-wal`;
      expect(existsSync(walPath) ? lstatSync(walPath).size : 0).toBe(0);
      await backup(root, target);
      const manifest = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'));
      expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(['data/workbench.sqlite']);
      expect(existsSync(join(target, 'bootstrap-token'))).toBe(false);
      expect(readFileSync(prepared.tokenFilePath!)).toEqual(credentialBefore);
      expect(readFileSync(dbPath)).toEqual(sourceBytes);
      for (const [location, expectedBootstrap, expectedSessions] of [[dbPath, bootstrapBefore, sessionsBefore], [join(target, 'data/workbench.sqlite'), [], []]] as const) {
        const db = new DatabaseSync(location, { readOnly: true });
        try {
          const rows = (kind: string) => (db.prepare('SELECT body FROM objects WHERE kind=?').all(kind) as { body: string }[]).map(row => JSON.parse(row.body));
          expect(rows('bootstrap')).toEqual(expectedBootstrap); expect(rows('session')).toEqual(expectedSessions);
          expect(rows('user')).toEqual([]);
          expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' });
        } finally { db.close(); }
      }
    } finally { if (!closed) store.close(); rmSync(area, { recursive: true }); }
  });
});
