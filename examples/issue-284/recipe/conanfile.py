"""Small offline Conan 2 recipe for verifying binary revision selection."""
from conan import ConanFile
from conan.tools.files import save
import os


class Recipe(ConanFile):
    name = "prm-example"
    version = "1.0"

    def package(self):
        save(self, os.path.join(self.package_folder, "marker.txt"), "example")
