"""Publish the status of a cluster-c archive backup on Primary."""
import datetime
import json
import shlex
import subprocess
import sys
import time
from pathlib import Path

from client import eastern
from common import atomic_write, now


def write_status(snapshot, destination):
    snapshot_id = datetime.datetime.strptime(snapshot, "%Y%m%dT%H%M%SZ")
    base = "/home/monitor/ArchiveBackups/cluster-a/"
    previous = None
    staged_bytes = 0
    measured_at = None
    rate = None
    while True:
        paths = [base + name + "/STATUS.json" for name in (snapshot, ".staging-" + snapshot)]
        command = "for receipt in " + shlex.join(paths) + "; do " \
                  'if test -f "$receipt"; then du -sb "${receipt%/*}" | cut -f1; cat "$receipt"; ' \
                  'exit $?; fi; done; exit 1'
        result = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                                 "-o", "ConnectTimeout=6", "cluster-c", command],
                                capture_output=True, text=True)
        if not result.returncode:
            size, _, data = result.stdout.partition("\n")
            observed = time.monotonic()
            current_bytes = int(size)
            if measured_at is not None and current_bytes > staged_bytes:
                fresh_rate = (current_bytes - staged_bytes) / (observed - measured_at)
                rate = fresh_rate if rate is None else 0.75 * rate + 0.25 * fresh_rate
            staged_bytes = current_bytes
            measured_at = observed
            previous = json.loads(data)
        status = previous or {"stage":"Waiting for inventory", "jobs":[], "started":
                              snapshot_id.replace(tzinfo=datetime.timezone.utc).isoformat()}
        stage = status["stage"]
        jobs = status["jobs"]
        done = [job for job in jobs if job["status"] == "verified"]
        active = [job for job in jobs if job["status"] not in ("verified", "pending")]
        estimate = "estimating"
        if stage in ("Complete", "Stopped"):
            estimate = stage.lower()
        elif len(done) == len(jobs) and jobs:
            estimate = "final checks in progress"
        else:
            compressible = [job for job in jobs if job["spec"]["kind"] == "tar"]
            completed_tar = [job for job in done if job["spec"]["kind"] == "tar"
                             and job["spec"].get("source_bytes", 0) >= 2**30]
            raw = sum(job["spec"].get("source_bytes", 0) for job in compressible)
            compressed = sum(job["spec"].get("source_bytes", 0) for job in jobs
                             if job["spec"]["kind"] == "compressed")
            typical_input = sum(job["spec"]["source_bytes"] for job in completed_tar)
            ratio = (sum(job["compressed_bytes"] for job in completed_tar) / typical_input
                     if typical_input else 1)
            estimate_bytes = raw * ratio + compressed
            if rate and staged_bytes > 2**30 and estimate_bytes:
                dt = datetime.datetime.now(datetime.timezone.utc)
                seconds = max(120, (estimate_bytes - staged_bytes)/rate + 120)
                estimate = eastern((dt + datetime.timedelta(seconds=seconds)).isoformat(timespec="minutes"))
        info = [
            "# Compressed cluster-a archive backup on cluster-c", "",
            f"Complete/total: {len(done)}/{len(jobs)} verified backup items. Estimated finish: {estimate}.", "",
            f"- Updated {eastern(now())}.",
            f"- Stage: {stage}.",
            f"- Snapshot: `cluster-c:{base}{snapshot}`.",
            f"- On cluster-c: {staged_bytes/2**30:.1f} GiB staged, "
            f"{sum(job.get('compressed_bytes', 0) for job in done)/2**30:.1f} GiB verified.",
        ]
        if result.returncode:
            info.append("- The latest cluster-c status could not be read. Counts show the last reported state.")
        elif status.get("error"):
            info.append("- Backup stopped. " + status["error"].replace("\n", " "))
        if active and stage not in ("Stopped", "Complete"):
            info += [f"- `{job['artifact']}` is in {job['status']}." for job in active]
        atomic_write(destination, ("\n".join(info) + "\n").encode())
        if not result.returncode and stage in ("Stopped", "Complete"):
            return
        time.sleep(30)


if __name__ == "__main__":
    write_status(sys.argv[1], Path(sys.argv[2]))
