#!/usr/bin/python3
"""Fixed read-only Python 3.6+ PAX stream; no archive/key file is created."""
import hashlib
import json
import os
import stat
import sys
import tarfile

LIMIT = 16 * 1024 * 1024
KEYS = ('dev', 'ino', 'size', 'mode', 'uid', 'nlink', 'mtimeNs', 'ctimeNs')

def identity(s):
    return dict(zip(KEYS, (str(s.st_dev), str(s.st_ino), str(s.st_size),
                         str(s.st_mode), str(s.st_uid), str(s.st_nlink),
                         str(s.st_mtime_ns), str(s.st_ctime_ns))))

def check(s, expected, directory=False):
    if identity(s) != expected or (not stat.S_ISDIR(s.st_mode) if directory else
                                  not stat.S_ISREG(s.st_mode)):
        raise ValueError('identity')

class CheckedReader:
    def __init__(self, fd, size, digest):
        self.fd, self.size, self.expected = fd, size, digest
        self.count, self.digest = 0, hashlib.sha256()
    def read(self, size):
        value = os.read(self.fd, min(size, 65536))
        self.count += len(value)
        self.digest.update(value)
        if self.count > self.size:
            raise ValueError('size')
        return value
    def finish(self):
        if self.count != self.size or os.read(self.fd, 1) or self.digest.hexdigest() != self.expected:
            raise ValueError('hash')

def main():
    raw = sys.stdin.buffer.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError('inventory')
    inv = json.loads(raw.decode('utf-8', 'strict'))
    if set(inv) != {'format', 'root', 'directories', 'files'} or inv['format'] != 'tongzhou-backup-archive-input-v1':
        raise ValueError('inventory')
    if not 1 <= len(inv['files']) <= 100000 or len(inv['directories']) > 100000:
        raise ValueError('inventory')
    dirs = {}
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    try:
        # Each parent remains open; all descendant opens use its pinned dirfd.
        dirs[''] = os.open(inv['root'], flags)
        check(os.fstat(dirs['']), inv['directories'][''], True)
        for path in sorted((p for p in inv['directories'] if p), key=lambda p: (p.count('/'), p)):
            parent, _, name = path.rpartition('/')
            dirs[path] = os.open(name, flags, dir_fd=dirs[parent])
            check(os.fstat(dirs[path]), inv['directories'][path], True)
        with tarfile.open(fileobj=sys.stdout.buffer, mode='w|', format=tarfile.PAX_FORMAT,
                          encoding='utf-8', errors='strict') as archive:
            for item in inv['files']:
                path = item['path']
                if not isinstance(path, str) or any(not p or p in ('.', '..') for p in path.split('/')):
                    raise ValueError('path')
                parent, _, name = path.rpartition('/')
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dirs[parent])
                try:
                    check(os.fstat(fd), item['identity'])
                    reader = CheckedReader(fd, int(item['identity']['size']), item['sha256'])
                    info = tarfile.TarInfo(path)
                    info.size = reader.size
                    info.mode, info.uid, info.gid, info.mtime = 0o600, 0, 0, 0
                    info.uname, info.gname = '', ''
                    archive.addfile(info, reader)
                    reader.finish()
                    check(os.fstat(fd), item['identity'])
                    check(os.stat(name, dir_fd=dirs[parent], follow_symlinks=False), item['identity'])
                finally:
                    os.close(fd)
        for path, fd in dirs.items():
            check(os.fstat(fd), inv['directories'][path], True)
            if path:
                parent, _, name = path.rpartition('/')
                check(os.stat(name, dir_fd=dirs[parent], follow_symlinks=False), inv['directories'][path], True)
        check(os.stat(inv['root'], follow_symlinks=False), inv['directories'][''], True)
        sys.stdout.buffer.flush()
    finally:
        for fd in dirs.values():
            os.close(fd)

if __name__ == '__main__':
    try:
        main()
    except BaseException:
        # Never print paths, input bytes, exception messages or a traceback.
        sys.stderr.write('E_ARCHIVE_STREAM\n')
        sys.exit(1)
