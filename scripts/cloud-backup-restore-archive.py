#!/usr/bin/python3
"""Extract only authenticated, bounded regular PAX members into a fresh root."""
import hashlib
import json
import os
import stat
import sys
import tarfile

def main():
    source, target, maximum = sys.argv[1:]
    maximum = int(maximum)
    if maximum <= 0 or maximum > 16 * 1024 ** 3:
        raise ValueError('budget')
    os.mkdir(target, 0o700)
    names, total = set(), 0
    with tarfile.open(source, mode='r|', encoding='utf-8', errors='strict') as archive:
        for member in archive:
            parts = member.name.split('/')
            if (len(names) >= 100000 or not member.isfile() or member.size < 0 or
                member.name.startswith('/') or '\\' in member.name or
                any(not p or p in ('.', '..') or any(ord(c) < 32 or ord(c) == 127 for c in p) for p in parts) or
                len(member.name) > 4096 or member.name in names):
                raise ValueError('member')
            total += member.size
            if total > maximum:
                raise ValueError('size')
            names.add(member.name)
            parent = target
            for part in parts[:-1]:
                parent = os.path.join(parent, part)
                try:
                    os.mkdir(parent, 0o700)
                except FileExistsError:
                    if not stat.S_ISDIR(os.lstat(parent).st_mode):
                        raise ValueError('directory')
            path = os.path.join(parent, parts[-1])
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                stream, remaining = archive.extractfile(member), member.size
                while remaining:
                    value = stream.read(min(65536, remaining))
                    if not value:
                        raise ValueError('truncated')
                    remaining -= len(value)
                    view = memoryview(value)
                    while view:
                        written = os.write(fd, view)
                        if written <= 0:
                            raise ValueError('write')
                        view = view[written:]
                os.fsync(fd)
            finally:
                os.close(fd)
    manifest_path = os.path.join(target, 'manifest.json')
    if os.stat(manifest_path).st_size > 16 * 1024 ** 2:
        raise ValueError('manifest')
    with open(manifest_path, 'rb') as value:
        manifest = json.load(value)
    expected = {item['path'] for item in manifest['files']}
    if len(expected) != len(manifest['files']) or names != expected | {'manifest.json'}:
        raise ValueError('inventory')
    for item in manifest['files']:
        digest = hashlib.sha256()
        with open(os.path.join(target, item['path']), 'rb') as value:
            while True:
                data = value.read(65536)
                if not data:
                    break
                digest.update(data)
        if digest.hexdigest() != item['hash']:
            raise ValueError('hash')
    print(json.dumps({'extracted': len(names), 'bytes': total}))

if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('E_CONFIRM_ARCHIVE', file=sys.stderr)
        sys.exit(1)
