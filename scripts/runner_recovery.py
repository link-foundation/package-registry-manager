"""Diagnose hosted runner shortages and request at most two failed-job reruns.

Adapted from the link-foundation Rust, JS and Python pipeline templates.
Only reads use retries. An ambiguous write must never start another attempt.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlencode


def trace(message):
    if os.getenv("PIPELINE_STATUS_VERBOSE") == "1":
        print(message, file=sys.stderr)


def read(path, *, pages=False):
    args = ["gh", "api", path]
    if pages:
        args.extend(["--paginate", "--slurp"])
    for attempt in range(3):
        trace(f"GET {path} (attempt {attempt + 1})")
        result = subprocess.run(args, capture_output=True, text=True, timeout=30)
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


def rerun(repository, run_id):
    subprocess.run(["gh", "run", "rerun", str(run_id), "--failed", "--repo", repository],
                   check=True)


def classify(repository, run_id, attempt):
    """Match the server annotation, never just a cancellation or a job name."""
    endpoint = f"repos/{repository}/actions/runs/{run_id}/attempts/{attempt}"
    pages = read(f"{endpoint}/jobs?per_page=100", pages=True)
    lost, other = [], []
    for page in pages:
        for job in page["jobs"]:
            result = job["conclusion"]
            if result in ("success", "skipped", "neutral", None):
                continue
            name = job["name"]
            unstarted = (result in ("failure", "cancelled") and job["steps"] == []
                         and job["runner_name"] in ("", None))
            aggregate = (name == "Pipeline Status" and result == "failure"
                         and [step["name"] for step in job["steps"]
                              if step["conclusion"] == "failure"] == ["Check aggregate pipeline status"])
            if unstarted or aggregate:
                check = f"repos/{repository}/check-runs/{job['id']}"
                annotations = read(f"{check}/annotations?per_page=100", pages=True)
                messages = [item["message"] for batch in annotations for item in batch]
                if unstarted and any(message.rstrip(".") ==
                                     "The job was not acquired by Runner of type hosted even after multiple attempts"
                                     for message in messages):
                    lost.append(name)
                    continue
                # A registry failure also reported by the gate must block recovery.
                if aggregate and any(message.startswith("Failing jobs: ") or
                                     "No supersede accounts for these cancellations" in message
                                     for message in messages) and not any(
                                         "Release preflight for " in message for message in messages):
                    continue
            other.append(name)
    return lost, other


def recover(repository, run):
    if run["conclusion"] != "failure":
        return
    run_id, attempt = int(run["id"]), int(run["run_attempt"])
    lost, other = classify(repository, run_id, attempt)
    if not lost or other:
        print(f"Skipping recovery. Unassigned jobs {lost!r}, other failures {other!r}")
        return
    # A late event must never restart an older release or duplicate a manual rerun.
    endpoint = f"repos/{repository}/actions"
    query = urlencode(dict(branch=run["head_branch"], event=run["event"], per_page=1))
    latest = read(f"{endpoint}/workflows/{int(run['workflow_id'])}/runs?{query}")["workflow_runs"]
    current = read(f"{endpoint}/runs/{run_id}")
    if (not latest or latest[0]["id"] != run_id or current["status"] != "completed"
            or current["run_attempt"] != attempt or current["conclusion"] != "failure"):
        print(f"Run {run_id} attempt {attempt} has been superseded.")
        return
    if attempt >= 3:
        raise RuntimeError(f"No runner for {lost!r} after {attempt} attempts. "
                           f"When capacity returns use gh run rerun {run_id} --failed --repo {repository}")
    print(f"Requesting attempt {attempt + 1} for run {run_id}. No runner acquired for {lost!r}.")
    rerun(repository, run_id)


if __name__ == "__main__":
    repo = os.environ["GITHUB_REPOSITORY"]
    if sys.argv[1:] == ["report"]:
        missing, _ = classify(repo, int(os.environ["GITHUB_RUN_ID"]),
                              int(os.environ["GITHUB_RUN_ATTEMPT"]))
        if missing:
            print(f"::notice title=Hosted runner unavailable::No code ran in {missing!r}.")
    elif sys.argv[1:] == ["rerun"]:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        recover(repo, event["workflow_run"])
    else:
        sys.exit("Expected report or rerun")
