"""Small offline checks for the release workflow and its shell helpers."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


class ReleaseChecks(unittest.TestCase):
    def invoke(self, script, command, mock, **env):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / command
            binary.write_text("#!/bin/bash\n" + mock)
            binary.chmod(0o755)
            return subprocess.run(
                ["bash", script], cwd=ROOT, timeout=10, text=True, capture_output=True,
                env=dict(PATH=f"{directory}:/usr/local/bin:/usr/bin:/bin", **env),
            )

    def resolve(self, **env):
        return self.invoke("rust/scripts/desktop-release-resolve.sh", "gh", """
case "$1 $2" in
  "api repos/example/project/actions/runs/42/jobs?per_page=100") echo "$RELEASE" ;;
  "api repos/example/project/tags?per_page=100") echo "$DIRECT" ;;
  "release view")
    if [[ "$*" == *" --json assets "* ]]; then
      echo "$ASSETS"
      exit "${STATUS:-0}"
    fi
    echo rust_v1.2.3 ;;
  "api repos/example/project/commits/rust_v1.2.3") echo "$PARENT" ;;
  *) exit 2 ;;
esac
""", REPO="example/project", EVENT="workflow_run", WORKFLOW_RUN_HEAD_SHA="abc", **env)

    def test_only_build_matching_release(self):
        self.assertIn("should_build=false", self.resolve(PARENT="other").stdout)
        self.assertIn("should_build=true", self.resolve(PARENT="abc").stdout)
        self.assertIn("tag=rust_v1.2.2", self.resolve(DIRECT="rust_v1.2.2").stdout)
        self.assertNotEqual(self.resolve(PARENT="abc", STATUS="1").returncode, 0)
        markers = "BUILD-PROVENANCE.txt\nSHA256SUMS.txt"
        self.assertIn("should_build=false", self.resolve(PARENT="abc", ASSETS=markers).stdout)

    def test_checks_only_dispatch_cannot_publish(self):
        dispatch = dict(UPSTREAM_EVENT="workflow_dispatch", UPSTREAM_ID="42", PARENT="abc")
        self.assertIn("should_build=false", self.resolve(RELEASE="skipped", **dispatch).stdout)
        self.assertIn("should_build=true", self.resolve(RELEASE="success", **dispatch).stdout)

    def test_checkout_and_publication_conditions(self):
        workflow = (ROOT / ".github/workflows/release.yml").read_text()
        self.assertIn("- checks-only", workflow)
        self.assertNotIn("ref: main", workflow)
        self.assertIn("ref: refs/tags/rust_v${{ env.RELEASE_VERSION }}", workflow)
        desktop = (ROOT / ".github/workflows/desktop-release.yml").read_text()
        self.assertIn("branches: [main]", desktop)
        for job in ("build", "finalize"):
            condition = desktop.split(f"  {job}:\n")[1].split("    steps:")[0]
            self.assertIn("needs.resolve.result == 'success'", condition)
        self.assertIn("github.event.workflow_run.event == 'push'", desktop)
        self.assertIn("github.event.workflow_run.head_repository.full_name == github.repository", desktop)

    def test_audit_reads_only_data_from_the_release_revision(self):
        desktop = (ROOT / ".github/workflows/desktop-release.yml").read_text()
        resolver = desktop.split("  build:\n")[0]
        self.assertEqual(resolver.count("uses: actions/checkout"), 1)
        self.assertIn("contents/rust/Cargo.lock?ref=$SHA", resolver)
        self.assertLess(resolver.index("Install cargo-audit"), resolver.index("contents/rust/"))

    def test_ready_matrix_keeps_all_platforms(self):
        release = (ROOT / ".github/workflows/release.yml").read_text()
        self.assertIn("ready_for_review", release)
        self.assertEqual(release.count('["ubuntu-24.04","macos-26","windows-2025"]'), 2)
        self.assertIn("node: ['^26.14.0']", release)
        self.assertIn("os: ubuntu-24.04, node: '26.14.0'", release)
        self.assertIn("github.event.pull_request.draft", release)

    def test_cold_build_does_not_consume_the_rust_test_budget(self):
        release = (ROOT / ".github/workflows/release.yml").read_text()
        job = release.split("  test:\n")[1].split("  javascript:\n")[0]
        self.assertIn("CARGO_PROFILE_TEST_DEBUG: '0'", job)
        compile_step, suite = job.split("      - name: Run tests\n")
        command = "cargo test --manifest-path rust/Cargo.toml --all-features"
        self.assertIn(command + " --no-run", compile_step)
        self.assertIn(command + " --verbose", suite)
        self.assertIn('run-with-budget-warning.sh "$TEST_BUILD_BUDGET_SECONDS"', compile_step)
        self.assertIn('run-with-budget-warning.sh "$TEST_BUDGET_SECONDS"', suite)

    def test_both_docker_tags_require_distinct_platform_images(self):
        def image(arch, digest):
            return {"mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": "sha256:" + digest * 64,
                    "platform": {"os": "linux", "architecture": arch}}

        def manifest(*images):
            return json.dumps({"schemaVersion": 2, "manifests": images})

        amd, arm = image("amd64", "a"), image("arm64", "b")
        good = manifest(amd, arm)
        mock = """
case "$*" in
  "buildx imagetools inspect --raw demo:1.0") echo "$VERSION" ;;
  "buildx imagetools inspect --raw demo:latest") echo "$LATEST" ;;
  *) exit 2 ;;
esac
"""
        def verify(version, latest):
            return self.invoke("scripts/verify-manifest.sh", "docker", mock,
                               DOCKERHUB_IMAGE="demo", RELEASE_VERSION="1.0",
                               VERSION=version, LATEST=latest)

        result = verify(good, good)
        self.assertEqual(result.returncode, 0, result.stderr)
        attestation = {"vnd.docker.reference.type": "attestation-manifest"}
        for bad in (manifest(amd), manifest(amd, image("arm64", "a")),
                    manifest(amd, {**arm, "annotations": attestation})):
            self.assertNotEqual(verify(good, bad).returncode, 0)
            self.assertNotEqual(verify(bad, good).returncode, 0)

    def test_clippy_includes_manifest_warnings(self):
        for command, expected in [('echo clean', 0), ('echo warning: unused manifest key >&2', 1),
                                  ('exit 42', 42)]:
            result = self.invoke("rust/scripts/check-cargo-warnings.sh", "cargo", command)
            self.assertEqual(result.returncode, expected, result.stderr)


if __name__ == "__main__":
    unittest.main()
