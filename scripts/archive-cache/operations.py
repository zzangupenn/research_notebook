import os
import shutil
import tempfile
import uuid
from pathlib import Path
from urllib.parse import quote

from archive_uploads import UploadReceipt, manifest_bytes
from client import (DISK, MOUNT, SERVER_ROOT, STATE, Cache, RemoteError, eastern,
                    normalize, remote, transfer, warn)
from common import (assert_manifest, atomic_write, fail, fingerprint,
                    fsync_dir, identity, key_parts, lock, manifest, now,
                    read_json, rename_new, token, write_json)


def new_id():
    return uuid.uuid4().hex


def draft_record(draft):
    return draft.with_name(draft.name + ".archive-edit.json")


def draft_path(value):
    path = Path(value).absolute()
    if path.resolve().is_relative_to(DISK) or path.resolve().is_relative_to(MOUNT):
        fail("Place writable drafts in the workspace outside the cache and archive mount")
    return path


def checkout(key, value, offline):
    draft = draft_path(value)
    record = draft_record(draft)
    if os.path.lexists(draft) or os.path.lexists(record):
        fail(f"Draft or checkout receipt already exists at {draft}")
    with tempfile.NamedTemporaryFile(dir=draft.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            if offline:
                cache = Cache()
                with cache.key_lock(key):
                    cache.resolve_pending(key)
                    cached = cache.local(key)
                    if not cached:
                        fail("No verified cached snapshot for this file")
                    with cached.open("rb") as source:
                        shutil.copyfileobj(source, output)
                    source_digest = cache.row(key)["sha256"]
            else:
                source_digest = remote("fingerprint", key=key)["sha256"]
                remote("stream", output=output, key=key)
            output.flush()
            os.fsync(output.fileno())
            if fingerprint(tmp)["sha256"] != source_digest:
                fail("Checkout checksum mismatch")
            write_json(record, {"key": key, "base": source_digest}, create=True)
            rename_new(tmp, draft)
            fsync_dir(draft.parent)
        finally:
            tmp.unlink(missing_ok=True)
    print(draft)


def publish(value, new_key):
    draft = draft_path(value)
    record = draft_record(draft)
    with lock(record.with_suffix(".lock")):
        if new_key:
            key = normalize(new_key)
            if len(key_parts(key)) < 4:
                fail("Use a new project/experiment/run/file key")
            if not record.exists():
                write_json(record, {"key": key, "base": None}, create=True)
            elif read_json(record)["key"] != key:
                fail("Draft is associated with a different archive key")
        state = read_json(record)
        key = state["key"]
        info = fingerprint(draft)
        args = state.get("pending")
        if args is None and state["base"] == info["sha256"]:
            print(f"No local changes for {key}.")
            return
        if args is None:
            args = dict(info, key=key, base=state["base"], id=new_id())
            state["pending"] = args
            write_json(record, state)
        result = remote("edit_status", **args)
        if result is None:
            if info["sha256"] != args["sha256"]:
                fail("Draft changed since the pending publish. Restore the submitted bytes to resume.")
            target = remote("edit_stage", **args)
            transfer([draft], target)
            try:
                result = remote("edit_commit", **args)
            except RemoteError as error:
                if str(error).startswith("Archive edit conflict"):
                    state.pop("pending")
                    write_json(record, state)
                raise
        STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
        dirty = STATE / "refresh"
        dirty.mkdir(mode=0o700, exist_ok=True)
        marker = Cache.refresh_marker(key)
        write_json(marker, {"key": key, "id": args["id"], "time": now()})
        state.update(base=result["sha256"], last_publish=result["id"])
        state.pop("pending")
        write_json(record, state)
        print(f"Published {key} ({result['sha256']}, operation {result['id']})")


def make_index(record):
    source = Path(record["source"])
    collection = record["collection"]
    idx = source / record["index"]
    marker = f"<!-- archive-cache batch {record['id']} -->"
    with lock(STATE / "index.lock"):
        original = idx.read_text() if idx.exists() else "# Research archive index\n"
        if marker in original:
            return idx
        rows = []
        for name in record["names"]:
            key = collection + "/" + name
            link = quote(str(MOUNT / key), safe="/")
            label = name.replace("|", "&#124;").replace("[", "&#91;").replace("]", "&#93;")
            rows.append(f"| [{label}]({link}) | `{key.replace('|', '&#124;')}` |")
        content = "\n".join([
            "", marker, f"## Archive batch {record['id']}", "",
            (f"- Published {eastern(record['published'])} with the full file inventory and SHA-256 checks verified."
             if "manifest" in record else f"- Checked the archive targets of the listed shortcuts on {eastern(record['published'])}."),
            f"- Original directory `{source}`.",
            f"- Authoritative archive `cluster-a:{SERVER_ROOT}/{collection}`.",
            f"- Browse with `archive-cache ls {collection}` and read files with `archive-cache get <archive-key>`.",
            f"- [Local manifest and receipt]({STATE / ('batches' if 'manifest' in record else 'retired-links') / (record['id'] + '.json')}).",
            "", f"**Table {original.count('**Table ') + 1}. Archived items in this batch.**", "",
            "| Former local name | Archive key |", "|---|---|", *rows, "",
        ])
        if idx.is_symlink():
            fail(f"Index path is a symbolic link: {idx}")
        atomic_write(idx, (original.rstrip() + "\n" + content).encode())
        if marker not in idx.read_text():
            fail("Archive index did not pass read-back")
    return idx


def inventory_size(paths, device):
    inodes = set()
    size = count = 0
    pending = list(paths)
    while pending:
        path = pending.pop()
        info = path.lstat()
        if info.st_dev != device or (not path.is_symlink() and path.is_mount()):
            fail(f"Mounted filesystem in selected archive source: {path}")
        node = (info.st_dev, info.st_ino)
        if node not in inodes:
            inodes.add(node)
            size += info.st_blocks * 512
            count += 1
        if path.is_dir() and not path.is_symlink():
            pending.extend(path.iterdir())
    return size, count


def start_batch(args):
    items = [Path(item).absolute() for item in args.items]
    if not items:
        fail("Supply the exact source files or directories to archive")
    source = items[0].parent.resolve()
    names = sorted(item.name for item in items)
    if len(names) != len(set(names)) or any(item.parent.resolve() != source for item in items):
        fail("Select distinct items in one source directory")
    if (source == Path("/") or source == Path.home() or source.is_relative_to(MOUNT)
            or source.is_relative_to(DISK) or source.is_relative_to(STATE)):
        fail("Select items in a project directory on the local filesystem")
    for name in names:
        if key_parts(name) != [name]:
            fail(f"Invalid source name {name!r}")
    collection = normalize(args.to)
    if len(key_parts(collection)) != 2:
        fail("Supply --to project/experiment")
    index = args.index
    if Path(index).name != index or not index.endswith(".md") or index in names:
        fail("Choose a Markdown index filename in the source parent")
    paths = {name: source / name for name in names}
    if any(path.is_symlink() for path in paths.values()):
        fail("Select original files or directories. Use retire-links for archive shortcuts.")
    size, count = inventory_size(paths.values(), source.stat().st_dev)
    expected = manifest(paths)
    record = {"id": new_id(), "source": str(source), "collection": collection, "names": names,
              "index": index, "manifest": expected, "size": size, "count": count,
              "created": now(), "nodes": {name: identity(path) for name, path in paths.items()}, "items": {}}
    receipt = STATE / "batches" / (record["id"] + ".json")
    write_json(receipt, record, create=True)
    return receipt


def source_paths(record, holding):
    source = Path(record["source"])
    return {name: holding / name if os.path.lexists(holding / name) else source / name
            for name in record["names"]}


def trash_root(source):
    data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    root = data / "Trash"
    for directory in (root, root / "files", root / "info"):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if directory.is_symlink() or directory.stat().st_uid != os.getuid():
            fail(f"Unsafe desktop Trash location: {directory}")
    if source.stat().st_dev != (root / "files").stat().st_dev:
        fail(f"Desktop Trash is on a different filesystem from {source}. Original files were kept.")
    return root


def trash_target(root, record, name):
    number = record["names"].index(name) + 1
    stem = os.fsencode(name)[:100].decode(errors="ignore")
    return root / "files" / f"{stem}.archive-{record['id']}-{number}"


def move_to_trash(root, record, name, source, node):
    target = trash_target(root, record, name)
    path = Path(record["source"]) / name
    info = root / "info" / (target.name + ".trashinfo")
    encoded_path = "Path=" + quote(os.fsencode(path), safe="/")
    if os.path.lexists(info):
        if info.is_symlink() or encoded_path not in info.read_text().splitlines():
            fail(f"Conflicting Trash receipt for {path}")
    else:
        if os.path.lexists(target):
            fail(f"An unexpected Trash entry exists at {target}")
        deleted = eastern(now())[:19]
        atomic_write(info, f"[Trash Info]\n{encoded_path}\nDeletionDate={deleted}\n".encode(),
                     create=True)
    if os.path.lexists(source):
        if identity(source) != node:
            fail(f"Original source was replaced: {source}")
        rename_new(source, target)
        fsync_dir(source.parent)
        fsync_dir(target.parent)
    if not os.path.lexists(target) or identity(target) != node:
        fail(f"Could not verify the Trash entry for {path}")
    return str(target)


def cache_sources(record, paths=None):
    def read_source(relative, output):
        if paths is None:
            remote("stream", output=output, key=record["collection"] + "/" + relative)
            return
        name, _, rest = relative.partition("/")
        path = paths[name] / rest if rest else paths[name]
        with path.open("rb") as source:
            shutil.copyfileobj(source, output, length=1024 * 1024)

    count, until = Cache().keep_archive(record, read_source)
    record["cache_copy"] = {"files": count, "verified": now(), "protected_until": until}
    print(f"Archive drive copy verified for {count} files. Protected through {eastern(until)}.")


def retire_sources(record, receipt, holding, root):
    source = Path(record["source"])
    paths = source_paths(record, holding)
    verified = {}
    for name, path in paths.items():
        if record["items"].get(name) == "retired":
            fail("An older release already removed part of this batch. Recover its items before resuming.")
        target = trash_target(root, record, name)
        candidate = target if not os.path.lexists(path) else path
        if identity(candidate) != record["nodes"][name]:
            fail(f"Original source was replaced: {candidate}")
        verified[name] = candidate
    inventory_size(verified.values(), source.stat().st_dev)
    assert_manifest(manifest(verified), record["manifest"])
    for name, path in paths.items():
        trash_path = move_to_trash(root, record, name, path, record["nodes"][name])
        record["items"][name] = "trashed"
        record.setdefault("trash", {})[name] = trash_path
        write_json(receipt, record)
    if holding.exists():
        holding.rmdir()
        fsync_dir(source)


def backfill(batch):
    with lock(STATE / "archive.lock"):
        path = STATE / "batches" / (token(batch) + ".json")
        record = read_json(path)
        if not record.get("complete"):
            fail("Resume the archive batch before backfilling it")
        payload = {field: record[field] for field in (
            "id", "collection", "names", "manifest", "source", "size", "count")}
        if not remote("batch_status", **payload):
            fail(f"cluster-a has no published receipt for batch {batch}")
        cache_sources(record)
        write_json(path, record)


def archive(args):
    if not args.quiescent:
        fail("Stop writers and consumers of the old paths, then pass --quiescent")
    (STATE / "batches").mkdir(mode=0o700, parents=True, exist_ok=True)
    batch = token(args.resume) if args.resume else None
    # On resume, the lock still controls all archive data access and writes.
    destination = normalize(args.to) if args.to else "Batch " + batch
    upload = UploadReceipt(STATE, new_id(), destination, batch)
    upload.update("queued", waitFor="another archive job")
    try:
        with lock(STATE / "archive.lock"):
            archive_locked(args, upload)
    except BaseException:
        if upload.record["phase"] != "published":
            upload.update("paused")
        raise


def archive_locked(args, upload):
    upload.update("preparing")
    receipt = STATE / "batches" / (token(args.resume) + ".json") if args.resume else start_batch(args)
    record = read_json(receipt)
    upload.update("preparing", batch=record["id"], key=record["collection"])
    if record.get("published"):
        upload.update("published")
    if record.get("complete"):
        print(f"Archive batch {record['id']} completed. Index {Path(record['source']) / record['index']}")
        return
    warn(f"Archive batch {record['id']} | resume with archive-cache archive --resume {record['id']} --quiescent")
    source = Path(record["source"])
    trash = trash_root(source)
    holding = source / (".archive-archive-hold-" + record["id"])
    payload = {field: record[field] for field in (
        "id", "collection", "names", "manifest", "source", "size", "count")}
    if not record.get("published"):
        # If the server began publication, replay the receipt before attempting another copy.
        result = remote("batch_status", **payload)
        if not result:
            paths = source_paths(record, holding)
            assert_manifest(manifest(paths), record["manifest"])
            target = remote("batch_stage", **{k: v for k, v in payload.items() if k != "manifest"})
            upload.update("uploading", logical_bytes=manifest_bytes(record["manifest"]))
            transfer(paths.values(), target + "/", progress=upload.transfer)
            upload.update("verifying")
            result = remote("batch_commit", **payload)
        record.update(result)
        write_json(receipt, record)
        upload.update("published")
    else:
        if not remote("batch_status", **payload):
            fail(f"cluster-a has no published receipt for batch {record['id']}")
    idx = make_index(record)
    retire_sources(record, receipt, holding, trash)
    record["complete"] = now()
    write_json(receipt, record)
    print(f"Archive batch {record['id']} completed. Index {idx}")


def retire_links(args):
    from client import OLD_EXAMPLE, EXAMPLE
    receipts = STATE / "retired-links"
    receipts.mkdir(mode=0o700, parents=True, exist_ok=True)
    with lock(STATE / "archive.lock"):
        if args.resume:
            receipt = receipts / (token(args.resume) + ".json")
            record = read_json(receipt)
        else:
            source = Path(args.parent).resolve()
            collection = normalize(args.to)
            items = {}
            if not args.names or len(set(args.names)) != len(args.names) or len(key_parts(collection)) != 2:
                fail("Supply the collection and distinct names of the shortcuts to retire")
            if Path(args.index).name != args.index or not args.index.endswith(".md") or args.index in args.names:
                fail("Choose a Markdown index filename in the source parent")
            for name in args.names:
                if key_parts(name) != [name]:
                    fail(f"Invalid shortcut name {name!r}")
                path = source / name
                targets = [MOUNT / collection / name]
                if source == OLD_EXAMPLE and collection == EXAMPLE:
                    targets.append(MOUNT.parent / "cluster-a-legacy-example" / name)
                if not path.is_symlink() or path.readlink() not in targets:
                    fail(f"Shortcut does not point to the exact archive destination: {path}")
                items[name] = {"node": identity(path), "target": str(path.readlink())}
            remote("verify_names", key=collection, names=list(items))
            record = {"id": new_id(), "source": str(source), "collection": collection, "index": args.index,
                      "names": list(items), "published": now(), "links": items, "retired": []}
            receipt = receipts / (record["id"] + ".json")
            write_json(receipt, record, create=True)
        warn(f"Shortcut batch {record['id']} | resume with archive-cache retire-links --resume {record['id']}")
        remote("verify_names", key=record["collection"], names=record["names"])
        idx = make_index(record)
        source = Path(record["source"])
        trash = trash_root(source)
        for name, data in record["links"].items():
            if name in record["retired"]:
                continue
            path = source / name
            link = path if os.path.lexists(path) else trash_target(trash, record, name)
            if not link.is_symlink() or str(link.readlink()) != data["target"]:
                fail(f"Shortcut changed before moving to Trash: {link}")
            trash_path = move_to_trash(trash, record, name, path, data["node"])
            record.setdefault("trash", {})[name] = trash_path
            record["retired"].append(name)
            write_json(receipt, record)
    print(f"Retired {len(record['retired'])} archive shortcuts. Index {idx}")
