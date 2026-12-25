#!/usr/bin/env python3
"""Collect File Archive status from fixed SSH probes on Primary."""
import concurrent.futures
import csv
import heapq
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen

SNAPSHOT_ID = re.compile(r"[0-9]{8}T[0-9]{6}Z")
MAX_RECEIPT = 4 * 1024 * 1024
MAX_ARTIFACTS = 300
CACHE = Path("/mnt/archive-cache")
CACHE_UUID = "SET-ARCHIVE-VOLUME-UUID"
BACKUP_SERVICE = "archive-backup.service"
BACKUP_TIMER = "archive-backup.timer"
ARCHIVE_HOSTS = {"primary": "cluster-a", "backup": "cluster-c"}
USAGE_INTERVAL = 15 * 60
PHASES = {
    "Inventory": "Inspecting source inventory",
    "Compressing, transferring and verifying": "Compressing, transferring and verifying",
    "Final source consistency check": "Checking source consistency",
    "Stopped": "Stopped",
    "Complete": "Complete",
}


def utc():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.astimezone(timezone.utc).isoformat(timespec="seconds") if parsed.tzinfo else None
    except (ValueError, OverflowError):
        return None


def command(args, timeout=3):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=timeout).stdout.strip()


def capacity(path, *, expected_uuid=None):
    try:
        fields = "TARGET,FSTYPE,UUID" if expected_uuid else "TARGET,FSTYPE"
        probe = ["findmnt", "-n", "-J", "-o", fields]
        probe += ["--mountpoint", str(path)] if expected_uuid else ["--target", str(path)]
        filesystems = json.loads(command(probe))["filesystems"]
        if len(filesystems) != 1:
            return None
        mount = filesystems[0]
        if expected_uuid:
            if mount.get("uuid") != expected_uuid:
                return None
        elif mount["target"] == "/" or mount["fstype"] != "xfs":
            return None
        stats = os.statvfs(path)
        return {
            "filesystem": mount["fstype"],
            "totalBytes": stats.f_blocks * stats.f_frsize,
            "usedBytes": (stats.f_blocks - stats.f_bfree) * stats.f_frsize,
            "freeBytes": stats.f_bavail * stats.f_frsize,
        }
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return None


