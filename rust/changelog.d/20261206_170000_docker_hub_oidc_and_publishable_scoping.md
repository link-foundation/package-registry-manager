---
bump: patch
---

### Added

- Detect Docker Hub OIDC connections from `DOCKERHUB_OIDC_CONNECTIONID` and
  `id-token: write`, report `oidc-only` or `oidc-with-token-fallback`, and
  allow `--container-path oidc` for Docker Hub. Read the image name from
  `DOCKERHUB_IMAGE`, and count build-push-action
  `outputs: ...,push=true` / `push-by-digest=true` as a push.

### Fixed

- Workflow scoping counts only publishable manifests, so a root crate published
  by a script is detected when a sibling crate sets `publish = false`.
- A crates.io OIDC step guarded by `vars.CRATES_IO_TOKEN_FALLBACK != 'true'`
  is recognized as OIDC with token fallback instead of token-only, matching the
  JavaScript implementation.
