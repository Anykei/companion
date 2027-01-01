import hashlib
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from scripts import integrate_atelier
from scripts.atelier_archive import LFS_POINTER_PREFIX


FRAME = "storm/full/frame.png"


class AtelierImportBaselineTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.repo = Path(temporary.name)
        self.enterContext(patch.object(integrate_atelier, "ROOT", self.repo))
        self.git("init", "--quiet")

    def git(self, *args):
        return integrate_atelier.git(*args)

    def commit(self, path, data):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(data)
        self.git("add", "--", path)
        self.git("-c", "user.name=Atelier Tests", "-c", "user.email=atelier@example.invalid",
                 "commit", "--quiet", "-m", "Atelier fixture")
        return self.git("rev-parse", "HEAD").decode("ascii").strip()

    def fixture_zip(self):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            archive.writestr("catalogs.json", "{}")
            archive.writestr(FRAME, "archived PNG")
        return stream.getvalue()

    def test_reads_legacy_git_blobs_and_archived_files(self):
        frame_path = integrate_atelier.PACK_ROOT + FRAME
        legacy = self.commit(frame_path, b"legacy PNG")
        with integrate_atelier.base_reader(legacy) as baseline:
            self.assertEqual(baseline(frame_path), b"legacy PNG")
            self.assertIsNone(baseline(integrate_atelier.HANDOFFS))

        updated = self.commit(integrate_atelier.ARCHIVE_PATH, self.fixture_zip())
        with integrate_atelier.base_reader(updated) as baseline:
            self.assertEqual(baseline(frame_path), b"archived PNG")
            self.assertEqual(baseline(integrate_atelier.INDEX), b"{}")
            self.assertIsNone(baseline(integrate_atelier.HANDOFFS))

    def test_lfs_pointer_is_hydrated_once_and_verified(self):
        payload = self.fixture_zip()
        digest = hashlib.sha256(payload).hexdigest()
        pointer = LFS_POINTER_PREFIX + f"\noid sha256:{digest}\nsize {len(payload)}\n".encode()
        revision = self.commit(integrate_atelier.ARCHIVE_PATH, pointer)
        real_run = subprocess.run
        smudges = []

        def fake_lfs(content):
            def run(args, **options):
                if args[3:5] == ["lfs", "smudge"]:
                    smudges.append(options["input"])
                    options["stdout"].write(content)
                    return subprocess.CompletedProcess(args, 0)
                return real_run(args, **options)

            return patch.object(integrate_atelier.subprocess, "run", run)

        with fake_lfs(payload), integrate_atelier.base_reader(revision) as baseline:
            self.assertEqual(baseline(integrate_atelier.INDEX), b"{}")
            self.assertEqual(baseline(integrate_atelier.PACK_ROOT + FRAME), b"archived PNG")
        self.assertEqual(smudges, [pointer])

        with fake_lfs(payload[:-1]), self.assertRaisesRegex(ValueError, "git lfs fetch"):
            with integrate_atelier.base_reader(revision):
                self.fail("An incomplete LFS ZIP was accepted")
        with fake_lfs(payload[:-1] + b"\x01"), self.assertRaisesRegex(ValueError, "SHA-256"):
            with integrate_atelier.base_reader(revision):
                self.fail("A corrupted LFS ZIP was accepted")


if __name__ == "__main__":
    unittest.main()
