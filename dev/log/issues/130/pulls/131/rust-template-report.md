The Rust template at `73cf342af3746784fd4605865765c9b97d1e9574` still uses chrono in the embedded Cargo manifests of `scripts/collect-changelog.rs`, `scripts/create-changelog-fragment.rs` and `scripts/version-and-commit.rs`. Auditing only the project lock misses these dependencies. [RUSTSEC-2026-0543](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) covers every chrono version.

### Reproduce

Run `git grep -n 'chrono' -- scripts/*.rs`. To audit one embedded dependency independently, run the following in a disposable directory with cargo-audit installed.

```sh
cargo init --bin --name release_probe .
cargo add chrono@0.4.45
cargo audit --deny warnings
```

The audit reports chrono as unmaintained. This is a maintenance advisory. There is no patched chrono version.

### Workaround and fix

Use an audited external UTC timestamp when preparing fragments manually. Replace chrono with time in each embedded manifest. Use `OffsetDateTime::now_utc().date().to_string()` for the changelog and an explicit numeric format description for filenames. Audit embedded script dependency graphs too. The downstream migration and date tests are in [package-registry-manager PR 131](https://github.com/link-foundation/package-registry-manager/pull/131).
