import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/archive-cache"))
import archive_uploads as uploads
import operations
from common import now, write_json


class ArchiveUploadsTest(unittest.TestCase):
    def test_transfer_speed_uses_five_minutes_of_progress_and_full_manifest(self):
        start = datetime(2026, 12, 6, 17, tzinfo=timezone.utc)
        history = {}
        job_id = "a" * 32

        def observe(seconds, processed, total=60_000):
            nonlocal history
            stamp = (start + timedelta(seconds=seconds)).isoformat()
            row = {"id": job_id, "status": "uploading", "processedBytes": processed,
                   "totalBytes": total, "updatedAt": stamp}
            history = uploads.transfer_estimates([row], history, stamp)
            return row

        self.assertNotIn("etaSeconds", observe(0, 0))
        self.assertNotIn("etaSeconds", observe(30, 3000))
        for seconds in range(60, 241, 30):
            row = observe(seconds, seconds * 100)
            self.assertEqual(row["rateBytesPerSecond"], 100)
        slow = observe(270, 24_300)
        self.assertEqual((slow["rateBytesPerSecond"], slow["etaSeconds"]), (90, 397))
        self.assertIn("etaSeconds", observe(300, 24_300))
        self.assertIn("etaSeconds", observe(330, 24_300))
        self.assertNotIn("etaSeconds", observe(360, 24_300))
        self.assertEqual(history[job_id][0][0], int(start.timestamp()) + 60)
        resumed = observe(390, 28_000, total=None)
        self.assertIn("rateBytesPerSecond", resumed)
        self.assertNotIn("etaSeconds", resumed)
        self.assertNotIn("etaSeconds", observe(420, 600))
        self.assertEqual(len(history[job_id]), 1)
        self.assertEqual(uploads.transfer_estimates([], history, start.isoformat()), {})

    def test_cli_records_existing_queue_and_failure(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(operations, "STATE", Path(tmp)):
            states = []

            def fake_archive(args, job):
                states.extend(row["status"] for row in uploads.upload_status(Path(tmp)))
                job.update("uploading", logical_bytes=2048)
                job.transfer(1024, 98)
                row, = uploads.upload_status(Path(tmp))
                self.assertEqual((row["status"], row["processedBytes"], row["percent"]), ("uploading", 1024, 50))
                job.update("verifying")
                raise RuntimeError("private source error")

            args = SimpleNamespace(quiescent=True, resume=None, to="Project/experiment")
            with patch.object(operations, "archive_locked", fake_archive):
                with self.assertRaises(RuntimeError):
                    operations.archive(args)
            self.assertEqual(states, ["queued"])
            row, = uploads.upload_status(Path(tmp))
            self.assertEqual(row["status"], "paused")
            self.assertIsNone(row["processedBytes"])
            self.assertNotIn("private source error", str(row))

    def test_existing_workers_and_old_process_identity(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(uploads, "archive_job_active", return_value=True):
            state = Path(tmp)
            custom = state / "legacy-batch-archive"
            wait = state / "legacy-manifest-archive"
            custom.mkdir()
            wait.mkdir()
            (state / "batches").mkdir()
            write_json(state / "batches" / ("a" * 32 + ".json"), {
                "id": "a" * 32,
                "manifest": {"run": {"type": "dir"}, "run/data": {"type": "file", "size": 4000}},
            })
            write_json(custom / "progress.json", {"batch": "a" * 32, "collection": "Legacy/batch1",
                       "time": now(), "phase": "Copying to cluster-a", "source": "/home/private/source"})
            (custom / "transfer.log").write_bytes(b"\r  2,000 98% 422kB/s\r  1,999 95% 465kB/s\r")
            write_json(wait / "progress.json", {"batch": "b" * 32, "key": "Secondary/datasets/sample",
                       "time": now(), "phase": "Queued behind the Batch1 upload"})
            old = uploads.UploadReceipt(state, "c" * 32, "Project/experiment")
            old.update("preparing", process="mismatched")
            rows = {row["key"]: row for row in uploads.upload_status(state)}
            self.assertEqual(rows["Legacy/batch1"]["processedBytes"], 1999)
            self.assertEqual(rows["Legacy/batch1"]["percent"], 49)
            self.assertEqual(rows["Secondary/datasets/sample"]["waitFor"], "Batch1 upload")
            self.assertEqual(rows["Project/experiment"]["status"], "paused")
            self.assertNotIn("/home/private", str(rows))


if __name__ == "__main__":
    unittest.main()
