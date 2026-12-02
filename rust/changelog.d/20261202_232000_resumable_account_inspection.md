### Added

- Resume account inspection from completed repository checkpoints with
  `--scan-checkpoint`. Show progress, rate-limit waits, and skipped archives.
- Drive npm approval in the explicitly selected Chromium browser on macOS and
  pause browser interactions while the console is locked.

### Fixed

- Retry unreadable GitHub trees and index truncated trees with a shallow partial
  fetch. Keep discovered packages and report incomplete repository reads.
