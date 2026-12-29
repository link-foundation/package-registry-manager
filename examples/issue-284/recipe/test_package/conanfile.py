"""Exercise the same local package selected by PRM."""
from conan import ConanFile
from pathlib import Path


class Consumer(ConanFile):
    def requirements(self):
        self.requires(self.tested_reference_str)

    def test(self):
        folder = Path(self.dependencies["prm-example"].package_folder)
        assert (folder / "marker.txt").read_text() == "example"
