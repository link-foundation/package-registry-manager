"""Check release file lists against the source tree before publishing."""
import argparse
import json
from pathlib import Path
import subprocess


ROOT = Path(__file__).resolve().parents[1]


def package_files(package):
    if package == "rust":
        listing = subprocess.check_output(
            ["cargo", "package", "--locked", "--list", "--allow-dirty"],
            cwd=ROOT / package, text=True,
        )
        return set(listing.splitlines())

    report = json.loads(subprocess.check_output(
        ["npm", "pack", "--dry-run", "--json"], cwd=ROOT / package,
    ))
    # npm 12 keys the report by package name. Earlier versions return an array.
    [entry] = report.values() if isinstance(report, dict) else report
    return {item["path"] for item in entry["files"]}


def check(package):
    sources = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "src"], cwd=ROOT / package, text=True,
    ).split("\0")
    expected = set(filter(None, sources))
    if not expected:
        raise ValueError(f"No tracked sources found under {package}/src")
    missing = expected - package_files(package)
    if missing:
        raise ValueError(f"{package} package omits tracked sources: {', '.join(sorted(missing))}")
    print(f"{package} package contains all {len(expected)} tracked source files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", choices=["rust", "js"])
    check(parser.parse_args().package)
