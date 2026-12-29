"""Check the release archives against tracked runtime sources before publishing."""
import argparse
import json
from pathlib import Path
import subprocess
import tarfile


ROOT = Path(__file__).resolve().parents[1]
# Same compressed-size budget as the JavaScript pipeline template.
MAX_TARBALL_BYTES = 157 * 1024 * 1024


def crate_files(archive, prefix):
    return {member.name.removeprefix(prefix + "/") for member in archive
            if member.isfile() and member.name.startswith(prefix + "/")}


def npm_files(report):
    # npm 12 keys the report by package name. Earlier versions return an array.
    [entry] = report.values() if isinstance(report, dict) else report
    size = entry.get("size")
    files = entry.get("files")
    if (type(size) is not int or size <= 0 or not isinstance(files, list) or not files
            or any(not isinstance(item.get("path"), str) or type(item.get("size")) is not int
                   or item["size"] < 0 for item in files)):
        raise ValueError("Missing or malformed npm pack size or file evidence")
    if size > MAX_TARBALL_BYTES:
        largest = sorted(files, key=lambda item: item["size"], reverse=True)[:10]
        raise ValueError(f"npm tarball exceeds {MAX_TARBALL_BYTES} bytes ({size}). "
                         f"Largest files: {largest!r}")
    print(f"npm tarball is {size} compressed bytes")
    return {item["path"] for item in files}


def package_files(package, archive):
    root = ROOT / package
    if package == "js":
        report = subprocess.check_output(
            ["npm", "pack", "--dry-run", "--ignore-scripts", "--json"], cwd=root,
        )
        return npm_files(json.loads(report))
    if archive:
        metadata = json.loads(subprocess.check_output(
            ["cargo", "metadata", "--offline", "--no-deps", "--format-version", "1"], cwd=root,
        ))
        manifest = next(p for p in metadata["packages"]
                        if Path(p["manifest_path"]) == root / "Cargo.toml")
        prefix = f"{manifest['name']}-{manifest['version']}"
        with tarfile.open(Path(metadata["target_directory"]) / "package" / f"{prefix}.crate") as crate:
            return crate_files(crate, prefix)
    listing = subprocess.check_output(
        ["cargo", "package", "--locked", "--list", "--allow-dirty"], cwd=root, text=True,
    )
    return set(listing.splitlines())


def check(package, files):
    sources = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "src"], cwd=ROOT / package, text=True,
    ).split("\0")
    expected = set(filter(None, sources))
    if not expected:
        raise ValueError(f"No tracked sources found under {package}/src")
    missing = expected - files
    if missing:
        raise ValueError(f"{package} package omits tracked sources: {', '.join(sorted(missing))}")
    print(f"{package} package contains all {len(expected)} tracked source files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", choices=["rust", "js"])
    parser.add_argument("--archive", action="store_true", help="Read the built .crate file")
    args = parser.parse_args()
    check(args.package, package_files(args.package, args.archive))
