from __future__ import annotations

import base64
import hashlib
from pathlib import Path
import tempfile
import unittest

from minecraft_server_creator.dashboard_files import CHUNK_BYTES, DashboardFileError, SafeProfileFiles


class SafeProfileFilesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "server"
        self.root.mkdir()
        self.files = SafeProfileFiles(self.root)

    def tearDown(self):
        self.files.cleanup()
        self.temp.cleanup()

    def test_rejects_traversal_and_absolute_paths(self):
        for value in ("../outside", "/etc/passwd", "mods\\..\\escape", "a//b"):
            with self.subTest(value=value), self.assertRaises(DashboardFileError):
                self.files.list_directory(value)

    def test_list_marks_symlinks_without_following_them(self):
        outside = Path(self.temp.name) / "outside.txt"
        outside.write_text("private", encoding="utf-8")
        try:
            (self.root / "outside-link").symlink_to(outside)
        except OSError:
            self.skipTest("Symlink creation is not available")
        listed = self.files.list_directory()
        link = next(item for item in listed["entries"] if item["name"] == "outside-link")
        self.assertEqual(link["kind"], "symlink")
        self.assertFalse(link["can_download"])
        with self.assertRaises(DashboardFileError):
            self.files.read_text("outside-link")

    def test_explicit_backup_requires_unchanged_regular_file(self):
        target = self.root / "server.properties"
        target.write_text("motd=old\n", encoding="utf-8")
        original = self.files.read_text("server.properties")
        result = self.files.backup_file("server.properties", original["sha256"])
        self.assertEqual((self.root / result["backup_path"]).read_text(encoding="utf-8"), "motd=old\n")
        target.write_text("motd=changed\n", encoding="utf-8")
        with self.assertRaisesRegex(DashboardFileError, "verändert"):
            self.files.backup_file("server.properties", original["sha256"])

    def test_text_save_uses_compare_and_swap_and_keeps_a_backup(self):
        target = self.root / "server.properties"
        target.write_text("motd=old\n", encoding="utf-8")
        original = self.files.read_text("server.properties")
        saved = self.files.write_text("server.properties", "motd=new\n", original["sha256"])
        self.assertEqual(target.read_text(encoding="utf-8"), "motd=new\n")
        self.assertTrue(saved["backup_path"].startswith("backups/.mcsc-dashboard-history/"))
        self.assertEqual((self.root / saved["backup_path"]).read_text(encoding="utf-8"), "motd=old\n")
        with self.assertRaisesRegex(DashboardFileError, "verändert"):
            self.files.write_text("server.properties", "motd=lost\n", original["sha256"])

    def test_delete_is_recoverable_and_restore_rejects_conflicts(self):
        target = self.root / "mods" / "sample.jar"
        target.parent.mkdir()
        target.write_bytes(b"mod")
        record = self.files.delete("mods/sample.jar", confirmed=True)
        self.assertFalse(target.exists())
        target.write_bytes(b"new")
        with self.assertRaisesRegex(DashboardFileError, "existiert bereits"):
            self.files.restore(record["id"], confirmed=True)
        target.unlink()
        self.assertEqual(self.files.restore(record["id"], confirmed=True)["path"], "mods/sample.jar")
        self.assertEqual(target.read_bytes(), b"mod")

    def test_trash_list_is_restorable_but_internal_backup_paths_are_hidden(self):
        target = self.root / "server.properties"
        target.write_text("motd=old\n", encoding="utf-8")
        record = self.files.delete("server.properties", confirmed=True)
        listing = self.files.list_trash()
        self.assertEqual(listing["items"][0]["id"], record["id"])
        self.assertNotIn(".mcsc-dashboard-trash", [item["name"] for item in self.files.list_directory("backups")["entries"]])
        with self.assertRaises(DashboardFileError):
            self.files.list_directory("backups/.mcsc-dashboard-trash")

    def test_upload_is_chunked_and_hash_checked(self):
        payload = bytes(range(256)) * 2500
        digest = hashlib.sha256(payload).hexdigest()
        started = self.files.upload_begin("upload.bin", len(payload), digest)
        offset = 0
        while offset < len(payload):
            chunk = payload[offset:offset + CHUNK_BYTES]
            progress = self.files.upload_chunk(started["upload_id"], offset, base64.b64encode(chunk).decode("ascii"))
            offset = progress["received"]
        result = self.files.upload_finish(started["upload_id"])
        self.assertEqual(result["sha256"], digest)
        self.assertEqual((self.root / "upload.bin").read_bytes(), payload)

    def test_upload_will_not_silently_overwrite_and_preserves_original(self):
        target = self.root / "existing.txt"
        target.write_bytes(b"old")
        digest = hashlib.sha256(b"new").hexdigest()
        with self.assertRaisesRegex(DashboardFileError, "Überschreiben wurde nicht bestätigt"):
            self.files.upload_begin("existing.txt", 3, digest)
        started = self.files.upload_begin("existing.txt", 3, digest, overwrite=True)
        self.files.upload_chunk(started["upload_id"], 0, base64.b64encode(b"new").decode("ascii"))
        result = self.files.upload_finish(started["upload_id"])
        self.assertEqual(target.read_bytes(), b"new")
        self.assertEqual((self.root / result["backup_path"]).read_bytes(), b"old")

    def test_bad_upload_checksum_removes_temporary_file(self):
        started = self.files.upload_begin("bad.txt", 3, "0" * 64)
        self.files.upload_chunk(started["upload_id"], 0, base64.b64encode(b"bad").decode("ascii"))
        with self.assertRaisesRegex(DashboardFileError, "SHA-256"):
            self.files.upload_finish(started["upload_id"])
        self.assertFalse((self.root / "bad.txt").exists())
        self.assertEqual(list(self.root.glob("*.mcsc-upload-*.tmp")), [])

    def test_download_chunks_detect_mutation(self):
        payload = b"abc" * 100000
        target = self.root / "download.bin"
        target.write_bytes(payload)
        started = self.files.download_begin("download.bin")
        offset = 0
        collected = bytearray()
        while offset < started["size"]:
            chunk = self.files.download_chunk(started["download_id"], offset, CHUNK_BYTES)
            data = base64.b64decode(chunk["data"])
            collected.extend(data)
            offset += len(data)
        self.assertEqual(bytes(collected), payload)
        target.write_bytes(b"changed")
        with self.assertRaisesRegex(DashboardFileError, "verändert"):
            self.files.download_chunk(started["download_id"], 0, CHUNK_BYTES)


if __name__ == "__main__":
    unittest.main()
