### Fixed

- Detect release scripts with optional Cargo dry runs, root Changesets
  publishers for npm workspaces, and continued Gradle publication commands.
- Bind npm tarball uploads to their source package and avoid spurious npm
  conflicts with VS Code extensions that have no npm publisher.
- Return an empty JavaScript release status when runs or job details are unavailable.
