---
bump: minor
---

### Added
- Check publisher readiness independently of version visibility with `status --require-ready`. Report workflow intent, live publisher settings and release evidence separately.

### Fixed
- Match package-specific release workflows, registry owners and npm grants. Reuse registry tabs during publisher checks and avoid network access in offline status.
