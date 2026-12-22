"""Check the issue 161 registry inventory against OSV, optionally adding pip reports."""

import json
from pathlib import Path
import re
import sys
import urllib.request

ecosystems = {
    "Rust": "crates.io",
    "JavaScript and TypeScript": "npm",
    "Python": "PyPI",
    ".NET": "NuGet",
    "JVM": "Maven",
    "Go": "Go",
    "GitHub Actions and hooks": "GitHub Actions",
    "PHP": "Packagist",
}
packages = set()
ecosystem = None
for line in Path("docs/issue-161-dependencies.md").read_text().splitlines():
    if line.startswith("## "):
        ecosystem = ecosystems.get(line[3:])
    if not ecosystem or not line.startswith("| "):
        continue
    _, name, _, versions, latest, _ = (s.strip() for s in line.split("|", 5))
    if name == "Dependency" or latest == "bundled":
        continue
    if ecosystem == "GitHub Actions":
        versions = latest
    for v in versions.split(", "):
        if v in ("—", "v0.0.0") or v.startswith("file:"):
            continue
        if v in ("*", "latest"):
            v = latest
        packages.add((ecosystem, name, re.sub(r"^[>=^v]+", "", v)))

for path in sys.argv[1:]:
    for item in json.loads(Path(path).read_text())["install"]:
        metadata = item["metadata"]
        packages.add(("PyPI", metadata["name"], metadata["version"]))

queries = [
    {"package": {"ecosystem": e, "name": n}, "version": v}
    for e, n, v in sorted(packages)
]
findings = 0
for start in range(0, len(queries), 100):
    batch = queries[start:start + 100]
    request = urllib.request.Request(
        "https://api.osv.dev/v1/querybatch",
        data=json.dumps({"queries": batch}).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request) as response:
        results = json.load(response)["results"]
    for query, result in zip(batch, results, strict=True):
        for advisory in result.get("vulns", []):
            print(query, advisory["id"])
            findings += 1
print(len(queries), "queries,", findings, "findings")
sys.exit(bool(findings))
