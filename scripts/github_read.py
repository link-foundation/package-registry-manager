"""Read GitHub API responses with bounded retries for transient errors."""
import json
import os
import re
import subprocess
import sys
import time


def trace(message):
    if os.getenv("PIPELINE_STATUS_VERBOSE") == "1":
        print(message, file=sys.stderr)


def read(path, *, pages=False):
    args = ["gh", "api", path]
    if pages:
        args.extend(["--paginate", "--slurp"])
    for attempt in range(3):
        trace(f"GET {path} (attempt {attempt + 1})")
        try:
            result = subprocess.run(args, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            result = subprocess.CompletedProcess(args, 124, "", "GitHub API read timed out")
        if result.returncode == 0:
            try:
                return json.loads(result.stdout)
            except json.JSONDecodeError:
                error = "Truncated JSON response"
        else:
            error = result.stderr.strip()
            if not re.search(r"HTTP (429|5\d\d)\b|reset|timed out|unexpected (end|EOF)", error, re.I):
                raise RuntimeError(error)
        if attempt == 2:
            raise RuntimeError(error)
        time.sleep(2**attempt)
