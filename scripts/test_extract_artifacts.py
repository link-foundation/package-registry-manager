from pathlib import Path
from tempfile import TemporaryDirectory
import stat
import unittest
from zipfile import ZipFile, ZipInfo

from extract_artifacts import extract_artifacts


class Extract(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.raw = Path(directory) / "raw"
        self.raw.mkdir()
        self.out = Path(directory) / "out"

    def artifact(self, label, name):
        folder = self.raw / label
        folder.mkdir(exist_ok=True)
        with ZipFile(folder / "bundle.zip", "w") as archive:
            archive.writestr(name, label)

    def test_merge_verified_downloads(self):
        for label in ["linux", "mac"]:
            self.artifact(label, f"binary-{label}")
        extract_artifacts(self.raw, self.out, merge_multiple=True)
        self.assertEqual((self.out / "binary-mac").read_text(), "mac")
        self.assertEqual((self.out / "binary-linux").read_text(), "linux")

    def test_validate_all_members_before_writing(self):
        self.artifact("a", "binary")
        link = ZipInfo("link")
        link.external_attr = stat.S_IFLNK << 16
        for invalid in ["/absolute", "../escape", "binary", link]:
            self.artifact("b", invalid)
            with self.assertRaises(ValueError):
                extract_artifacts(self.raw, self.out, merge_multiple=True)
            self.assertFalse(self.out.exists())
