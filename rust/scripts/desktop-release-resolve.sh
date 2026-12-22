#!/usr/bin/env bash
# Resolve the release built by the optional desktop workflow. The normal
# auto-release path tags a child release commit, not workflow_run.head_sha.
set -euo pipefail

EVENT="${EVENT:-}"
REPO="${REPO:?REPO is required}"
TAG="${INPUT_TAG:-${RELEASE_TAG:-}}"
HEAD_SHA="${WORKFLOW_RUN_HEAD_SHA:-}"
SHOULD_BUILD=true

if [ "$EVENT" = workflow_run ]; then
  : "${HEAD_SHA:?WORKFLOW_RUN_HEAD_SHA is required}"
  if [ "${UPSTREAM_EVENT:-}" = workflow_dispatch ]; then
    # Checks-only and changelog dispatches must never publish an existing tag.
    released="$(gh api "repos/$REPO/actions/runs/${UPSTREAM_ID:?}/jobs?per_page=100" --paginate \
      --jq '.jobs[] | select(.name == "Instant Release") | .conclusion')"
    if [ "$released" != success ]; then
      echo "::notice::Skipping desktop publication because no instant release succeeded."
      echo "should_build=false" >> "${GITHUB_OUTPUT:-/dev/stdout}"
      exit 0
    fi
  fi
  # Read all pages before filtering so a transport error cannot look like a
  # missing tag. Accept legacy single-language tags and the monorepo prefix.
  tags="$(gh api "repos/$REPO/tags?per_page=100" --paginate \
    --jq ".[] | select(.commit.sha == \"$HEAD_SHA\") | .name")"
  TAG="$(awk '/^(rust_v|v)?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/ {print; exit}' <<<"$tags")"
  if [ -z "$TAG" ]; then
    TAG="$(gh release view --repo "$REPO" --json tagName --jq .tagName)"
    parent="$(gh api "repos/$REPO/commits/$TAG" --jq '.parents[0].sha')"
    if [ "$parent" != "$HEAD_SHA" ]; then
      echo "::notice::Skipping $TAG because its release parent $parent differs from CI head $HEAD_SHA."
      SHOULD_BUILD=false
    fi
  fi
else
  if [ -z "$TAG" ]; then
    TAG="$(gh release view --repo "$REPO" --json tagName --jq .tagName)"
  fi
  gh release view "$TAG" --repo "$REPO" --json tagName >/dev/null
fi

# BUILD-PROVENANCE.txt is uploaded last and is the completion marker. A failed
# or partial matrix has no marker, so a rerun self-heals instead of silently
# accepting a release that contains only some desktop assets.
if [ "$EVENT" = workflow_run ] && [ "$SHOULD_BUILD" = true ]; then
  assets="$(gh release view "$TAG" --repo "$REPO" --json assets \
    --jq '.assets[].name')"
  if grep -Fxq BUILD-PROVENANCE.txt <<<"$assets" && grep -Fxq SHA256SUMS.txt <<<"$assets"; then
    SHOULD_BUILD=false
  fi
fi

{
  echo "tag=$TAG"
  echo "should_build=$SHOULD_BUILD"
} >> "${GITHUB_OUTPUT:-/dev/stdout}"
