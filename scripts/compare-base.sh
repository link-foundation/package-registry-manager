#!/usr/bin/env bash
# The first parent of GitHub's PR merge is the base. On push include changes
# from earlier red runs, even if the latest push only touched documentation.
set -euo pipefail
base=
if [[ "$GITHUB_EVENT_NAME" == pull_request ]]; then
  base=$(git rev-parse --verify HEAD^1)
elif [[ "$GITHUB_EVENT_NAME" == push ]]; then
  runs=$(mktemp)
  trap 'rm -f "$runs"' EXIT
  if gh api --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/release.yml/runs?branch=main&event=push&status=success&per_page=100" \
      --jq '.workflow_runs[].head_sha' > "$runs"; then
    # Pick the closest green revision on the main line, independent of rerun order.
    base=$(git rev-list --first-parent HEAD | awk 'NR==FNR {green[$1]=1; next} !found && FNR>1 && ($1 in green) {print; found=1}' "$runs" -)
  fi
fi
echo "Comparing against ${base:-the full tree}"
echo "compare-base=$base" >> "$GITHUB_OUTPUT"
