---
bump: patch
---

### Fixed

- npm's "Performing security verification" managed challenge is recognized as a
  human check, so the approval loop waits for it instead of letting the link
  expire. If the link still ends while the check is up, setup stops and asks to
  finish the check and re-run instead of requesting another link from the
  challenged profile.