def read_receipt(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_size <= MAX_RECEIPT:
                value = json.loads(file.read(MAX_RECEIPT + 1))
                return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        pass
    return None


def safe_artifact(value):
    return (
        isinstance(value, str) and len(value) <= 500 and value
        and not re.search(r"[\x00-\x1f\x7f\\]", value)
        and all(part not in ("", ".", "..") for part in value.split("/"))
    )


def size(value):
    return value if type(value) is int and 0 <= value <= (2**53-1) else 0


def snapshot(base, name, staged=False):
    if not isinstance(name, str) or not SNAPSHOT_ID.fullmatch(name):
        return None
    folder = base / ((".staging-" if staged else "") + name)
    if folder.is_symlink():
        return None
    receipt = read_receipt(folder / "STATUS.json")
    if not receipt or receipt.get("snapshot") != name:
        return None
    phase = receipt.get("stage")
    completed = timestamp(receipt.get("completed"))
    if not staged and (phase != "Complete" or not completed):
        return None
    jobs = receipt.get("jobs")
    if not isinstance(jobs, list) or any(not isinstance(job, dict) for job in jobs):
        return None
    return {
        "id": name,
        "phase": PHASES.get(phase, "Unknown phase"),
        "startedAt": timestamp(receipt.get("started")),
        "updatedAt": timestamp(receipt.get("updated")) or timestamp(receipt.get("started")),
        "completedAt": completed,
        "verified": sum(job.get("status") == "verified" for job in jobs),
        "planned": len(jobs),
        "logicalBytes": sum(size((job.get("spec") or {}).get("source_bytes")) for job in jobs
                            if isinstance(job.get("spec"), dict)),
        "compressedBytes": sum(size(job.get("compressed_bytes")) for job in jobs
                               if job.get("status") == "verified"),
        "error": "The backup worker reported an error. See its cluster-c service log." if receipt.get("error") else None,
    }


def comparison(base, latest):
    receipt = read_receipt(base / "INVENTORY-COMPARISON.json") or {}
    checked_at = timestamp(receipt.get("checkedAt"))
    failed_at = timestamp(receipt.get("failedAt"))
    expected = latest["id"] if latest else None
    if checked_at and receipt.get("snapshot") == expected:
        groups = {}
        for name in ("covered", "changed", "removed"):
            rows = receipt.get(name)
            if not isinstance(rows, list) or any(not safe_artifact(row) for row in rows):
                break
            groups[name] = rows
        if len(groups) == 3:
            return {"checkedAt": checked_at, "failedAt": failed_at, "snapshot": expected,
                    "basis": "inventory", "counts": {name: len(rows) for name, rows in groups.items()},
                    **{name: rows[:MAX_ARTIFACTS] for name, rows in groups.items()}}
    return {"checkedAt": None, "failedAt": failed_at, "snapshot": expected, "counts": None,
            "basis": None, "covered": [], "changed": [], "removed": []}


def unit_properties(unit, *properties):
    try:
        output = command(["systemctl", "--user", "show", unit, *[f"--property={p}" for p in properties]])
        return dict(line.split("=", 1) for line in output.splitlines() if "=" in line)
    except (OSError, subprocess.SubprocessError):
        return {}


def backup_probe(base):
    try:
        latest_id = os.readlink(base / "latest")
    except OSError:
        latest_id = None
    latest = snapshot(base, latest_id)
    service = unit_properties(BACKUP_SERVICE, "ActiveState", "Result")
    timer = unit_properties(BACKUP_TIMER, "ActiveState")
    running = service.get("ActiveState") in ("active", "activating", "reloading")
    pending = (read_receipt(base / ".automatic.json") or {}).get("snapshot")
    recent = []
    staged_names = []
    if base.is_dir():
        with os.scandir(base) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    if SNAPSHOT_ID.fullmatch(entry.name):
                        recent.append(entry.name)
                    elif entry.name.startswith(".staging-") and SNAPSHOT_ID.fullmatch(entry.name[9:]):
                        staged_names.append(entry.name[9:])
    with_receipts = [row for name in heapq.nlargest(6, recent) if (row := snapshot(base, name))]
    staged = snapshot(base, pending, staged=True)
    if running and staged_names:
        newest = snapshot(base, max(staged_names), staged=True)
        if newest and (not staged or (newest["updatedAt"] or "") > (staged["updatedAt"] or "")):
            staged = newest
    if staged and staged["id"] == latest_id:
        staged = None
    result = service.get("Result")
    return {
        "latest": latest,
        "staged": staged,
        "history": with_receipts,
        "comparison": comparison(base, latest),
        "job": "running" if running else "failed" if result and result != "success" else
               "idle" if service else "unknown",
        "timer": timer.get("ActiveState") == "active" if timer else None,
        "receiptError": "The latest completed snapshot receipt is unavailable."
                        if latest_id is not None and not latest else None,
    }


def archive_path(role):
    return Path.home() / ("Archives" if role == "primary" else "ArchiveBackups/cluster-a")


def project_catalog(path, role):
    directory = path / "Projects"
    marker = directory / ".archive-organized-view.json"
    metadata = read_receipt(marker)
    if (not metadata or metadata.get("kind") != "archive-project-layout-v1"
            or metadata.get("role") != role
            or not SNAPSHOT_ID.fullmatch(str(metadata.get("snapshot", "")))
            or not re.fullmatch(r"[a-f0-9]{18}", str(metadata.get("revision", "")))):
        return None
    entries = []
    seen = set()
    file = directory / "CATALOG.tsv"
    field = "archive_references" if role == "primary" else "backup_bundles"
    try:
        if directory.is_symlink() or file.is_symlink() or file.stat().st_size > MAX_RECEIPT:
            return None
        with file.open(encoding="utf-8", newline="") as stream:
            for row in csv.DictReader(stream, delimiter="\t"):
                key = (row["project"], row["experiment"])
                if not all(safe_artifact(part) and "/" not in part for part in key) or key in seen:
                    return None
                seen.add(key)
                references = int(row[field])
                count = int(row["file_and_link_paths"]) if role == "primary" else references
                title = row["title"]
                if title is None or not 0 <= references < 2**53 or not 0 <= count < 2**53:
                    return None
                if references:
                    entries.append([*key, title.strip(), count])
    except (OSError, ValueError, KeyError, TypeError, csv.Error):
        return None
    if len(seen) != metadata.get("experiment_groups") or read_receipt(marker) != metadata:
        return None
    return {"snapshot": metadata["snapshot"], "revision": metadata["revision"], "entries": entries}


def usage_probe(role):
    path = archive_path(role)
    if capacity(path) is None:
        return {"observedAt": utc(), "archiveUsage": None}
    value = command(["ionice", "-c", "3", "nice", "-n", "15", "du", "-sx", "-B1", "--", str(path)],
                    timeout=120).split("\t", 1)[0]
    used = int(value)
    if not 0 <= used < 2**53:
        raise ValueError("Archive directory size is outside the supported range")
    stamp = utc()
    return {"observedAt": stamp, "archiveUsage": {"bytes": used, "measuredAt": stamp}}


def probe(role):
    path = archive_path(role)
    record = {"observedAt": utc(), "capacity": capacity(path), "reachable": True,
              "catalog": project_catalog(path, role)}
    if role == "backup":
        record.update(backup_probe(path))
    return record


def remote(host, role, program, previous=None, *, timeout=15):
    try:
        run = subprocess.run(["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                              "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=4", host,
                              "/usr/bin/python3", "-", role], input=program, text=True,
                             capture_output=True, timeout=timeout, check=True)
        data = json.loads(run.stdout)
        if not isinstance(data, dict) or not timestamp(data.get("observedAt")):
            raise ValueError("Missing host observation time")
        return data
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        message = "directory usage unavailable" if role.endswith("-usage") else "unavailable"
        print(f"Archive status: {host} {message} ({type(error).__name__})", file=sys.stderr)
        return {**(previous or {"observedAt": None, "capacity": None}), "reachable": False}


def atomic_json(filename, data):
    filename.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=filename.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(data, file, ensure_ascii=True, separators=(",", ":"))
            file.flush()
            os.fsync(file.fileno())
            temporary.replace(filename)
        finally:
            temporary.unlink(missing_ok=True)


def collect(program, previous, read_uploads):
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        primary = pool.submit(remote, ARCHIVE_HOSTS["primary"], "primary", program, previous.get("primary"))
        backup = pool.submit(remote, ARCHIVE_HOSTS["backup"], "backup", program, previous.get("backup"))
        local = capacity(CACHE, expected_uuid=CACHE_UUID)
        uploads = read_uploads()
        primary, backup = primary.result(), backup.result()
        return {"checkedAt": utc(), "primary": primary, "backup": backup, "cache": local,
                "uploads": uploads}


def broadcast(key, status):
    payload = {field: value for field, value in status.items() if field != "uploadProgress"}
    request = Request("http://127.0.0.1:4177/api/file-archive/snapshot",
                      data=json.dumps(payload, separators=(",", ":")).encode(),
                      headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    with urlopen(request, timeout=8) as response:
        response.read()


def signature(status):
    backup = status["backup"]
    return [
        status["primary"]["reachable"], bool(status["primary"]["capacity"]),
        backup["reachable"], bool(backup["capacity"]), bool(status["cache"]),
        status["primary"].get("archiveUsage"), backup.get("archiveUsage"),
        backup.get("job"), backup.get("timer"), backup.get("latest"), backup.get("staged"),
        backup.get("comparison"), backup.get("receiptError"),
        *((status[role].get("catalog") or {}).get("revision") for role in ARCHIVE_HOSTS),
        [(row["id"], row["status"], row["percent"]) for row in status["uploads"]],
    ]


def monitor(once=False):
    # Only the Primary collector imports local archive job telemetry.
    sys.path.insert(0, str(Path(__file__).resolve().parent / "archive-cache"))
    from archive_uploads import has_pending_uploads, transfer_estimates, upload_status

    upload_state = Path.home() / ".local/state/archive-cache"

    def read_uploads():
        return upload_status(upload_state)

    program = Path(__file__).read_text()
    if once:
        print(json.dumps(collect(program, {}, read_uploads)))
        return
    root = Path.cwd()
    folder = root / ".state/file-archive-monitor"
    state = folder / "status.json"
    trigger = folder / "refresh"
    key = (root / ".state/local-login.key").read_text().strip()
    last = read_receipt(state) or {}
    upload_progress = last.get("uploadProgress")
    if upload_progress is None:
        upload_progress = transfer_estimates(last.get("uploads", []), {}, last.get("checkedAt"))
    last_sent = None
    sent_at = float("-inf")
    trigger.unlink(missing_ok=True)
    next_usage_check = float("-inf")
    usage_checks = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as workers:
        while True:
            start = time.monotonic()
            if start >= next_usage_check and not usage_checks:
                usage_checks = {role: workers.submit(remote, host, role + "-usage", program, timeout=135)
                                for role, host in ARCHIVE_HOSTS.items()}
                next_usage_check = start + USAGE_INTERVAL
            status = collect(program, last, read_uploads)
            for role in ARCHIVE_HOSTS:
                usage = last.get(role, {}).get("archiveUsage")
                if role in usage_checks and usage_checks[role].done():
                    usage = usage_checks.pop(role).result().get("archiveUsage") or usage
                if usage:
                    status[role]["archiveUsage"] = usage
            upload_progress = transfer_estimates(status["uploads"], upload_progress, status["checkedAt"])
            status["uploadProgress"] = upload_progress
            last = status
            atomic_json(state, last)
            current = signature(last)
            elapsed = time.monotonic() - sent_at
            if elapsed >= 600 or (current != last_sent and elapsed >= 120):
                try:
                    broadcast(key, last)
                    last_sent = current
                    sent_at = time.monotonic()
                except (OSError, ValueError) as error:
                    print(f"Archive status replication pending ({type(error).__name__})", file=sys.stderr)
            backup = last["backup"]
            interval = 30 if backup.get("job") == "running" or has_pending_uploads(last["uploads"]) else 120
            while time.monotonic() - start < interval:
                if any(check.done() for check in usage_checks.values()) or (time.monotonic() - start >= 10 and trigger.exists()):
                    break
                time.sleep(1)
            trigger.unlink(missing_ok=True)


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if mode in ("primary", "backup"):
        print(json.dumps(probe(mode), separators=(",", ":")))
    elif mode in ("primary-usage", "backup-usage"):
        print(json.dumps(usage_probe(mode.removesuffix("-usage")), separators=(",", ":")))
    elif mode in ("serve", "--once"):
        monitor(mode == "--once")
    else:
        sys.exit("Unknown archive monitor mode.")
