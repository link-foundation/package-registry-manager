---
bump: minor
---

### Fixed
- Keep npm approvals in the background until a native prompt appears, reuse an isolated login and verify effective access and stored publisher grants.
- Limit release history reads, match package-specific OIDC failures and guard retries against superseded runs.
- Refresh npm publication, trust and version commit evidence after waiting for a release.

### Added
- Recover an intended version with `setup --recover-release VERSION` and authorize a push-only workflow with `--allow-release-push SHA`.
