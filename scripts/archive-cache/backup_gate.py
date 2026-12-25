"""Forced command on cluster-a for the dedicated cluster-c backup identity."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

LIB = Path(__file__).resolve().parent
sys.path.insert(0, str(LIB))
import backup_source as src

INDEX = LIB / ".backup-job-digests-v1"
ACTIONS = {"archive-backup-v1 " + name: name for name in
           ("inventory", "stamp", "manifest", "stream", "compressed")}


def deny():
    raise SystemExit("Backup request denied")


def job_id(spec):
    return hashlib.sha256(json.dumps(spec, sort_keys=True, ensure_ascii=True).encode()).hexdigest()


def checked_base(spec):
    # Do not follow a symlink in an intermediate component. The backup
    # intentionally stores final symlinks as links, never their target bytes.
    root = src.ROOT
    prefix = spec["prefix"]
    base = src.base_for(prefix)
    if root.resolve(strict=True) != root or not base.is_dir():
        deny()
    if base != root / prefix and not (
            prefix == "Legacy/archive-group" and base == src.LEGACY):
        deny()
    for item in spec["names"]:
        name = Path(item)
        if name.is_absolute() or ".." in name.parts or (base / name.parent).resolve(strict=True) != base / name.parent:
            deny()
        if name == Path(".") and spec.get("recursive", True):
            deny()
    return base


def inventory():
    rows = []
    for job in src.plan():
        base = checked_base(job)
        stamp = src.scan(base, job["names"], job.get("recursive", True))
        rows.append({"spec": job, "source_stamp": stamp})
    # Cache only digests of server-generated specifications, outside Archives.
    # No request can add caller-supplied paths to the permitted job set.
    tmp = None
    try:
        with tempfile.NamedTemporaryFile("w", dir=LIB, delete=False) as f:
            tmp = Path(f.name)
            for row in rows:
                print(job_id(row["spec"]), file=f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, INDEX)
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)
    print(json.dumps(rows, ensure_ascii=True))


def main():
    action = ACTIONS.get(os.environ.get("SSH_ORIGINAL_COMMAND", ""))
    if not action:
        deny()
    os.umask(0o077)
    os.environ.clear()
    os.environ.update(PATH="/usr/bin:/bin", HOME=str(src.ROOT.parent), LANG="C.UTF-8")
    os.nice(8)
    if action == "inventory":
        return inventory()
    raw = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
    if len(raw) > 4 * 1024 * 1024:
        deny()
    try:
        spec = json.loads(raw)
    except (ValueError, RecursionError):
        deny()
    if not INDEX.is_file() or job_id(spec) not in INDEX.read_text().splitlines():
        deny()
    base = checked_base(spec)
    if action == "compressed":
        if spec["kind"] != "compressed" or len(spec["names"]) != 1:
            deny()
        path = base / spec["names"][0]
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                deny()
            shutil.copyfileobj(f, sys.stdout.buffer, 256 * 1024)
        return
    if action == "stream" and spec["kind"] != "tar":
        deny()
    # Only literal operations and an exact match to the server's plan reach
    # the source helper. Never evaluate an SSH command or run a client shell.
    sys.argv = ["backup_source.py", action, json.dumps(spec)]
    src.main()


if __name__ == "__main__":
    main()
