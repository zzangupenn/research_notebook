#!/usr/bin/env python3
"""Create a checked, compressed snapshot of cluster-a Archives on cluster-c."""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import tarfile
import threading
import time
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

from common import fsync_dir, key_parts, lock, read_json, rename_new, write_json

HOME = Path.home()
BASE = HOME / "ArchiveBackups/cluster-a"
# A dedicated identity and the existing pinned cluster-a host key. No ssh-agent,
# shared connections, forwarding or fallback to research login keys.
SSH = ["/usr/bin/ssh", "-T", "-a", "-x", "-F", "/dev/null",
       "-i", str(HOME / ".ssh/cluster-a_archive_backup_ed25519"),
       "-oIdentityAgent=none", "-oIdentitiesOnly=yes", "-oBatchMode=yes",
       "-oPreferredAuthentications=publickey", "-oControlPath=none",
       "-oClearAllForwardings=yes", "-oStrictHostKeyChecking=yes",
       "-oUpdateHostKeys=no", "-oHostKeyAlias=archive.example.invalid",
       "-oConnectTimeout=8", "-oServerAliveInterval=10", "-oServerAliveCountMax=3"]
SOURCE = "monitor@archive.example.invalid"
HELPER = "archive-backup-v1"
SNAPSHOT_LOCK = threading.Lock()


def stream_sha256(file):
    digest = hashlib.sha256()
    for block in iter(lambda: file.read(1024 * 1024), b""):
        digest.update(block)
    return digest.hexdigest()


def utc():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def source(action):
    return [*SSH, SOURCE, HELPER + " " + action]


def get_source(action, job=None):
    return subprocess.check_output(source(action), text=True,
                                   input=json.dumps(job) if job is not None else None).strip()


def source_inventory():
    rows = json.loads(get_source("inventory"))
    inventory = {}
    for row in rows:
        artifact = row["spec"]["artifact"]
        if artifact in inventory:
            raise RuntimeError(f"Duplicate backup artifact: {artifact}")
        artifact_path(BASE, artifact)
        inventory[artifact] = row
    return inventory


def sha(path):
    with path.open("rb") as f:
        return stream_sha256(f)


def path_key(name):
    return "." if name in (".", "./") else name.removeprefix("./").rstrip("/")


class DigestReader:
    def __init__(self, stream):
        self.stream = stream
        self.digest = hashlib.sha256()

    def read(self, length):
        chunk = self.stream.read(length)
        self.digest.update(chunk)
        return chunk


def verify_bundle(path, expected, source_tar_sha256):
    seen = set()
    decompressor = subprocess.Popen(["zstd", "-qdc", "--", path], stdout=subprocess.PIPE)
    reader = DigestReader(decompressor.stdout)
    try:
        with tarfile.open(fileobj=reader, mode="r|", encoding="utf-8",
                          errors="surrogateescape") as items:
            for item in items:
                key = path_key(item.name)
                if key not in expected or key in seen:
                    raise RuntimeError(f"Unexpected tar member {path}: {key}")
                seen.add(key)
                spec = expected[key]
                mtime = int(Decimal(item.pax_headers.get("mtime", str(item.mtime))) * 10**9)
                if (item.mode, item.uid, item.gid, mtime) != (spec["mode"], spec["uid"], spec["gid"], spec["mtime"]):
                    raise RuntimeError(f"Metadata differs in {path}: {key}")
                if spec["type"] == "dir" and item.isdir():
                    continue
                if spec["type"] == "link" and item.issym() and item.linkname == spec["target"]:
                    continue
                if spec["type"] == "file":
                    if item.islnk():
                        origin = expected.get(path_key(item.linkname))
                        if origin and origin.get("hardlink") == spec["hardlink"]:
                            continue
                    elif item.isreg() and item.size == spec["size"]:
                        with items.extractfile(item) as f:
                            contents = stream_sha256(f)
                            if spec["sha256"] is None or contents == spec["sha256"]:
                                spec["sha256"] = contents
                                continue
                raise RuntimeError(f"Content or type differs in {path}: {key}")
        while reader.read(1024 * 1024):
            pass
    finally:
        decompressor.stdout.close()
        status = decompressor.wait()
    if status or seen != expected.keys():
        raise RuntimeError(f"Unreadable or incomplete compressed tar {path}")
    if reader.digest.hexdigest() != source_tar_sha256:
        raise RuntimeError(f"Decoded tar hash differs from the stream on cluster-a: {path}")
    # Record the regular member digest against every hard-link name as well.
    groups = {entry["hardlink"]: entry["sha256"] for entry in expected.values()
              if entry["type"] == "file" and entry["sha256"]}
    for entry in expected.values():
        if entry["type"] == "file":
            entry["sha256"] = groups[entry["hardlink"]]


