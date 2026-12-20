"""Compare tracked template trees with the issue baseline, including nested CI files."""

import sys
import json
import difflib
import subprocess
from collections import defaultdict
from pathlib import Path
from itertools import islice

output = Path("dev/log/issues/130/pulls/131")
baseline = "9092a150918010986250eb9b430db7e1e0a4f02e"


def git(directory, *args):
    return subprocess.check_output(["git", "-C", directory, *args], text=True)


def inventory(root, revision):
    return {
        f.split("\t", 1)[1]: f.split()[2]
        for f in git(root, "ls-tree", "-r", revision).splitlines()
    }


def ci(name):
    parts = Path(name).parts
    return (
        parts[0]
        in {
            ".github",
            "scripts",
            "ci",
            ".pre-commit-config.yaml",
            ".secretlintrc.json",
            ".lycheeignore",
        }
        or parts[:2] in {("rust", "scripts"), ("js", "scripts")}
        or "ci-cd" in parts
        or parts[0] in {"eslint-rules", "eslint.config.js", "tests"}
        and "fixtures" not in parts
    )


def role(name):
    return Path(name).stem.replace("_", "-")


def readlines(path):
    with path.open(errors="replace") as stream:
        while chunk := list(islice(stream, 1500)):
            yield from chunk


base = inventory(".", baseline)
(output / "baseline-tree.txt").write_text("\n".join(sorted(base)) + "\n")
names = defaultdict(list)
for path in sorted(base):
    if ci(path):
        names[role(path)].append(path)
rows = [
    "Template\tTemplate path\tBaseline counterpart\tIdentical lines\tTemplate lines\tBaseline lines"
]
summary = []
for lang in ("rust", "js", "python"):
    root = Path(sys.argv[1]) / lang
    tree = inventory(root, "HEAD")
    (output / f"{lang}-tree.txt").write_text("\n".join(sorted(tree)) + "\n")
    by_hash = defaultdict(list)
    for path in sorted(base):
        by_hash[base[path]].append(path)
    comparison = ["Path\tBaseline at same path\tBaseline with identical content"]
    for path, digest in sorted(tree.items()):
        status = (
            "absent"
            if path not in base
            else "same"
            if digest == base[path]
            else "changed"
        )
        comparison.append(f"{path}\t{status}\t{', '.join(by_hash[digest]) or '-'}")
    (output / f"{lang}-comparison.tsv").write_text("\n".join(comparison) + "\n")
    seen = set()
    for path in sorted(tree):
        if not ci(path):
            continue
        counterpart = next(
            (
                p
                for p in (path, f"{lang}/{path}", f"rust/{path}", f"js/{path}")
                if p in base
            ),
            None,
        )
        if (
            not counterpart
            and len(names[role(path)]) == 1
            and role(path) not in {"package", "package-lock", "index", "action"}
        ):
            counterpart = names[role(path)][0]
        lines = list(readlines(root / path))
        other = (
            git(".", "show", f"{baseline}:{counterpart}").splitlines(True)
            if counterpart
            else []
        )
        if counterpart:
            seen.add(counterpart)
        matching = sum(
            block.size
            for block in difflib.SequenceMatcher(
                None, lines, other
            ).get_matching_blocks()
        )
        rows.append(
            f"{lang}\t{path}\t{counterpart or '-'}\t{matching}\t{len(lines)}\t{len(other)}"
        )
    for path in sorted(p for p in base if ci(p) and p not in seen):
        rows.append(
            f"{lang}\t-\t{path}\t0\t0\t{len(git('.', 'show', f'{baseline}:{path}').splitlines())}"
        )
    summary.append(
        dict(
            template=lang,
            commit=git(root, "rev-parse", "HEAD").strip(),
            files=len(tree),
            ci_files=sum(map(ci, tree)),
            matched_ci=len(seen),
            same_path=len(tree.keys() & base.keys()),
            identical_content=len(set(tree.values()) & set(base.values())),
        )
    )
(output / "ci-comparison.tsv").write_text("\n".join(rows) + "\n")
(output / "templates.json").write_text(json.dumps(summary, indent=2) + "\n")
