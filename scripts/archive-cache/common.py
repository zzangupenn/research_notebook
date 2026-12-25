import contextlib
import ctypes
import datetime
import fcntl
import hashlib
import json
import os
import re
import stat
import tempfile
from pathlib import Path


class ArchiveError(Exception):
    pass


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def fail(message):
    raise ArchiveError(message)


def key_parts(value):
    parts = value.strip("/").split("/") if value.strip("/") else []
    if any(part in ("", ".", "..", ".archive-cache") or
           any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in part) for part in parts):
        fail(f"Invalid archive path {value!r}")
    return parts


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(path, data, *, create=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        tmp = Path(file.name)
        try:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
            if create:
                os.link(tmp, path)
            else:
                os.replace(tmp, path)
            fsync_dir(path.parent)
        finally:
            tmp.unlink(missing_ok=True)


def write_json(path, value, **kwargs):
    atomic_write(path, (json.dumps(value, ensure_ascii=True) + "\n").encode(), **kwargs)


def read_json(path):
    return json.loads(path.read_text())


@contextlib.contextmanager
def lock(path, blocking=True):
    try:
        file = path.open("rb")
    except FileNotFoundError:
        file = path.open("ab")
    with file:
        fcntl.flock(file, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        yield


def fingerprint(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        before = os.fstat(file.fileno())
        if not stat.S_ISREG(before.st_mode):
            fail(f"Expected a regular file at {path}")
        digest = hashlib.sha256()
        for block in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(block)
        after = path.stat(follow_symlinks=False)
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            fail(f"File changed while reading {path}")
    return {"size": before.st_size, "mtime_ns": before.st_mtime_ns, "sha256": digest.hexdigest()}


def manifest(paths):
    result = {}
    inodes = {}

    def visit(path, relative):
        info = path.lstat()
        attrs = {attr: os.getxattr(path, attr, follow_symlinks=False).hex()
                 for attr in sorted(os.listxattr(path, follow_symlinks=False))}
        # rsync preserves modification times for directories and regular files.
        record = {"mode": stat.S_IMODE(info.st_mode), "mtime_ns": info.st_mtime_ns,
                  "xattrs": attrs}
        result[relative] = record
        if stat.S_ISLNK(info.st_mode):
            record.update(type="link", target=os.readlink(path))
        elif stat.S_ISDIR(info.st_mode):
            record["type"] = "dir"
            for child in sorted(path.iterdir()):
                key_parts(child.name)
                visit(child, relative + "/" + child.name)
        elif stat.S_ISREG(info.st_mode):
            inode = (info.st_dev, info.st_ino)
            if inode not in inodes:
                inodes[inode] = (relative, fingerprint(path))
            first, data = inodes[inode]
            record.update(type="file", size=data["size"], sha256=data["sha256"], hardlink=first)
        else:
            fail(f"Unsupported file type at {path}")

    for name, path in sorted(paths.items()):
        visit(path, name)
    return result


def assert_manifest(actual, expected):
    differences = sorted(key for key in actual.keys() | expected.keys()
                         if actual.get(key) != expected.get(key))
    if differences:
        fail(f"Archive verification differs at {', '.join(differences[:8])} ({len(differences)} entries)")


def identity(path):
    info = path.lstat()
    return [info.st_dev, info.st_ino]


def rename_new(src, dst):
    """Atomically publish a directory or file while rejecting an occupied destination."""
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    fd = -100  # AT_FDCWD
    if rename(fd, os.fsencode(src), fd, os.fsencode(dst), 1):  # RENAME_NOREPLACE
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(dst))


def token(value):
    if not re.fullmatch(r"[0-9a-f]{32}", value):
        fail("Invalid operation ID")
    return value
