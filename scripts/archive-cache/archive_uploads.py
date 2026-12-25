"""Small, read-only upload telemetry for Archive jobs and existing transfer workers."""
import heapq
import json
import os
import re
import stat
import subprocess
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

from common import now, write_json

ID = re.compile(r"[a-f0-9]{32}")
PROGRESS = re.compile(rb"(?:^|[\r\n])[ \t]+([\d,]{1,24})[ \t]+(\d{1,3})%[ \t]")
ACTIVE = {"queued", "preparing", "uploading", "verifying"}
TERMINAL = {"published", "paused", "stopped"}
RATE_WINDOW_SECONDS = 5 * 60
MIN_RATE_SPAN_SECONDS = 60
STALL_SECONDS = 90
LEGACY = {
    "legacy-batch-archive": ("Primary", "legacy-batch-archive-copy.service", "transfer.log"),
    "legacy-manifest-archive": ("Primary", "legacy-manifest-archive-copy.service", "transfer.log"),
}


def transfer_progress(chunk):
    for match in reversed(list(PROGRESS.finditer(chunk))):
        digits = match[1].replace(b",", b"")
        if not digits:
            continue
        processed = int(digits)
        percent = int(match[2])
        if processed < 2**53 and percent <= 100:
            return processed, percent
    return None


def inventory_percent(processed, total, fallback):
    if type(total) is int and total > 0:
        return min(100, processed * 100 // total)
    return fallback


def manifest_bytes(manifest):
    return sum(entry["size"] for entry in manifest.values() if entry["type"] == "file")


@lru_cache(maxsize=4)
def legacy_manifest_bytes(path, batch, _signature):
    with path.open() as source:
        receipt = json.load(source)
    if receipt["id"] != batch:
        return None
    return manifest_bytes(receipt["manifest"])


def legacy_total(folder, batch):
    if not isinstance(batch, str) or not ID.fullmatch(batch):
        return None
    if folder.name == "legacy-batch-archive":
        path = folder.parent / "batches" / (batch + ".json")
    elif folder.name == "legacy-manifest-archive":
        path = folder / "source-manifest.json"
    else:
        return None
    try:
        info = path.stat(follow_symlinks=False)
        if stat.S_ISREG(info.st_mode):
            return legacy_manifest_bytes(path, batch, (info.st_ino, info.st_size, info.st_mtime_ns))
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def process_identity(pid):
    if type(pid) is not int or pid < 1:
        return None
    try:
        data = Path(f"/proc/{pid}/stat").read_text()
        fields = data[data.rindex(")") + 2:].split()
        if fields[0] == "Z":
            return None
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        return f"{boot}:{fields[19]}"
    except (OSError, ValueError, IndexError):
        return None


class UploadReceipt:
    def __init__(self, state, job_id, collection, batch=None):
        self.file = state / "uploads" / f"{job_id}.json"
        self.record = {
            "id": job_id, "batch": batch, "key": collection, "source": "Primary",
            "pid": os.getpid(), "process": process_identity(os.getpid()), "created": now(),
        }

    def update(self, phase, **fields):
        self.record.update(phase=phase, time=now(), **fields)
        try:
            self.file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            write_json(self.file, self.record)
        except OSError:
            # Recording status must never block the archive.
            pass

    def transfer(self, processed, percent):
        total = self.record.get("logical_bytes")
        self.update("uploading", processed=processed,
                    percent=inventory_percent(processed, total, percent))


def signal(path, limit=32 * 1024, tail=False):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            attrs = os.fstat(file.fileno())
            if not stat.S_ISREG(attrs.st_mode) or (not tail and attrs.st_size > limit):
                return None
            if tail:
                file.seek(max(0, attrs.st_size - limit))
            return attrs.st_mtime, file.read(limit)
    except OSError:
        return None


def read_signal(path):
    data = signal(path)
    if data:
        try:
            contents = json.loads(data[1])
            return contents if isinstance(contents, dict) else {}
        except (ValueError, UnicodeError):
            pass
    return {}


def date(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.astimezone(timezone.utc) if parsed.tzinfo else None
    except (OverflowError, ValueError):
        return None


def safe_key(key):
    return (isinstance(key, str) and 0 < len(key) <= 400
            and not re.search(r"[\x00-\x1f\x7f\\]", key)
            and all(part not in ("", ".", "..", ".archive-cache") for part in key.split("/")))


def archive_job_active(unit):
    if not unit:
        return False
    try:
        return subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit],
                              timeout=2, check=False).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return None


