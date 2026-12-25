import contextlib
import datetime
import fnmatch
import hashlib
import json
import os
import re
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from zoneinfo import ZoneInfo

from archive_uploads import transfer_progress
from common import (ArchiveError, fail, fingerprint, fsync_dir, key_parts, lock, now,
                    read_json, token, write_json)

DISK = Path("/mnt/archive-cache")
UUID = "SET-ARCHIVE-VOLUME-UUID"
CACHE = DISK / "cluster-a"
STATE = Path.home() / ".local/state/archive-cache"
MOUNT = Path.home() / "mnt/cluster-a-archives"
EXAMPLE = "Legacy/archive-group"
OLD_EXAMPLE = Path.home() / "Research/Legacy/results/example/archive-group"
SERVER_ROOT = "/home/monitor/Archives"
SSH_ARGS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3"]
SSH = ["ssh", *SSH_ARGS, "cluster-a"]
SERVER = "python3 ~/.local/share/archive-cache/server.py"
SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
    key TEXT PRIMARY KEY, size INTEGER, mtime_ns INTEGER, sha256 TEXT, fetched TEXT,
    accessed TEXT, hits INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0, allocated INTEGER
);
CREATE TABLE IF NOT EXISTS directories (key TEXT PRIMARY KEY, observed TEXT, children TEXT);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, time TEXT, key TEXT, action TEXT, outcome TEXT, detail TEXT
);
CREATE TABLE IF NOT EXISTS pending (key TEXT PRIMARY KEY, data TEXT);
CREATE TABLE IF NOT EXISTS archive_holds (key TEXT PRIMARY KEY, until_utc TEXT);
"""


class RemoteError(ArchiveError):
    def __init__(self, result):
        detail = result.stderr.decode(errors="replace").strip()
        self.unavailable = result.returncode == 255
        self.missing = result.returncode == 4
        super().__init__(("cluster-a unavailable" + (f": {detail}" if detail else ""))
                         if self.unavailable else detail or "cluster-a request failed")


def remote(action, output=None, **fields):
    result = subprocess.run([*SSH, SERVER + " " + action], input=json.dumps(fields).encode(),
                            stdout=subprocess.PIPE if output is None else output, stderr=subprocess.PIPE)
    if result.returncode:
        raise RemoteError(result)
    if output is None:
        return json.loads(result.stdout)


def transfer(sources, destination, progress=None):
    args = ["rsync", "-aHAXS", "--no-owner", "--no-group", "-s", "--partial",
            "--checksum", "--modify-window=-1", "--fsync", "--timeout=90", "-e", shlex.join(["ssh", *SSH_ARGS])]
    if progress:
        args.append("--info=progress2,name0")
    args += ["--", *map(str, sources), f"cluster-a:{destination}"]
    if not progress:
        subprocess.run(args, check=True)
        return
    env = {**os.environ, "LC_ALL": "C"}
    with subprocess.Popen(args, stdout=subprocess.PIPE, env=env) as child:
        previous = b""
        last = float("-inf")
        last_value = None
        for chunk in iter(lambda: child.stdout.read1(4096), b""):
            text = previous + chunk
            value = transfer_progress(text)
            if value and value != last_value and time.monotonic() - last >= 2:
                progress(*value)
                last = time.monotonic()
                last_value = value
            previous = text[-256:]
        if child.wait():
            raise subprocess.CalledProcessError(child.returncode, args)


def verify_drive():
    result = subprocess.run(["findmnt", "-rn", "-M", DISK, "-o", "UUID"],
                            text=True, capture_output=True)
    if result.stdout.strip() != UUID:
        fail(f"Cache drive unavailable. Mount Archive UUID {UUID} at {DISK}.")


def normalize(value):
    if value == "/":
        return ""
    if value.startswith("/"):
        # Validate the raw path before stripping a known prefix.
        key_parts(value)
        path = Path(value)
        aliases = [(MOUNT, ""), (OLD_EXAMPLE, EXAMPLE),
                   (Path(SERVER_ROOT), ""), (Path.home() / "mnt/cluster-a-legacy-example", EXAMPLE)]
        if (STATE / "batches").is_dir():
            for receipt in sorted((STATE / "batches").glob("*.json")):
                info = json.loads(receipt.read_text())
                if info.get("published"):
                    aliases.extend((Path(info["source"]) / name, info["collection"] + "/" + name)
                                   for name in info["names"])
        for source, target in sorted(aliases, key=lambda pair: -len(pair[0].parts)):
            if path.is_relative_to(source):
                return "/".join(filter(None, [target, *path.relative_to(source).parts]))
        fail(f"Path is outside configured archive locations: {path}")
    parts = key_parts(value)
    if parts and parts[0] == "example":
        parts = [EXAMPLE, *parts[1:]]
    return "/".join(parts)


def warn(message):
    print(message, file=sys.stderr)


def eastern(timestamp):
    return datetime.datetime.fromisoformat(timestamp).astimezone(ZoneInfo("America/New_York")).isoformat()


def file_event(db, key, action, outcome, **detail):
    db.execute("INSERT INTO events(time,key,action,outcome,detail) VALUES(?,?,?,?,?)",
               (now(), key, action, outcome, json.dumps(detail)))


def sqlite_writable_error(error):
    return getattr(error, "sqlite_errorcode", 0) & 255 in (sqlite3.SQLITE_FULL, sqlite3.SQLITE_READONLY) or any(
        word in str(error).lower() for word in ("disk is full", "database or disk is full", "readonly"))


class Cache:
    def __init__(self):
        verify_drive()
        self.root = CACHE
        self.files = CACHE / "files"
        self.partial = CACHE / "partial"
        self.locks = CACHE / "locks"
        for path in (CACHE, self.files, self.partial, self.locks):
            path.mkdir(mode=0o700, exist_ok=True)
            if path.is_symlink() or path.stat().st_dev != DISK.stat().st_dev:
                fail(f"Unexpected cache directory {path}")
        self.db = sqlite3.connect(CACHE / "catalog.sqlite3", timeout=30)
        self.db.row_factory = sqlite3.Row
        try:
            self.db.executescript(SCHEMA)
        except sqlite3.Error as error:
            if not sqlite_writable_error(error):
                raise

    def key_lock(self, key, blocking=True):
        filename = hashlib.sha256(key.encode()).hexdigest() + ".lock"
        return lock(self.locks / filename, blocking)

    def row(self, key):
        return self.db.execute("SELECT * FROM files WHERE key=?", (key,)).fetchone()

    def local(self, key):
        row = self.row(key)
        if self.db.execute("SELECT 1 FROM pending WHERE key=?", (key,)).fetchone():
            return None
        target = self.files / key
        if target.resolve() != target:
            fail(f"Unexpected symlink in cache path {target}")
        if row and not target.is_symlink() and target.is_file() and target.stat().st_size == row["size"]:
            return target
        return None

    def resolve_pending(self, key):
        record = self.db.execute("SELECT data FROM pending WHERE key=?", (key,)).fetchone()
        if not record:
            return
        data = json.loads(record[0])
        target = self.files / key
        action = data["action"]
        if action == "prune":
            if target.exists():
                if fingerprint(target)["sha256"] != data["sha256"]:
                    fail(f"Prune recovery found unexpectedly changed bytes at {key}")
                target.unlink()
                fsync_dir(target.parent)
            with self.db:
                self.db.execute("DELETE FROM files WHERE key=?", (key,))
                file_event(self.db, key, action, "complete", sha256=data["sha256"], size=data["size"])
                self.db.execute("DELETE FROM pending WHERE key=?", (key,))
            return
        stage = self.partial / data["temp"]
        if stage.exists():
            try:
                if fingerprint(stage)["sha256"] != data["sha256"]:
                    fail(f"Staged bytes changed for {key}")
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                os.replace(stage, target)
            except (ArchiveError, OSError):
                with self.db:
                    self.db.execute("DELETE FROM pending WHERE key=?", (key,))
                stage.unlink(missing_ok=True)
                raise
        if fingerprint(target)["sha256"] != data["sha256"]:
            fail(f"Pending publication bytes differ for {key}")
        fsync_dir(target.parent)
        fsync_dir(self.partial)
        with self.db:
            self.db.execute("""
                INSERT INTO files(key,size,mtime_ns,sha256,fetched,accessed,allocated)
                VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(key) DO UPDATE SET size=excluded.size, mtime_ns=excluded.mtime_ns,
                    sha256=excluded.sha256, fetched=excluded.fetched, accessed=excluded.accessed,
                    allocated=excluded.allocated
            """, (key, data["size"], data["mtime_ns"], data["sha256"], data["time"], data["time"],
                  target.stat().st_blocks * 512))
            file_event(self.db, key, action, "complete", size=data["size"], sha256=data["sha256"],
                       before=data["before"], source=f"cluster-a:{SERVER_ROOT}/{key}")
            self.db.execute("DELETE FROM pending WHERE key=?", (key,))

    def check_capacity(self, size, inodes, key):
        disk = os.statvfs(self.root)
        reserve = disk.f_blocks * disk.f_frsize // 20
        if disk.f_bavail * disk.f_frsize - reserve < size or disk.f_favail < inodes:
            fail(f"Insufficient cache space for {key}. Use archive-cache stream or preview a prune.")

    def fill(self, key, action):
        verify_drive()
        self.clean_orphans()
        marker = self.refresh_marker(key)
        marker_bytes = marker.read_bytes() if marker.exists() else None
        info = remote("fingerprint", key=key)
        self.check_capacity(info["size"], 8, key)
        target = self.store(key, action, info, lambda output: remote("stream", output=output, key=key))
        if marker_bytes is not None and marker.exists() and marker.read_bytes() == marker_bytes:
            marker.unlink()
        return target

    def store(self, key, action, info, copy):
        target = self.files / key
        if target.resolve() != target:
            fail(f"Unexpected symlink in cache path {target}")
        old = self.row(key)
        with tempfile.NamedTemporaryFile(dir=self.partial, prefix="fetch-", delete=False) as output:
            stage = Path(output.name)
            try:
                copy(output)
                output.flush()
                os.fchmod(output.fileno(), 0o400)
                os.fsync(output.fileno())
                received = fingerprint(stage)
                if (received["sha256"], received["size"]) != (info["sha256"], info["size"]):
                    fail(f"Source changed or cache copy failed verification for {key}")
                fsync_dir(self.partial)
                data = dict(info, action=action, time=now(), temp=stage.name,
                            before=old["sha256"] if old else None)
                with self.db:
                    self.db.execute("INSERT INTO pending VALUES(?,?)", (key, json.dumps(data)))
                self.resolve_pending(key)
            finally:
                if not self.db.execute("SELECT 1 FROM pending WHERE key=?", (key,)).fetchone():
                    stage.unlink(missing_ok=True)
        return target

    def recent_until(self, key):
        row = self.db.execute("SELECT until_utc FROM archive_holds WHERE key=? AND until_utc>?",
                              (key, now())).fetchone()
        return row[0] if row else None

    def keep_archive(self, record, read_source):
        collection = record["collection"]
        files = [(name, info) for name, info in record["manifest"].items() if info["type"] == "file"]
        until = (datetime.datetime.fromisoformat(record["published"]) +
                 datetime.timedelta(days=30)).isoformat(timespec="seconds")
        # Protect caches found during a resumed import too. Prune checks these holds
        # again immediately before unlinking and never overrides an active hold.
        with self.db:
            self.db.executemany(
                "INSERT INTO archive_holds VALUES(?,?) ON CONFLICT(key) DO UPDATE SET "
                "until_utc=max(archive_holds.until_utc, excluded.until_utc)",
                ((f"{collection}/{name}", until) for name, _ in files))
        directories = [self.files / collection / name for name, info in record["manifest"].items()
                       if info["type"] == "dir"]
        for directory in directories:
            if directory.resolve() != directory:
                fail(f"Unexpected symlink in cache path {directory}")
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Prepare capacity against the whole missing set. Each file publication
        # checks capacity again while holding the usual fill lock.
        missing = []
        with lock(self.locks / "capacity.lock"):
            self.clean_orphans()
            for name, info in files:
                key = f"{collection}/{name}"
                target = self.local(key)
                if not target or self.row(key)["sha256"] != info["sha256"]:
                    missing.append(info)
            self.check_capacity(sum(info["size"] for info in missing), len(missing) + 8, collection)
        for name, info in files:
            key = f"{collection}/{name}"
            with self.key_lock(key):
                self.resolve_pending(key)
                target = self.local(key)
                if target and fingerprint(target)["sha256"] == info["sha256"]:
                    continue
                with lock(self.locks / "capacity.lock"):
                    verify_drive()
                    self.check_capacity(info["size"], 8, key)
                    self.store(key, "archive-copy", info, lambda output: read_source(name, output))
        self.seed(record)
        return len(files), until

    @staticmethod
    def refresh_marker(key):
        return STATE / "refresh" / hashlib.sha256(key.encode()).hexdigest()

    def seed(self, receipt):
        collection = receipt["collection"]
        listings = {name: [] for name, info in receipt["manifest"].items() if info["type"] == "dir"}
        for name, info in receipt["manifest"].items():
            parent, _, _ = name.rpartition("/")
            if parent in listings:
                listings[parent].append([collection + "/" + name, info["type"]])
        with self.db:
            for name, children in listings.items():
                self.db.execute(
                    "INSERT INTO directories VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET "
                    "observed=excluded.observed, children=excluded.children WHERE directories.observed < excluded.observed",
                    (collection + "/" + name, receipt["published"], json.dumps(children)))
            self.db.execute("DELETE FROM directories WHERE key=? AND observed < ?", (collection, receipt["published"]))
            file_event(self.db, collection, "seed", "complete", batch=receipt["id"])

    def seed_deferred(self):
        imported = {json.loads(row[0])["batch"] for row in self.db.execute(
            "SELECT detail FROM events WHERE action='seed' AND outcome='complete'")}
        for path in (STATE / "batches").glob("*.json"):
            if path.stem not in imported:
                receipt = json.loads(path.read_text())
                if receipt.get("complete"):
                    self.seed(receipt)

    def clean_orphans(self):
        # Only fills create these names, and a single lock serializes all fills.
        active = {json.loads(row[0]).get("temp") for row in self.db.execute("SELECT data FROM pending")}
        for path in self.partial.glob("fetch-*"):
            if path.name not in active and path.is_file():
                path.unlink()

    def get(self, key, refresh=False):
        action = "refresh" if refresh else "fetch"
        if not key:
            fail("Supply a file key")
        with self.key_lock(key):
            try:
                self.resolve_pending(key)
                target = self.local(key)
                if target and not refresh:
                    try:
                        with self.db:
                            self.db.execute("UPDATE files SET hits=hits+1, accessed=? WHERE key=?", (now(), key))
                    except sqlite3.Error as error:
                        if not sqlite_writable_error(error):
                            raise
                        warn("Cache read succeeded. Access logging was unavailable.")
                    if not self.refresh_marker(key).exists():
                        return target
                    try:
                        with lock(self.locks / "capacity.lock"):
                            return self.fill(key, "refresh")
                    except (ArchiveError, OSError, sqlite3.Error) as error:
                        warn(f"Serving previous cached snapshot. Pending refresh failed. {error}")
                        return target
                with lock(self.locks / "capacity.lock"):
                    return self.fill(key, action)
            except (ArchiveError, OSError, sqlite3.Error) as error:
                with contextlib.suppress(sqlite3.Error):
                    with self.db:
                        file_event(self.db, key, action, "failed", error=str(error))
                raise

    def known(self, key):
        prefix = key + "/" if key else ""
        result = {}
        for row in self.db.execute("SELECT key FROM files"):
            if row["key"].startswith(prefix):
                result[row["key"]] = "file"
        for row in self.db.execute("SELECT children FROM directories"):
            for child, kind in json.loads(row["children"]):
                if child.startswith(prefix):
                    result[child] = kind
        return result

    def listing(self, key, refresh=False):
        saved = self.db.execute("SELECT * FROM directories WHERE key=?", (key,)).fetchone()
        if saved and not refresh:
            return json.loads(saved["children"]), saved["observed"], True
        try:
            rows = remote("list", key=key)
        except RemoteError as error:
            if error.missing or not error.unavailable:
                raise
            warn(str(error))
            if saved:
                return json.loads(saved["children"]), saved["observed"], True
            prefix = key + "/" if key else ""
            rows = {}
            for child, kind in self.known(key).items():
                name, slash, _ = child[len(prefix):].partition("/")
                rows[prefix + name] = "dir" if slash else kind
            return sorted(rows.items()), None, False
        observed = now()
        self.save_directory(key, rows, observed)
        return rows, observed, True

    def save_directory(self, key, rows, observed):
        try:
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO directories VALUES(?,?,?)", (key, observed, json.dumps(rows)))
        except sqlite3.Error as error:
            if not sqlite_writable_error(error):
                raise
            warn("Directory listing retrieved. The catalog could not save it.")

    def show_rows(self, rows, indent="", observed=None):
        for key, kind in rows:
            cached = self.local(key) if kind == "file" else None
            state = "cached" if cached else "index"
            print(f"{indent}{key}\t{kind}\t{state}" + (f"\t{observed}" if observed else ""))

    def browse(self, key, depth, refresh=False, level=0):
        rows, observed, complete = self.listing(key, refresh)
        warn(f"{key or '/'} | " + (f"listing observed {eastern(observed)}" if complete else "partial listing"))
        for child, kind in rows:
            self.show_rows([(child, kind)], "  " * level)
            if kind == "dir" and depth > 1:
                self.browse(child, depth - 1, refresh, level + 1)

    def find(self, key, pattern, exhaustive):
        local_rows = [(child, kind) for child, kind in self.known(key).items()
                      if fnmatch.fnmatchcase(child.rsplit("/", 1)[-1], pattern)]
        if local_rows and not exhaustive:
            self.show_rows(sorted(local_rows), observed="local inventory")
            return
        try:
            rows = remote("find", key=key, pattern=pattern)
        except RemoteError as error:
            if not error.unavailable:
                raise
            warn(f"Partial results. {error}")
            self.show_rows(sorted(local_rows), observed="local inventory")
        else:
            self.show_rows(rows, observed="cluster-a")
            if exhaustive:
                current = dict(rows)
                self.show_rows(sorted((child, kind) for child, kind in local_rows if child not in current),
                               observed="saved inventory only")

    def log(self, key):
        query = "SELECT * FROM events"
        rows = self.db.execute(query + (" WHERE key=?" if key else "") + " ORDER BY id", (key,) if key else ())
        for row in rows:
            print(eastern(row["time"]), row["action"], row["outcome"], row["key"], row["detail"], sep="\t")
        if key and (record := self.row(key)):
            until = self.recent_until(key)
            extra = f" archive_hold_until={eastern(until)}" if until else ""
            print(f'hits={record["hits"]} last_access={eastern(record["accessed"])} pinned={bool(record["pinned"])}{extra}')

    def prune(self, amount, plan_id):
        plan_dir = STATE / "prune"
        plan_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if plan_id:
            plan_path = plan_dir / (token(plan_id) + ".json")
            candidates = read_json(plan_path)["files"]
        else:
            candidates = [dict(row) for row in self.db.execute(
                "SELECT * FROM files WHERE pinned=0 ORDER BY accessed,key")]
        selected = []
        total = 0
        for candidate in candidates:
            key = candidate["key"]
            try:
                with self.key_lock(key, blocking=False):
                    self.resolve_pending(key)
                    row = self.row(key)
                    if (not row or row["pinned"] or self.recent_until(key) or row["sha256"] != candidate["sha256"]
                            or row["fetched"] != candidate["fetched"] or not self.local(key)):
                        continue
                    if fingerprint(self.local(key))["sha256"] != row["sha256"]:
                        continue
                    try:
                        live = remote("fingerprint", key=key)
                    except RemoteError as error:
                        if error.missing:
                            continue
                        raise
                    if live["sha256"] != row["sha256"]:
                        continue
                    if plan_id:
                        data = dict(row, action="prune")
                        with self.db:
                            self.db.execute("INSERT INTO pending VALUES(?,?)", (key, json.dumps(data)))
                        self.resolve_pending(key)
                    selected.append(dict(row))
                    total += row["allocated"]
                    print(f'{row["allocated"]}\t{key}')
                    if not plan_id and total >= amount:
                        break
            except BlockingIOError:
                continue
        print(f"{'freed' if plan_id else 'eligible'}_bytes={total}")
        if not plan_id and selected:
            new_plan = uuid.uuid4().hex
            write_json(plan_dir / (new_plan + ".json"), {"time": now(), "files": selected}, create=True)
            print(f"plan={new_plan}")
        if not plan_id and total < amount:
            warn("Eligible copies did not meet the requested space target.")

    def status(self):
        disk = os.statvfs(self.root)
        rows = self.db.execute("SELECT * FROM files").fetchall()
        present = [row for row in rows if self.local(row["key"])]
        recent = {row[0] for row in self.db.execute("SELECT key FROM archive_holds WHERE until_utc>?", (now(),))}
        print(json.dumps({
            "free_bytes": disk.f_bavail * disk.f_frsize,
            "free_inodes": disk.f_favail,
            "staging_bytes": sum(path.stat().st_blocks * 512 for path in self.partial.glob("fetch-*")),
            "cached_bytes": sum(row["allocated"] for row in present),
            "reserved_bytes": disk.f_blocks * disk.f_frsize // 20,
            "recent_archive_bytes": sum(row["allocated"] for row in present if row["key"] in recent),
            "candidate_prune_bytes": sum(row["allocated"] for row in present
                                         if not row["pinned"] and row["key"] not in recent),
            "files": len(present),
            "saved_directories": self.db.execute("SELECT count(*) FROM directories").fetchone()[0],
        }, indent=2))


def byte_count(value):
    match = re.fullmatch(r"([1-9][0-9]*)(B|KiB|MiB|GiB|TiB)?", value)
    if not match:
        fail("Use a positive size such as 50GiB")
    return int(match[1]) * 1024 ** [None, "KiB", "MiB", "GiB", "TiB"].index(
        match[2] if match[2] != "B" else None)
