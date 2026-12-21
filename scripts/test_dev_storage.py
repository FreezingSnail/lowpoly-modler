import fcntl
import os
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile
from pathlib import Path

import dev_storage as storage


class StorageTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.target = self.root / "src-tauri/target"
        roots = patch.multiple(storage, ROOT=self.root, TARGET=self.target)
        roots.start()
        self.addCleanup(roots.stop)

    def write(self, name):
        file = self.target / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("sample")
        return file

    def age(self, folder):
        old = time.time() - 40 * storage.DAY
        for p in [folder, *folder.rglob("*")]:
            os.utime(p, (old, old))

    def test_modes(self):
        app = self.write("wdio/release/lowpoly-modler")
        deps = self.write("wdio/release/deps/old")
        snapshot = self.write("pre-300.5/release/old")
        live = self.write("debug/deps/current")
        evidence = self.write(self.root / "evidence/lowpoly-modler-1/file")
        storage.cleanup("dev", True, 8, 7)
        self.assertTrue(deps.exists() and snapshot.exists())
        storage.cleanup("wdio", False, 8, 7)
        self.assertFalse(deps.exists())
        self.assertTrue(app.exists() and snapshot.exists())
        storage.cleanup("dev", False, 8, 7)
        self.assertFalse(snapshot.exists())
        self.assertTrue(live.exists())
        storage.cleanup("deep", False, 8, 7)
        self.assertFalse(app.exists() or live.exists())
        self.assertTrue(evidence.exists())

    def test_budget_and_age(self):
        old = self.write("debug/deps/old")
        recent = self.write("release/deps/new")
        self.age(self.target / "debug")
        storage.cleanup("auto", False, 8, 7)
        self.assertTrue(old.exists())
        storage.cleanup("auto", False, 0.000001, 7)
        self.assertTrue(old.exists())  # daily throttle
        (self.target / ".storage-check").unlink()
        storage.cleanup("auto", False, 0.000001, 7)
        self.assertFalse(old.exists())
        self.assertTrue(recent.exists())

    def test_busy_and_symlink(self):
        file = self.write("debug/deps/data")
        link_target = self.write(self.root / "outside/data")
        (self.target / "wdio").symlink_to(link_target.parent)
        (self.target / "release").symlink_to(link_target.parent)
        with self.write("debug/.cargo-build-lock").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            storage.cleanup("deep", False, 8, 7)
        self.assertTrue(file.exists() and link_target.exists())

    def test_archive(self):
        old = self.write(self.root / "evidence/lowpoly-modler-1/log")
        new = self.write(self.root / "evidence/lowpoly-modler-2/log")
        self.age(old.parent)
        storage.archive(30, True)
        self.assertTrue(old.exists())
        storage.archive(30, False)
        self.assertTrue(new.exists())
        self.assertFalse(old.exists())
        with zipfile.ZipFile(old.parent.with_name("lowpoly-modler-1.zip")) as saved:
            self.assertEqual(saved.read("lowpoly-modler-1/log"), b"sample")


if __name__ == "__main__":
    unittest.main()
