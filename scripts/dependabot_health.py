"""Detect stuck updates even when Dependabot exits successfully.

Thresholds follow link-foundation/python-ai-driven-development-pipeline-template.
"""
from datetime import datetime, timedelta, timezone
import os
import sys

from github_read import read


def stuck(pages, now):
    if not pages or not all(isinstance(page, list) for page in pages):
        raise ValueError("Invalid pull request response")
    for page in pages:
        for pr in page:
            if pr["user"]["login"] != "dependabot[bot]":
                continue
            created = datetime.fromisoformat(pr["created_at"].replace("Z", "+00:00"))
            banners = (pr["body"] or "").count("Dependabot is rebasing this PR")
            age = now - created
            if age > timedelta(days=14) or banners > 2:
                yield f"PR #{int(pr['number'])} open {age.days} days with {banners} rebase banners"


if __name__ == "__main__":
    repository = os.environ["GITHUB_REPOSITORY"]
    pulls = read(f"repos/{repository}/pulls?state=open&per_page=100", pages=True)
    findings = list(stuck(pulls, datetime.now(timezone.utc)))
    for item in findings:
        print(f"::error::{item}. Review the update or ask Dependabot to recreate it.")
    sys.exit(bool(findings))
