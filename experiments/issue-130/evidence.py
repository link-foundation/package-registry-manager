"""Preserve public Actions logs with stable line numbers, stripping runner identifiers."""

import gzip
import json
import re
from itertools import islice
from pathlib import Path

output = Path("dev/log/issues/130/pulls/131")
runs = []
logs = Path("ci-logs")
for log in sorted([*logs.glob("[0-9]*.log"), *logs.glob("job-*.log")]):
    if not log.stat().st_size:
        continue
    lines = []
    with log.open() as stream:
        while chunk := list(islice(stream, 1500)):
            for line in chunk:
                line = re.sub(r"(?:\x1b|\^\[)\[[0-9;]*[a-zA-Z]", "", line)
                line = re.sub(
                    r"(?i)(worker id:|region:|runner name:|machine name:|runner group name:|authorization:|extraheader |request id:|set-cookie:|/update_jobs/[^ ]*/credentials|\b(?:token|secret|password|signature|sig)=).*",
                    r"\1[redacted]",
                    line,
                )
                line = re.sub(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", "[address]", line)
                line = re.sub(
                    r"(?i)(?:gh[pousr]_|github_pat_|npm_)[a-z0-9_]{24,}",
                    "[redacted]",
                    line,
                )
                line = re.sub(r"(https?://)[^/@\s]+@", r"\1[redacted]@", line)
                line = re.sub(
                    r"([?&])(?:X-Amz-|sv=|se=|sig=)\S+",
                    r"\1[redacted]",
                    line,
                    flags=re.I,
                )
                lines.append(line.rstrip() + "\n")

    def archive(first, last):
        compressed = gzip.compress("".join(lines[first:last]).encode(), mtime=0)
        if len(compressed) > 470000:
            mid = (first + last) // 2
            archive(first, mid)
            archive(mid, last)
            return
        (output / f"{log.stem}.{first + 1:05d}.log.gz").write_bytes(compressed)

    archive(0, len(lines))
    if log.stem.startswith("job-"):
        continue
    metadata = json.loads(log.with_suffix(".json").read_text())
    runs.append(
        dict(
            id=log.stem,
            lines=len(lines),
            **{
                k: metadata[k]
                for k in ("workflowName", "headSha", "createdAt", "conclusion")
            },
            jobs=[
                {
                    k: job[k]
                    for k in (
                        "name",
                        "conclusion",
                        "startedAt",
                        "completedAt",
                        "databaseId",
                    )
                }
                for job in metadata["jobs"]
            ],
        )
    )
(output / "runs.json").write_text(json.dumps(runs, indent=2) + "\n")
