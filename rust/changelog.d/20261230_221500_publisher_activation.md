---
bump: patch
---

### Fixed

- Separate NuGet and crates.io workflow gates, job identities and exchange evidence from registry publication in both CLIs.
- Scope registry probes and Pages changes to the selected packages, recognize npm first-publication preflights and distinguish recent npm trust receipts from live settings.
