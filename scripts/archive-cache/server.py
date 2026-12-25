#!/usr/bin/env python3
import fnmatch
import json
import os
import shutil
import stat
import sys
import tempfile
from pathlib import Path

from common import (ArchiveError, assert_manifest, fail, fingerprint, fsync_dir,
                    identity, key_parts, lock, manifest, now, read_json,
                    rename_new, token, write_json)

ROOT = Path.home() / "Archives"
CONTROL = ROOT / ".archive-cache"
EXAMPLE = ROOT / "Legacy/archive-group"
LEGACY = Path.home() / "Research/Legacy-archives/example/archive-group"


def scoped(key):
    parts = key_parts(key)
    lexical = ROOT.joinpath(*parts)
    if parts[:2] == ["Legacy", "archive-group"] and EXAMPLE.is_symlink():
        if EXAMPLE.resolve() != LEGACY:
            fail("Example compatibility link points to an unexpected location")
        allowed = LEGACY
    else:
        allowed = ROOT
    actual = lexical.resolve()
    if not actual.is_relative_to(allowed) or actual.is_relative_to(CONTROL):
        fail(f"Path escapes its archive root: {key}")
    return actual


def organized_view():
    root = ROOT / "Projects"
    return root.is_dir() and not root.is_symlink() and (root / ".archive-organized-view.json").is_file()


def public_children(path, key):
    rows = []
    for child in sorted(path.iterdir()):
        if child.name == CONTROL.name:
            continue
        child_key = "/".join(filter(None, (key, child.name)))
        key_parts(child_key)
        if child.is_symlink() and ROOT / child_key != EXAMPLE:
            kind = "link"
            if path.is_relative_to(ROOT / "Projects") and organized_view():
                try:
                    target = scoped(child_key)
                except ArchiveError:
                    pass
                else:
                    if target != ROOT and not target.is_relative_to(ROOT / "Projects"):
                        if target.is_dir():
                            kind = "dir"
                        elif target.is_file():
                            kind = "file"
        elif child.is_dir():
            kind = "dir"
        elif child.is_file():
            kind = "file"
        else:
            kind = "other"
        rows.append([child_key, kind])
    return rows


def search(key, pattern):
    results = []
    pending = [(scoped(key), key)]
    while pending:
        folder, prefix = pending.pop()
        for child, kind in public_children(folder, prefix):
            if not key and child == "Projects" and organized_view():
                continue
            if fnmatch.fnmatchcase(child.rsplit("/", 1)[-1], pattern):
                results.append([child, kind])
            if kind == "dir":
                pending.append((scoped(child), child))
    return sorted(results)


def capacity(path, size, count):
    disk = os.statvfs(path)
    if size > disk.f_bavail * disk.f_frsize or (disk.f_files and count > disk.f_favail):
        fail("cluster-a has insufficient space or inodes for staging")


def edit(action, args):
    op = token(args["id"])
    directory = CONTROL / "edits" / op
    if action == "edit_stage":
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        capacity(directory, args["size"], 2)
        return str(directory / "incoming")
    if key_parts(args["key"])[:1] == ["Projects"] and organized_view():
        fail("Use the original key from Projects/REFERENCES.tsv to edit an archived file")
    receipt = directory / "receipt.json"
    target = scoped(args["key"])
    stage = directory / "incoming"
    with lock(CONTROL / "write.lock"):
        if receipt.exists():
            data = read_json(receipt)
            if (data["key"], data["base"], data["sha256"]) != (args["key"], args["base"], args["sha256"]):
                fail("Edit operation ID is already assigned to different content")
            if data["state"] == "published":
                return data
            if os.path.lexists(target) and identity(target) == data["incoming_inode"]:
                data.update(state="published", published=now())
                write_json(receipt, data)
                return data
        elif action == "edit_status":
            return None
        if action == "edit_status":
            return None
        original = ROOT.joinpath(*key_parts(args["key"]))
        if original.is_symlink():
            fail("Edit the archived file by its real key instead of a symbolic link")
        current = fingerprint(target) if os.path.lexists(target) else None
        live = current["sha256"] if current else None
        if live != args["base"]:
            fail(f"Archive edit conflict for {args['key']}. Expected {args['base']}, found {live}.")
        if current and target.stat().st_nlink > 1:
            fail("Archived file has multiple hard links. Choose which paths should change before editing.")
        if fingerprint(stage)["sha256"] != args["sha256"]:
            fail("Edited upload checksum mismatch")
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.parent.stat().st_dev != stage.stat().st_dev:
            fail("Edit staging and destination are on different filesystems")
        prior = directory / "prior"
        if current:
            if not prior.exists():
                with tempfile.NamedTemporaryFile(dir=directory, delete=False) as output:
                    tmp = Path(output.name)
                    try:
                        with target.open("rb") as original:
                            shutil.copyfileobj(original, output)
                        output.flush()
                        shutil.copystat(target, tmp)
                        os.fsync(output.fileno())
                        if fingerprint(tmp)["sha256"] != live:
                            fail("Archive changed while preserving the prior revision")
                        os.replace(tmp, prior)
                        fsync_dir(directory)
                    finally:
                        tmp.unlink(missing_ok=True)
            if fingerprint(prior)["sha256"] != live:
                fail("Saved prior revision differs from the current base")
            shutil.copystat(target, stage)
            os.utime(stage, ns=(stage.stat().st_atime_ns, args["mtime_ns"]))
        data = {"id": op, "key": args["key"], "base": live, "sha256": args["sha256"],
                "incoming_inode": identity(stage), "state": "pending", "time": now()}
        with stage.open("rb") as file:
            os.fsync(file.fileno())
        write_json(receipt, data)
        if current:
            os.replace(stage, target)
        else:
            rename_new(stage, target)
        fsync_dir(target.parent)
        fsync_dir(directory)
        data.update(state="published", published=now())
        write_json(receipt, data)
        return data


