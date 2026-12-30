"""Offline regression for main run 51142313525 and lookalike failures."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import runner_recovery as recovery


class Recovery(unittest.TestCase):
    def setUp(self):
        self.run = dict(id=51142313525, run_attempt=1, workflow_id=7,
                        head_branch="main", event="push", status="completed",
                        conclusion="failure")
        self.jobs = [
            dict(id=i, name=name, conclusion="cancelled", steps=[], runner_name="")
            for i, name in enumerate(["Node 24", "Node 26", "Rust"])
        ]
        self.jobs.append(dict(id=3, name="Pipeline Status", conclusion="failure",
                              runner_name="hosted", steps=[dict(
                                  name="Check aggregate pipeline status", conclusion="failure")]))
        message = "The job was not acquired by Runner of type hosted even after multiple attempts"
        self.annotations = {i: [dict(message=message)] for i in range(3)}
        self.annotations[3] = [dict(message="Failing jobs: test, javascript")]
        self.post = self.enterContext(patch.object(recovery, "rerun"))
        self.latest = self.run["id"]
        self.current = self.run.copy()

    def api(self, path, *, pages=False):
        if "/jobs?" in path:
            self.assertTrue(pages)
            return [dict(jobs=self.jobs[:2]), dict(jobs=self.jobs[2:])]
        if "/annotations?" in path:
            self.assertTrue(pages)
            return [[], self.annotations[int(path.split("/")[-2])]]
        if "/workflows/" in path:
            self.assertIn("event=push", path)
            self.assertIn("branch=main", path)
            return dict(workflow_runs=[dict(id=self.latest)])
        return self.current

    def recover(self):
        with patch.object(recovery, "read", self.api):
            recovery.recover("owner/repo", self.run)

    def test_only_confirmed_acquisition_failures(self):
        for mutation in [dict(steps=[{}]), dict(runner_name="hosted"),
                         dict(conclusion="timed_out"), dict(conclusion="action_required")]:
            with patch.dict(self.jobs[0], mutation):
                self.recover()
        for job in [0, 3]:
            with patch.dict(self.annotations, {job: [dict(message="cancelled by user")]}):
                self.recover()
        with patch.dict(self.jobs[-1]["steps"][0], name="Checkout"):
            self.recover()
        self.post.assert_not_called()
        self.recover()
        self.post.assert_called_once_with("owner/repo", 51142313525)

    def test_stale_cancelled_and_exhausted_runs(self):
        self.latest += 1
        self.recover()
        self.latest -= 1
        with patch.dict(self.current, run_attempt=2):
            self.recover()
        with patch.dict(self.run, conclusion="cancelled"):
            self.recover()
        self.current["run_attempt"] = self.run["run_attempt"] = 3
        with self.assertRaisesRegex(RuntimeError, "gh run rerun"):
            self.recover()
        self.post.assert_not_called()

    def test_every_workflow_is_pinned_and_observed_except_recovery_itself(self):
        workflows = Path(__file__).resolve().parents[1] / ".github/workflows"
        observer = workflows / "runner-recovery.yml"
        names = observer.read_text().split("workflows:\n")[1].split("types:")[0]
        self.assertNotIn("Runner recovery", names)
        for path in workflows.glob("*.yml"):
            text = path.read_text()
            self.assertNotRegex(text, r"(ubuntu|windows|macos)-latest")
            if path != observer:
                self.assertIn("- " + text.splitlines()[0].removeprefix("name: "), names)
        release = (workflows / "release.yml").read_text()
        self.assertIn("default: patch", release.split("bump_type:")[1].split("options:")[0])

    def test_automatic_macos_recovery_uses_an_independent_runner_pool(self):
        release = (Path(__file__).resolve().parents[1] / ".github/workflows/release.yml").read_text()
        for job in ("test", "javascript"):
            config = release.split(f"  {job}:\n")[1].split("    steps:")[0]
            self.assertIn(
                "runs-on: ${{ matrix.os == 'macos-26' && github.run_attempt > 1 && "
                "github.triggering_actor == 'github-actions[bot]' && 'macos-26-intel' || matrix.os }}",
                config,
            )

    def test_retry_only_transient_reads(self):
        with patch("subprocess.run") as command, patch("time.sleep"):
            command.return_value.returncode = 0
            command.return_value.stdout = json.dumps({"ok": True})
            self.assertTrue(recovery.read("repos/example")["ok"])
            command.return_value.returncode = 1
            command.return_value.stderr = "HTTP 503"
            with self.assertRaises(RuntimeError):
                recovery.read("repos/example")
            self.assertEqual(command.call_count, 4)
            command.return_value.stderr = "HTTP 403"
            with self.assertRaises(RuntimeError):
                recovery.read("repos/example")
            self.assertEqual(command.call_count, 5)


if __name__ == "__main__":
    unittest.main()