def legacy_upload(folder, source, unit, log_name):
    record = read_signal(folder / "progress.json")
    if not record:
        return None
    reported = record.get("phase", "")
    if not isinstance(reported, str):
        return None
    phase = reported.lower()
    if record.get("published") or record.get("archive_published") or phase.startswith(("complete", "published")):
        status = "published"
    elif phase.startswith("queued"):
        status = "queued"
    elif phase.startswith("copying"):
        status = "uploading"
    elif phase.startswith("verifying"):
        status = "verifying"
    elif phase.startswith(("inventory", "prepar")):
        status = "preparing"
    elif phase.startswith("paused"):
        status = "paused"
    elif phase.startswith("stopped"):
        status = "stopped"
    else:
        return None
    active = archive_job_active(unit) if status in ACTIVE else None
    if active is False:
        status = "paused"
    record.update(id=record.get("batch"), key=record.get("key") or record.get("collection"), source=source,
                  phase=status, waitFor="Batch1 upload" if status == "queued" and "batch1" in phase else None)
    changed = date(record.get("time"))
    if status == "uploading" and log_name and changed:
        log = signal(folder / log_name, tail=True)
        if log and log[0] >= changed.timestamp():
            receipt = transfer_progress(log[1])
            if receipt:
                processed, percent = receipt
                total = legacy_total(folder, record.get("batch"))
                record.update(processed=processed, logical_bytes=total, percent=inventory_percent(processed, total, percent),
                              time=datetime.fromtimestamp(log[0], timezone.utc).isoformat(timespec="seconds"))
    return record


def public_upload(record, cutoff):
    job_id = record.get("id")
    batch = record.get("batch")
    key = record.get("key")
    observed = date(record.get("time"))
    phase = record.get("phase")
    if (not isinstance(job_id, str) or not ID.fullmatch(job_id) or not safe_key(key)
            or not observed or not isinstance(phase, str) or phase not in ACTIVE | TERMINAL):
        return None
    if phase in TERMINAL and observed < cutoff:
        return None
    processed = record.get("processed")
    percent = record.get("percent")
    total = record.get("logical_bytes")
    if (phase != "uploading" or type(processed) is not int or not 0 <= processed < 2**53
            or type(percent) is not int or not 0 <= percent <= 100):
        processed = percent = None
    source = record.get("source")
    block = record.get("waitFor")
    return {
        "id": job_id,
        "batch": batch if isinstance(batch, str) and ID.fullmatch(batch) else None,
        "key": key, "source": source if source in ("cluster-e", "gateway-a") else "Primary",
        "status": phase, "updatedAt": observed.isoformat(timespec="seconds"),
        "processedBytes": processed, "percent": percent,
        "totalBytes": total if phase == "uploading" and type(total) is int and 0 < total < 2**53 else None,
        "waitFor": block if phase == "queued" and block in ("Batch1 upload", "another archive job") else None,
    }


def transfer_estimates(rows, previous_samples, observed_at):
    checked = date(observed_at)
    if checked is None:
        return {}
    now_at = int(checked.timestamp())
    history = {}
    for row in rows:
        processed = row["processedBytes"]
        if row["status"] != "uploading" or processed is None:
            continue
        samples = previous_samples.get(row["id"], [])
        if samples and (now_at < samples[-1][0] or processed < samples[-1][1]):
            samples = []
        samples = [sample for sample in samples if now_at - RATE_WINDOW_SECONDS <= sample[0] < now_at]
        samples.append([now_at, processed])
        history[row["id"]] = samples

        span = now_at - samples[0][0]
        updated = date(row["updatedAt"])
        if span < MIN_RATE_SPAN_SECONDS or not updated or not 0 <= (checked - updated).total_seconds() < STALL_SECONDS:
            continue
        last_gain = next((samples[i][0] for i in range(len(samples) - 1, 0, -1)
                          if samples[i][1] > samples[i - 1][1]), None)
        if last_gain is None or now_at - last_gain >= STALL_SECONDS:
            continue
        rate = (processed - samples[0][1]) // span
        if 0 < rate < 2**53:
            row["rateBytesPerSecond"] = rate
            total = row["totalBytes"]
            if total is not None and total > processed:
                row["etaSeconds"] = (total - processed + rate - 1) // rate
    return history


def receipts(folder):
    try:
        with os.scandir(folder) as entries:
            return heapq.nlargest(40, (entry for entry in entries if entry.name.endswith(".json")
                                      and entry.is_file(follow_symlinks=False)),
                                  key=lambda entry: entry.stat(follow_symlinks=False).st_mtime)
    except OSError:
        return []


def upload_status(state):
    cutoff = datetime.now(timezone.utc) - timedelta(days=7)
    rows = []
    for entry in receipts(state / "uploads"):
        record = read_signal(entry.path)
        phase = record.get("phase")
        if isinstance(phase, str) and phase in ACTIVE:
            identity = process_identity(record.get("pid"))
            if not identity or record.get("process") != identity:
                record["phase"] = "paused"
        rows.append(record)
    for name, (source, unit, log) in LEGACY.items():
        rows.append(legacy_upload(state / name, source, unit, log) or {})
    clean = (item for row in rows if (item := public_upload(row, cutoff)))
    result = {}
    for item in sorted(clean, key=lambda row: row["updatedAt"], reverse=True):
        result.setdefault(item["batch"] or item["id"], item)
    return sorted(result.values(), key=lambda row: row["status"] not in ACTIVE)[:30]


def has_pending_uploads(rows):
    return any(row["status"] in ACTIVE for row in rows)