def archive(action, args):
    batch = token(args["id"])
    directory = CONTROL / "batches" / batch
    staging = directory / "incoming"
    receipt = directory / "receipt.json"
    if key_parts(args["collection"])[:1] == ["Projects"] and organized_view():
        fail("Publish to a project and experiment key outside the organized browse view")
    destination = scoped(args["collection"])
    if len(key_parts(args["collection"])) != 2:
        fail("Supply a project/experiment destination")
    with lock(CONTROL / "write.lock"):
        if action == "batch_status" and not receipt.exists():
            return None
        if action == "batch_stage":
            staging.mkdir(mode=0o700, parents=True, exist_ok=True)
            if not receipt.exists():
                capacity(staging, args["size"], args["count"])
                for name in args["names"]:
                    if os.path.lexists(destination / name):
                        fail(f"Archive destination already exists: {destination / name}")
            return str(staging)
        names = args["names"]
        expected = args["manifest"]
        for name in names:
            if key_parts(name) != [name]:
                fail("Invalid top-level archive item")
        if receipt.exists():
            data = read_json(receipt)
            if (data["collection"], data["manifest"]) != (args["collection"], expected):
                fail("Batch ID is already assigned to a different inventory")
        else:
            assert_manifest(manifest({name: staging / name for name in names}), expected)
            destination.mkdir(parents=True, exist_ok=True)
            if destination.stat().st_dev != staging.stat().st_dev:
                fail("Archive staging and destination are on different filesystems")
            data = {"collection": args["collection"], "manifest": expected, "time": now(),
                    "source": args["source"], "inodes": {name: identity(staging / name) for name in names}}
            write_json(receipt, data)
        for name in names:
            target = destination / name
            if os.path.lexists(staging / name):
                if identity(staging / name) != data["inodes"][name]:
                    fail(f"Staged item changed: {name}")
                rename_new(staging / name, target)
                fsync_dir(destination)
                fsync_dir(staging)
            if identity(target) != data["inodes"][name]:
                fail(f"Published item replaced: {target}")
        assert_manifest(manifest({name: destination / name for name in names}), expected)
        if not data.get("published"):
            data["published"] = now()
            write_json(receipt, data)
        return {"published": data["published"], "receipt": str(receipt)}


def main():
    action = sys.argv[1]
    args = json.load(sys.stdin)
    key = args.get("key", "")
    if action == "list":
        return public_children(scoped(key), key)
    if action == "verify_names":
        for name in args["names"]:
            if key_parts(name) != [name]:
                fail("Invalid archive name")
            scoped(key + "/" + name).stat()
        return True
    if action == "find":
        return search(key, args["pattern"])
    if action == "fingerprint":
        return fingerprint(scoped(key))
    if action == "stream":
        path = scoped(key)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            before = os.fstat(file.fileno())
            if not stat.S_ISREG(before.st_mode):
                fail("Only regular files can be read")
            shutil.copyfileobj(file, sys.stdout.buffer)
            after = path.stat()
            if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                    after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                fail("Archive changed while streaming the file")
        return None
    CONTROL.mkdir(mode=0o700, exist_ok=True)
    if action.startswith("edit_"):
        return edit(action, args)
    if action.startswith("batch_"):
        return archive(action, args)
    fail("Unknown archive action")


if __name__ == "__main__":
    try:
        result = main()
        if sys.argv[1] != "stream":
            print(json.dumps(result))
    except FileNotFoundError as error:
        print(f"Archive path missing: {error.filename}", file=sys.stderr)
        sys.exit(4)
    except (ArchiveError, OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