def write_stage(stage, state, job, status):
    with SNAPSHOT_LOCK:
        job["status"] = status
        state["updated"] = utc()
        write_json(stage / "STATUS.json", state)


def save_manifest(path, data):
    tmp = path.with_suffix(".partial")
    with tmp.open("wb") as f:
        subprocess.run(["zstd", "-q", "-3", "-c"], input=json.dumps(data).encode(),
                       stdout=f, check=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def transfer_bundle(spec, output, rate_kib):
    with tempfile.TemporaryFile() as errors:
        action = "compressed" if spec["kind"] == "compressed" else "stream"
        with subprocess.Popen(source(action), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=errors) as producer:
            try:
                producer.stdin.write(json.dumps(spec).encode())
            except BrokenPipeError:
                pass
            producer.stdin.close()
            deadline = time.monotonic()
            for block in iter(lambda: producer.stdout.read(256 * 1024), b""):
                output.write(block)
                deadline = max(deadline, time.monotonic()) + len(block) / (rate_kib * 1024)
                time.sleep(max(0, deadline - time.monotonic()))
            code = producer.wait()
        errors.seek(0)
        stderr = errors.read().decode(errors="replace")
    if code:
        raise RuntimeError(f"Source packaging failed for {spec['artifact']}: {stderr[-3000:]}")
    if action == "compressed":
        return None
    match = re.search(r"^source-tar-sha256 ([a-f0-9]{64})$", stderr, re.MULTILINE)
    if not match:
        raise RuntimeError(f"Source did not provide a tar checksum: {stderr[-2000:]}")
    return match[1]


def run_job(stage, state, job, rate_kib):
    if job.get("status") == "verified":
        return
    path = artifact_path(stage, job["artifact"])
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    partial = path.with_suffix(".partial")
    spec = job["spec"]
    write_stage(stage, state, job, "source checksum")
    expected = json.loads(get_source("manifest", spec))
    if expected["stamp"] != job["source_stamp"]:
        raise RuntimeError(f"Source changed after inventory: {job['artifact']}")
    write_stage(stage, state, job, "transfer")
    with partial.open("wb") as output:
        tar_digest = transfer_bundle(spec, output, rate_kib)
        if spec["kind"] != "compressed":
            expected["source_tar_sha256"] = tar_digest
        output.flush()
        os.fsync(output.fileno())
    write_stage(stage, state, job, "verification")
    digest = sha(partial)
    if spec["kind"] == "compressed":
        own = expected["entries"][spec["names"][0]]
        if digest != own["sha256"] or partial.stat().st_size != own["size"]:
            raise RuntimeError(f"Already compressed input differs on cluster-c: {job['artifact']}")
    else:
        verify_bundle(partial, expected["entries"], expected["source_tar_sha256"])
    if get_source("stamp", spec) != expected["stamp"]:
        raise RuntimeError(f"Source changed during backup: {job['artifact']}")
    os.chmod(partial, 0o400)
    with partial.open("rb") as f:
        os.fsync(f.fileno())
    os.replace(partial, path)
    fsync_dir(path.parent)
    manifest = path.with_name(path.name + ".manifest.json.zst")
    save_manifest(manifest, expected)
    fsync_dir(manifest.parent)
    with SNAPSHOT_LOCK:
        job.update(sha256=digest, compressed_bytes=path.stat().st_size,
                   source_stamp=expected["stamp"], members=len(expected["entries"]),
                   manifest=manifest.relative_to(stage).as_posix(), manifest_sha256=sha(manifest))
    write_stage(stage, state, job, "verified")


def final_check(stage, state):
    for job in state["jobs"]:
        if job["status"] != "verified":
            raise RuntimeError("Backup still contains unfinished items")
    original = {job["artifact"]: {"spec": job["spec"], "source_stamp": job["source_stamp"]}
                for job in state["jobs"]}
    if source_inventory() != original:
        raise RuntimeError("The archived collections changed during the backup. "
                           "The next attempt will reuse verified items that still match.")
    with (stage / "SHA256SUMS").open("w") as sums:
        for job in sorted(state["jobs"], key=lambda j: j["artifact"]):
            for field, digest in (("artifact", "sha256"), ("manifest", "manifest_sha256")):
                name = job[field]
                if "\\" in name:
                    escaped = name.replace("\\", "\\\\")
                    print(f"\\{job[digest]}  {escaped}", file=sums)
                else:
                    print(f"{job[digest]}  {name}", file=sums)
        sums.flush()
        os.fsync(sums.fileno())


def artifact_path(root, name):
    parts = key_parts(name)
    path = root.joinpath(*parts)
    if not parts or name != "/".join(parts) or not path.resolve().is_relative_to(root.resolve()):
        raise RuntimeError(f"Invalid backup artifact path: {name}")
    return path


def snapshot_jobs(root):
    receipt = root / "STATUS.json"
    if not receipt.is_file():
        return {}
    return {job["artifact"]: job for job in read_json(receipt)["jobs"]}


def completed_snapshot():
    latest = BASE / "latest"
    if not latest.is_symlink():
        return None
    path = latest.resolve()
    if path.parent != BASE or not (path / "STATUS.json").is_file():
        raise RuntimeError("The latest backup link is missing its snapshot receipt")
    if read_json(path / "STATUS.json").get("stage") != "Complete":
        raise RuntimeError("The latest backup has not completed")
    return path


def matches(root, job, row):
    if (not job or job.get("status") != "verified" or job["spec"] != row["spec"]
            or job.get("source_stamp") != row["source_stamp"]):
        return False
    artifact = artifact_path(root, job["artifact"])
    manifest = artifact_path(root, job["manifest"])
    return (artifact.is_file() and not artifact.is_symlink() and
            artifact.stat().st_size == job["compressed_bytes"] and
            manifest.is_file() and not manifest.is_symlink() and
            sha(manifest) == job["manifest_sha256"])


def record_comparison(latest, covered=(), changed=(), removed=(), *, failed=False):
    """Publish monitoring evidence without making backups depend on telemetry."""
    receipt = BASE / "INVENTORY-COMPARISON.json"
    try:
        observation = read_json(receipt) if failed and receipt.exists() else {}
        if failed:
            observation["failedAt"] = utc()
        else:
            observation = {
                "checkedAt": utc(),
                "snapshot": latest.name if latest else None,
                "covered": sorted(covered),
                "changed": sorted(changed),
                "removed": sorted(removed),
            }
        write_json(receipt, observation)
    except (OSError, ValueError) as error:
        print(f"Could not record inventory comparison: {error}", file=sys.stderr)


def prepare_jobs(stage, state, inventory, latest, previous, covered):
    old = {job["artifact"]: job for job in state["jobs"]}
    for name in old.keys() - inventory.keys():
        path = artifact_path(stage, name)
        path.unlink(missing_ok=True)
        path.with_suffix(".partial").unlink(missing_ok=True)
        path.with_name(path.name + ".manifest.json.zst").unlink(missing_ok=True)

    jobs = []
    for name, row in sorted(inventory.items(), key=lambda pair: -pair[1]["spec"].get("source_bytes", 0)):
        candidate = old.get(name)
        if matches(stage, candidate, row):
            jobs.append(candidate)
            continue
        candidate = previous.get(name)
        if name in covered:
            for file in (name, candidate["manifest"]):
                target = artifact_path(stage, file)
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                target.unlink(missing_ok=True)
                os.link(artifact_path(latest, file), target)
                fsync_dir(target.parent)
            jobs.append({**candidate, "reused_from": latest.name})
        else:
            jobs.append({**row, "artifact": name, "status": "pending"})
    return jobs


def promote(final):
    link = BASE / ".latest-partial"
    link.unlink(missing_ok=True)
    link.symlink_to(final.name, target_is_directory=True)
    os.replace(link, BASE / "latest")
    fsync_dir(BASE)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", nargs="?")
    parser.add_argument("--auto", action="store_true", help="Check for changes and resume an automatic snapshot")
    parser.add_argument("--workers", type=int, default=6, choices=range(1, 9))
    parser.add_argument("--bwlimit-mib", type=int, default=25, help="Total transfer limit in MiB/s")
    args = parser.parse_args()
    if (args.auto and args.snapshot) or args.bwlimit_mib < 1:
        parser.error("Use either --auto or a snapshot ID and a positive bandwidth limit")
    if subprocess.check_output(["hostname", "-s"], text=True).strip() != "cluster-c":
        raise RuntimeError("Run the backup command on cluster-c")
    BASE.parent.mkdir(mode=0o700, exist_ok=True)
    BASE.mkdir(mode=0o700, exist_ok=True)
    with lock(BASE / ".backup.lock", blocking=False):
        snapshot = args.snapshot or datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        auto = BASE / ".automatic.json"
        if args.auto and auto.is_file():
            pending = read_json(auto)["snapshot"]
            datetime.strptime(pending, "%Y%m%dT%H%M%SZ")
            if (BASE / (".staging-" + pending)).is_dir():
                snapshot = pending
        datetime.strptime(snapshot, "%Y%m%dT%H%M%SZ")
        final = BASE / snapshot
        stage = BASE / (".staging-" + snapshot)
        if final.exists():
            complete = read_json(final / "STATUS.json")
            if complete.get("stage") != "Complete":
                raise RuntimeError("Existing snapshot is missing its completion receipt")
            promote(final)
            print(final)
            return
        latest = completed_snapshot()
        previous = snapshot_jobs(latest) if latest else {}
        try:
            inventory = source_inventory()
            covered = {name for name, row in inventory.items() if matches(latest, previous.get(name), row)}
        except Exception:
            record_comparison(latest, failed=True)
            raise
        changed = inventory.keys() - covered
        removed = previous.keys() - inventory.keys()
        record_comparison(latest, covered, changed, removed)
        if args.auto and latest and not changed and not removed:
            print(f"Archives already covered by {latest.name}.")
            return
        if args.auto:
            write_json(auto, {"snapshot": snapshot})
        stage.mkdir(mode=0o700, exist_ok=True)
        receipt = stage / "STATUS.json"
        if receipt.exists():
            state = read_json(receipt)
        else:
            state = {"snapshot": snapshot, "started": utc(), "stage": "Inventory", "jobs": []}
        try:
            state["jobs"] = prepare_jobs(stage, state, inventory, latest, previous, covered)
            reused = sum(job["status"] == "verified" for job in state["jobs"])
            print(f"Snapshot {snapshot}, {reused}/{len(state['jobs'])} items already verified.", flush=True)
            state["stage"] = "Compressing, transferring and verifying"
            state["bandwidth_limit_mib"] = args.bwlimit_mib
            state.pop("error", None)
            write_json(receipt, state)
            rate_kib = args.bwlimit_mib * 1024 // args.workers
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
                futures = [pool.submit(run_job, stage, state, j, rate_kib) for j in state["jobs"]]
                try:
                    for result in concurrent.futures.as_completed(futures):
                        result.result()
                except BaseException:
                    for result in futures:
                        result.cancel()
                    raise
            state["stage"] = "Final source consistency check"
            write_json(receipt, state)
            final_check(stage, state)
            state.update(stage="Complete", completed=utc())
            write_json(receipt, state)
            rename_new(stage, final)
            fsync_dir(BASE)
            promote(final)
            record_comparison(final, inventory.keys())
            print(final)
        except BaseException as error:
            state.update(stage="Stopped", error=str(error), updated=utc())
            write_json(receipt if stage.exists() else final / "STATUS.json", state)
            raise


if __name__ == "__main__":
    main()
