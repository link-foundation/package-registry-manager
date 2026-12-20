### Fixed

- Preserve the workspace Cargo.lock when crates.io setup validates a crate,
  including when Cargo updates a stale package version during the dry run.
