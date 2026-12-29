# CI/CD Template Alignment

This repository is intentionally polyglot: repository policy stays at the
root, while every publishable package owns its manifest, lockfile, source,
tests, documentation, changelog, and release helpers under its language
directory.

The full tracked trees were compared against these upstream snapshots:

- [`rust-ai-driven-development-pipeline-template` at `fd2360a`](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/tree/fd2360a303c49fbc7d665995f39765dbeede90eb)
- [`js-ai-driven-development-pipeline-template` at `454b633`](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/tree/454b633e495d842b9911106d26b712f3a43e50f6)
- [`python-ai-driven-development-pipeline-template` at `d22a817`](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/tree/d22a817e26884b15314a2244057d44caa358c09f)
- [`command-stream` at `be6773b`](https://github.com/link-foundation/command-stream/tree/be6773b), the current Rust/JavaScript monorepo precedent

## Release audit for issue #270

The recursive Git trees contained 456 Rust, 657 JavaScript and 387 Python
entries. The comparison covered every file under `.github/` and `scripts/`
plus the pre-commit configuration where present (95, 108 and 63 files
respectively). Compare shared helpers at the root and package-specific
helpers under `rust/scripts/` and `js/scripts/`. The JavaScript template's
status-gate checker accounted for all 35 jobs feeding the seven final gates.

| Area | Evidence from the reported runs | Result |
| --- | --- | --- |
| Release | `52396578631` lines 18369–18381, 24710–24715 and 25007–25015 | Seven files exceeded the warning threshold. The checkout built, but Cargo omitted `src/provider-outcome.js` from 0.33.2. The upload failed and blocked npm. |
| Link and security evidence | `52396578552`, `52396578489` | Both passed. Regression tests now cover truncated Lychee autolinks and positive npm vulnerability counts with no advisory evidence. |
| Workflow lint and dependency updates | `52132395462`, `52396578555`, `52306277247` | Workflow lint, upstream checks and the Dependabot update passed. The Dependabot runner's certificate-store message came from its managed environment. |
| Follow-up jobs | `52401899251`, `52401871215` | Recovery and desktop checks passed. Neither establishes that a registry upload succeeded. |

The release gate now compares tracked sources with both package file lists,
checks the actual crate archive and compiles it before versioning. Cargo
also verifies the staged version before publication. Keeping a single Rust
changelog fragment synchronizes the JavaScript version. Python helpers
ship inside the Rust package and have no independent PyPI release.

The Docker check uses the Rust template's manifest validation for both
the version and `latest`. The link checks share a parser that preserves
delimited URLs, following the JavaScript and Python templates. For the
original comparison see the [earlier audit](../../dev/log/issues/130/pulls/131/README.md).

## Adopted and adapted practices

| Template area | This repository | Decision |
| --- | --- | --- |
| Package layout | `rust/`, `js/` | Adopted from the multi-language precedent; there is no root package manifest. |
| Reproducible installs | `rust/Cargo.lock`, `js/package-lock.json` | Adopted; CI uses both committed lockfiles and lock-derived cache keys. |
| Package documentation | Per-package README, LICENSE, and CHANGELOG | Adopted; root documentation describes the combined product. |
| Rust quality gates | rustfmt, Clippy, rustdoc warnings, unit/integration/doc tests, script tests, crate-size guard | Adopted from the Rust template and made manifest-path aware. |
| JavaScript quality gates | syntax check, ESLint, Prettier, jscpd, Node tests, audit, and dry-run package inspection | Adopted from the JavaScript template with configuration scoped to `js/`. |
| Runtime matrix | Rust on Linux/macOS/Windows; Node 26.14.0 on Linux and 26 across Linux/macOS/Windows | Install and test on the same runtime with strict engine checks. Bun and Deno are not claimed because Playwright and the package's Node CLI are the supported execution contract. |
| Fresh-merge validation | `scripts/simulate-fresh-merge.sh` | Adopted once at repository scope and checks both manifests. |
| Supply-chain checks | pinned third-party actions, CodeQL, dependency review, cargo-audit, npm audit, secretlint, actionlint, and zizmor | Adopted at repository scope so one policy covers both packages. |
| Timeouts and concurrency | step budgets, job backstops, matrix-specific cancellation groups, non-cancellable writers | Adopted; write jobs share one serialization group. |
| Release metadata | `rust/changelog.d/` and synchronized package versions | Adapted to one product release train rather than two competing version sources. |
| Registry publication | crates.io and npm publication with availability verification | Adapted to trusted publishing (OIDC) first, with the `CARGO_REGISTRY_TOKEN` / `CARGO_TOKEN` and `NPM_TOKEN` secrets read only by the publish steps as a fallback when the OIDC exchange fails. crates.io uses the hash-pinned `rust-lang/crates-io-auth-action`; npm removes deprecated auth configuration and verifies npm's OIDC-compatible minimum version. A crate or package that does not exist yet is skipped with a bootstrap warning (`package-registry-manager setup --registry crates-io\|npm --execute`), without blocking the other registries. A required registration missing at release time fails the final main status. |
| GitHub Pages and desktop artifacts | Root workflows, Rust output under `rust/target/` | Adapted because these are repository products rather than npm-package files. |

## Deliberately not copied

Template demonstration applications, historical case-study data, generated
screenshots, benchmark corpora, and template-renaming utilities are not product
source and therefore are not copied. Browser, desktop, and mobile example
matrices from the JavaScript template are also not enabled: this package is a
Node CLI, and claiming unsupported runtimes would turn a template checklist
into a false compatibility promise.

The repository keeps one root workflow suite instead of duplicating a complete
workflow directory under each package. This follows `command-stream`: shared
security and policy gates run once, while commands and cache paths explicitly
select `rust/` or `js/`.
