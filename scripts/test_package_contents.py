"""Offline regressions for the checks that precede release writes."""
import io
import tarfile
import unittest
from unittest.mock import patch

import check_package_contents as packages


class PackageChecks(unittest.TestCase):
    def test_archive_must_contain_embedded_sources(self):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz") as archive:
            archive.addfile(tarfile.TarInfo("demo-1/src/setup/credential_session.rs"))
        data.seek(0)
        with tarfile.open(fileobj=data) as archive:
            files = packages.crate_files(archive, "demo-1")
        with patch.object(packages.subprocess, "check_output",
                          return_value="src/setup/credential_session.rs\0src/provider-outcome.js\0"):
            with self.assertRaisesRegex(ValueError, "src/provider-outcome.js"):
                packages.check("rust", files)
            packages.check("rust", files | {"src/provider-outcome.js"})

    def test_npm_pack_formats_and_size(self):
        entry = {"size": 120, "files": [{"path": "src/cli.mjs", "size": 200}]}
        for report in ([entry], {"demo": entry}):
            self.assertEqual(packages.npm_files(report), {"src/cli.mjs"})
        for size in (0, None, "123", True, packages.MAX_TARBALL_BYTES + 1):
            with self.subTest(size=size), self.assertRaises(ValueError):
                packages.npm_files([{**entry, "size": size}])

    def test_release_paths_require_packaged_build(self):
        workflow = (packages.ROOT / ".github/workflows/release.yml").read_text()
        build = workflow.split("\n  build:\n")[1].split("\n  auto-release:")[0]
        self.assertIn("check-crate-size.rs --verify", build)
        self.assertIn("check_package_contents.py rust --archive", build)
        for name in ("auto-release", "manual-release"):
            job = workflow.split(f"\n  {name}:\n")[1].split("    steps:")[0]
            self.assertIn("needs.build.result == 'success'", job)
            self.assertIn("needs.javascript.result == 'success'", job)
