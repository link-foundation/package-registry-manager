"""Resolve and audit each npm fixture in isolation without running lifecycle scripts."""

import json
from pathlib import Path
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
manifests = subprocess.check_output(
    ["git", "ls-files", "-z", "tests/fixtures/*package.json"], cwd=root
).decode().split("\0")

npm = shutil.which("npm")
if not npm:
    raise SystemExit("npm is required")

with tempfile.TemporaryDirectory() as work:
    projects = []
    # Preserve the relative file: reference from the benchmark to its library.
    for name in filter(None, manifests):
        target = Path(work) / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / name, target)
        package = json.loads(target.read_text())
        if package.get("dependencies") or package.get("devDependencies"):
            projects.append(target.parent)

    failed = []
    for project in projects:
        print(project.relative_to(work), flush=True)
        subprocess.run(
            [npm, "install", "--package-lock-only", "--ignore-scripts", "--no-fund", "--no-audit"],
            cwd=project,
            check=True,
        )
        if subprocess.run([npm, "audit"], cwd=project).returncode:
            failed.append(str(project.relative_to(work)))
    if failed:
        raise SystemExit("Failed audits in " + ", ".join(failed))
