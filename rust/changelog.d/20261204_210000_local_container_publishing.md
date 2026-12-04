---
bump: minor
---

### Added

- Publish detected Docker Hub images locally using Docker credentials, explicit
  tag/context options, optional latest aliases, and remote digest verification.
- Record reusable browser fallback flows when Docker access or consent is absent.
  Prefer job-scoped GitHub Actions authentication for GHCR and retain the legacy
  container setup walkthroughs with `--manual` in both CLIs.

### Changed

- Refresh Browser Commander and Command Stream requirements and lockfiles to
  satisfy the upstream dependency gate.
