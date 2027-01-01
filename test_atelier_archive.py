import os
from pathlib import Path
import tempfile
import unittest
import zipfile

from scripts.atelier_archive import pack, restore


class AtelierArchiveTests(unittest.TestCase):
    def test_round_trip_is_repeatable_and_keeps_local_edits(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "source"
            source.mkdir()
            catalog = source / "catalogs.json"
            catalog.write_bytes(b"{}")
            (source / "look").mkdir()
            (source / "look" / "frame.png").write_bytes(b"sample asset")
            (source / "look" / "README.md").write_bytes(b"artist guide")
            (source / ".local-marker").write_bytes(b"local only")
            archive = root / "assets.zip"
            pack(source, archive)
            original = archive.read_bytes()
            original_mtime = archive.stat().st_mtime_ns
            os.utime(catalog, (1_500_000_000, 1_500_000_000))
            pack(source, archive)
            self.assertEqual(archive.read_bytes(), original)
            self.assertEqual(archive.stat().st_mtime_ns, original_mtime)

            destination = root / "packs"
            restore(destination, archive)
            frame = destination / "look" / "frame.png"
            self.assertEqual(frame.read_bytes(), b"sample asset")
            self.assertEqual((destination / "look" / "README.md").read_bytes(), b"artist guide")
            self.assertFalse((destination / ".local-marker").exists())
            frame.write_bytes(b"artist update")
            restore(destination, archive)
            self.assertEqual(frame.read_bytes(), b"artist update")

    def test_rejects_nonportable_paths_and_leaves_no_partial_pack(self):
        for invalid in ("../outside.png", "look/AUX.png", "LOOK/frame.png"):
            with self.subTest(path=invalid), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                archive = root / "assets.zip"
                with zipfile.ZipFile(archive, "w") as output:
                    output.writestr("catalogs.json", "{}")
                    output.writestr("look/frame.png", "asset")
                    output.writestr(invalid, "invalid asset")
                destination = root / "packs"
                with self.assertRaises(ValueError):
                    restore(destination, archive)
                self.assertFalse(destination.exists())
                self.assertFalse((root / "outside.png").exists())

    def test_unhydrated_pointer_and_existing_partial_pack(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "assets.zip"
            archive.write_bytes(b"version https://git-lfs.github.com/spec/v1\n")
            destination = root / "packs"
            with self.assertRaisesRegex(ValueError, "git lfs pull"):
                restore(destination, archive)
            self.assertFalse(destination.exists())

            destination.mkdir()
            local = destination / "draft.png"
            local.write_bytes(b"draft")
            with self.assertRaisesRegex(ValueError, "no catalogs.json"):
                restore(destination, archive)
            self.assertEqual(local.read_bytes(), b"draft")


if __name__ == "__main__":
    unittest.main()
