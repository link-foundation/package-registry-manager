---
bump: patch
---

### Fixed

- npm's "Performing security verification" managed challenge is recognized as a
  human check, so the approval loop waits for it instead of letting the link
  expire and asking npm for another one.
