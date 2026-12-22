"""Generate the #163 comparison from Git objects, independent of ignored files.

Run at the repo root with the three reference clones as rust/, js/, python/
under the first argument and an optional PR code revision as the second.
"""
import gzip
from pathlib import Path
import re
from subprocess import check_output, run
import sys


BASE = "cb0c7c5fb5f3dc2c90134ed8471681e64701cd38"
TEMPLATES = {
    "rust": "73cf342af3746784fd4605865765c9b97d1e9574",
    "js": "72a3856ce59b7c71ffcc7a791da47fc5e707deaa",
    "python": "d22a817e26884b15314a2244057d44caa358c09f",
}
OUT = Path("dev/log/issues/163/pulls/164")


def tree(directory, revision):
    listing = check_output(["git", "ls-tree", "-r", revision], cwd=directory, text=True)
    return {path: meta.split()[2] for meta, path in
            (line.split("\t", 1) for line in listing.splitlines())}


def write(name, rows):
    text = "".join("\t".join(row) + "\n" for row in rows)
    (OUT / name).write_bytes(gzip.compress(text.encode(), mtime=0))


def pipeline(path):
    return bool(re.match(
        r"^(?:\.github/|(?:rust/|js/)?scripts/|\.pre-commit|\.secretlint|\.lychee|lychee\.toml|"
        r"\.cargo/|\.husky/|\.githooks/|\.changeset/|Dockerfile|Makefile|"
        r"(?:rust/|js/)?(?:Cargo\.(?:toml|lock)|package(?:-lock)?\.json|pyproject.toml|uv.lock)$)",
        path))


def key(path):
    path = re.sub(r"^(rust|js)/", "", path)
    path = path.replace(".github/scripts/", "scripts/").replace("_", "-")
    path = re.sub(r"\.(mjs|py|rs|sh)$", "", path)
    aliases = {
        "rerun-unacquired": "runner-recovery", "unacquired-jobs": "runner-recovery",
        "rerun-infrastructure-failures": "runner-recovery",
        "github-cli": "github-read", "github-cli-retry": "github-read",
        "check-dependabot-health": "dependabot-health",
        "npm-audit-report": "npm-audit", "check-file-line-limits": "check-file-size",
        "pr-comparison": "compare-base", "check-changesets": "check-changelog-fragment",
        "check-version": "check-version-modification",
        "audit-npm-locks": "npm-audit", "dependency-audit": "security",
        "npm-lock-audit": "security", "dependabot-health.yml": "dependencies.yml",
    }
    for old, new in aliases.items():
        path = re.sub("/" + old + r"(?=\.yml$|$)", "/" + new, path)
    return path


def main():
    directory = Path(sys.argv[1])
    revision = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
    trees = {"main": tree(".", BASE), "pr": tree(".", revision)}
    # Avoid indexing this generated evidence or the program that generates it.
    trees["pr"] = {path: blob for path, blob in trees["pr"].items()
                   if not path.startswith((str(OUT) + "/", "experiments/issue-163/"))}
    for lang, sha in TEMPLATES.items():
        trees[lang] = tree(directory / lang, sha)
    paths = sorted(set().union(*trees.values()))
    write("trees.tsv.gz", [["path", *trees]] + [
        [path, *(files.get(path, "-") for files in trees.values())] for path in paths
    ])
    sources = {key(path): path for path in trees["pr"] if pipeline(path)}
    rows = [["tree", "path", "counterpart", "comparison", "added", "removed"]]
    compared = set()
    for lang in TEMPLATES:
        for path, digest in trees[lang].items():
            if not pipeline(path):
                continue
            target = sources.get(key(path))
            if not target:
                rows.append([lang, path, "-", "template-only", "-", "-"])
                continue
            compared.add(target)
            same = digest == trees["pr"][target]
            if same:
                counts = ["0", "0"]
            else:
                # Diff the exact object bytes, including files moved to language subtrees.
                source = check_output(["git", "cat-file", "blob", digest], cwd=directory / lang)
                local = check_output(["git", "hash-object", target], text=True).strip()
                if local != trees["pr"][target]:
                    raise RuntimeError(f"Check out revision {revision} for {target}")
                diff = run(["git", "diff", "--no-index", "--numstat", "-", target],
                           input=source, capture_output=True)
                if diff.returncode != 1:
                    raise RuntimeError(diff.stderr.decode() or f"Could not compare {target}")
                counts = diff.stdout.decode().split("\t")[:2]
            rows.append([lang, path, target, "identical" if same else "diff", *counts])
    for path in sorted(set(sources.values()) - compared):
        rows.append(["pr", path, "-", "local-only", "-", "-"])
    write("pipelines.tsv.gz", rows)
    print({name: len(files) for name, files in trees.items()}, len(paths), len(rows) - 1)


if __name__ == "__main__":
    main()
