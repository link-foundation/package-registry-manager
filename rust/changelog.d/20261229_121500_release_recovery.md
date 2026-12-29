### Fixed

- Discover GitHub repositories in linked worktrees and submodules without exposing remote credentials.
- Inspect shared NuGet preflights, select exact publisher scopes and distinguish login, verification and push evidence.
- Retry transient GitHub reads within a bounded budget and retain the monitored release after an interruption.
