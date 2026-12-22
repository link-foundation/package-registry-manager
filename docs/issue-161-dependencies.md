# Dependency inventory for issue 161

Compared main at `3da5d0e` with the updated manifests on 2026-12-22.
The tables combine declared ranges with exact versions from the npm and Cargo lockfiles.
The standalone discovery harness now locks the same external package versions as the main Rust crate.
Registry columns use stable releases from the crates.io sparse index, npm latest,
PyPI JSON, NuGet flat container, Maven Central metadata, the Go module proxy,
Packagist and GitHub release tags. For CodeQL the action tag and the analysis
bundle have independent release streams. A major action tag tracks its current
release. Commit hashes identify immutable releases.

A row with multiple locked versions lists the parent packages for the affected
dependency. The parents can require different major versions or incompatible
pre-1.0 minors. Keep those versions isolated until the parent accepts the new API.
Inspect a particular edge with `cargo tree -i name@version --locked` in rust or
`npm explain name` in js. Local path references exercise sibling package discovery.
The timing comparison in issue 316 requires its original pre-fix control.

## Toolchains, infrastructure and Docker

| Component | Main | PR | Registry | Policy |
|---|---|---|---|---|
| Rust | 1.70, 1.87, 1.100 | 1.100 | 1.100.1 | Test stable and retain 1.99 as a negative minimum-version input |
| cargo-llvm-cov | floating | 0.9.4 | 0.9.4 | Coverage runner |
| Node.js | 22, 24, 26 | 22, 24, 26 | 26.15.1 | Test supported runtimes, install on ^26.14.0 for browser-commander |
| Docker node | 22-alpine, 24-alpine | 26.15.1-alpine | 26.15.1 | Both Dockerfiles |
| Python | 3.9 minimum in templates | 3.13 in templates | 3.15.2 | Sphinx 9.2 requires 3.13. The parser fixture still supports 3.11 |
| Conan | >=2.0 | >=2.36.0 | 2.36.0 | Python recipe |
| .NET SDK | 10.0.402, 10.0.403 | 11.0.101 | 11.0.101 | net11.0 |
| Java | 17, 21 | 21 | 27 | Target the Java 21 API, test on JDK 21, 25 and 27 |
| Gradle | 9.8.2 | 9.9.4 | 9.9.4 | Wrapper checksum updated |
| Android Gradle plugin | 8.5.2, 9.5.0 | 9.5.3 | 9.5.3 | Android KMP library plugin |
| Go | 1.21, 1.22, 1.26 | 1.27.5 | 1.27.5 | Module directives |
| PHP | 8.1, 8.4 | >=8.5 | 8.6.1 | Exercise 8.5 and 8.6 |
| Swift container | 5.9 Jammy, 6.4 Noble | 6.4.0 Noble, 6.4.4 Noble | 6.4.4 Noble | Keep the minimum and latest patch in the matrix. Pin both Docker Hub index digests |
| Swift tools | 5.9 | 6.4 | 6.4.4 | SwiftPM tools directives use major and minor. The example uses a local package |
| pre-commit-hooks | v5.0.0 | v6.0.0 | v6.0.0 | Repository hooks |

## Migration and validation notes

- The npm release of gh-manager replaces the temporary source tarball in both CLIs.
  [The SQLite override](https://github.com/link-foundation/gh-manager/issues/35#issuecomment-7946169205)
  keeps installs without lifecycle scripts functional. The dependency security test
  opens an in-memory database from the nested browser package.
- [Peggy 5.1.1](https://github.com/link-foundation/meta-language/issues/197#issuecomment-7946162742)
  brings from-mem 4 and its maintained semver range. This removes the semver override.
- Run `python3 experiments/audit-fixture-npm.py` to resolve and audit the eight
  npm fixtures with dependencies in temporary directories. The two archived
  artifact manifests use the dependencies of the [Links Notation search implementation](https://github.com/link-foundation/links-notation/blob/main/dev/log/issues/377/pulls/378/templates/js/.github/actions/artifact-transport/glob.mjs).
  Its [five file discovery tests](https://github.com/link-foundation/links-notation/blob/main/experiments/issue-405/artifact-files.test.mjs)
  passed against the updated versions in a separate checkout of the relevant files.
- Rust scripts use ureq 3 headers, status codes and body readers. The throttling
  experiment serves HTTP 429 on loopback and checks that publication remains unknown.
  [WebDriver still requires cookie 0.16](https://github.com/jonhoo/fantoccini/issues/335#issuecomment-7946169882),
  so the local Gecko transport stays enabled.

### Reproducing the Links Notation checks

The discovery fixtures omit implementation sources. For Links Notation,
[the fixture refresh notes](issue-81-requirements.md) identify the exact upstream
revision. Run `snapshot=$(experiments/issue-161/restore-links-notation.sh)`
from this repository, then `cd "$snapshot"`. This requires GitHub CLI and Rust
with Clippy and rustfmt. The script downloads the original archive to a temporary
directory, overlays the fixture and runs Clippy. It updates the scratch copy's
MSRV regression and applies Clippy's Rust 1.100 migrations (let chains and
`as_chunks`). A second pass treats warnings as errors. No application sources
are added to the discovery tree.

| Directory | Verification in the restored tree |
|---|---|
| rust | `cargo test --workspace --all-features` and `cargo test -p links-notation --no-default-features` passed 507 and 436 tests respectively |
| js | `npm install --ignore-scripts`, `bun run build`, `bun test` (356 tests) and `npm run lint` |
| python | Install `.[test,lint]`, build and twine in a virtual environment. Build the wheel and sdist, run `twine check dist/*`, Black, isort, flake8 and pytest (376 passed, one skipped) |
| csharp | .NET 11.0.101 built the solution and passed 360 tests. Checked formatting and transitive NuGet advisories |
| java | JDK 25 with `./mvnw -B test` (224 tests), `bash format.sh --check` and `./mvnw -B spotless:check` |
| kotlin | Gradle 9.9.4 with `./gradlew ktlintCheck jvmTest jsNodeTest wasmJsNodeTest` (362 JVM, 354 JS and 354 Wasm tests). Android and Apple SDK targets were unavailable on this Linux runner |
| go | Go 1.27.5 build, vet, `go fix -diff ./...` and `go test -race -coverprofile=coverage.out ./...` |
| php | Composer update and advisory check, PHPUnit (275 tests) and PHPCS |
| repository root | Swift 6.4.3 formatting, example build and 345 tests including the differential vectors below |

JDK 25 reports a deprecated Unsafe call in the IntelliJ library used by ktlint
both before and after the migration. [Upstream reproduction](https://github.com/JLLeitschuh/ktlint-gradle/issues/944#issuecomment-7956345748).

After building the JavaScript parser, run the Swift suite from the restored root.

```sh
node experiments/issue-369/differential-vectors.mjs 20000 161 8 >vectors.json
LINKS_NOTATION_VECTORS="$PWD/vectors.json" swift test -j 1
```

These results cover the restored projects only. Synthetic discovery data such
as `polyglot` has no corresponding application source in this repository.

## Rust

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| adler2 | 2.0.1 | 2.0.1 | 2.0.1 |  |
| aead | 0.6.1 | 0.6.1 | 0.6.1 |  |
| aes | 0.9.4 | 0.9.4 | 0.9.4 |  |
| aes-gcm | 0.11.1 | 0.11.1 | 0.11.1 |  |
| aho-corasick | 1.1.5 | 1.1.5 | 1.1.5 |  |
| android_system_properties | — | 0.1.7 | 0.1.7 |  |
| anstream | 1.0.0 | 1.0.1 | 1.0.1 |  |
| anstyle | 1.0.14 | 1.0.15 | 1.0.15 |  |
| anstyle-parse | 1.0.0 | 1.0.1 | 1.0.1 |  |
| anstyle-query | 1.1.5 | 1.1.6 | 1.1.6 |  |
| anstyle-wincon | 3.0.11 | 3.0.12 | 3.0.12 |  |
| anyhow | 1, 1.0.104, 1.0.105 | 1.0.105 | 1.0.105 |  |
| arrayvec | 0.7.8 | 0.7.9 | 0.7.9 |  |
| async-trait | 0.1.92 | 0.1.92 | 0.1.92 |  |
| async-tungstenite | 0.32.1, 0.35.0 | 0.32.1, 0.35.0 | 0.35.0 | Required by browser-commander, chromiumoxide |
| atomic-waker | 1.1.2 | 1.1.2 | 1.1.2 |  |
| autocfg | 1.5.1 | 1.5.2 | 1.5.2 |  |
| aws-lc-rs | 1.18.1 | 1.20.0 | 1.20.0 |  |
| aws-lc-sys | 0.45.0 | 0.48.0 | 0.48.0 |  |
| base64 | 0.22.1, 0.23.1 | 0.22.1, 0.23.1 | 0.23.1 | Required by browser-commander, chromiumoxide, hyper-util, package-registry-manager, plist, reqwest |
| bitflags | 1.3.2, 2.13.2 | 1.3.2, 2.13.2 | 2.13.2 | Required by nix, png, portable-pty, rusqlite, rustix, security-framework, tower-http |
| block-buffer | 0.10.4, 0.12.1 | 0.10.4, 0.12.3 | 0.12.3 | Required by cipher, digest |
| block-padding | 0.4.2 | 0.4.2 | 0.4.2 |  |
| browser-commander | 0.23.1 | 0.23.1 | 0.23.1 |  |
| bumpalo | 3.20.3 | 3.20.4 | 3.20.4 |  |
| bytemuck | 1.25.2 | 1.25.2 | 1.25.2 |  |
| byteorder-lite | 0.1.0 | 0.1.0 | 0.1.0 |  |
| bytes | 1.12.1 | 1.12.2 | 1.12.2 |  |
| cargo-audit | 0.22.2 | 0.23.0 | 0.23.0 |  |
| cbc | 0.2.1 | 0.2.1 | 0.2.1 |  |
| cc | 1.2.67 | 1.15.0 | 1.15.0 |  |
| cfg-if | 1.0.5 | 1.0.5 | 1.0.5 |  |
| cfg_aliases | 0.1.1, 0.2.2 | 0.1.1, 0.2.2 | 0.2.2 | Required by nix, quinn, quinn-udp |
| chacha20 | 0.10.2 | 0.10.2 | 0.10.2 |  |
| chromiumoxide | 0.9.1 | 0.9.1 | 0.9.1 |  |
| chromiumoxide_cdp | 0.9.1 | 0.9.1 | 0.9.1 |  |
| chromiumoxide_pdl | 0.9.1 | 0.9.1 | 0.9.1 |  |
| chromiumoxide_types | 0.9.1 | 0.9.1 | 0.9.1 |  |
| cipher | 0.5.2 | 0.5.3 | 0.5.3 |  |
| clap | 4.4, 4.6.10, 4.6.7 | 4.6.10 | 4.6.10 |  |
| clap_builder | 4.6.10 | 4.6.10 | 4.6.10 |  |
| clap_derive | 4.6.9 | 4.6.9 | 4.6.9 |  |
| clap_lex | 1.1.1 | 1.1.2 | 1.1.2 |  |
| cmake | 0.1.58 | 0.1.58 | 0.1.58 |  |
| cmov | 0.5.4 | 0.5.4 | 0.5.4 |  |
| color_quant | 1.1.0 | 1.1.0 | 2.0.0 | Required by gif |
| colorchoice | 1.0.5 | 1.0.6 | 1.0.6 |  |
| combine | 4.6.8 | — | 4.6.10 | Removed |
| command-stream | 2.3.0, 3.0.0 | 2.3.0, 3.0.1 | 3.0.1 | Required by browser-commander, package-registry-manager |
| const-oid | 0.10.2 | 0.10.3 | 0.10.3 |  |
| cookie | 0.18.3 | 0.18.4 | 0.18.4 |  |
| core-foundation | 0.10.1 | 0.10.1 | 0.10.1 |  |
| core-foundation-sys | 0.8.7 | 0.8.7 | 0.8.7 |  |
| cpubits | 0.1.1 | 0.1.1 | 0.1.1 |  |
| cpufeatures | 0.2.17, 0.3.1 | 0.2.17, 0.3.2 | 0.3.2 | Required by aes, chacha20, polyval, sha1, sha2 |
| crc32fast | 1.5.3 | 1.5.6 | 1.5.6 |  |
| crypto-common | 0.1.7, 0.2.2 | 0.1.7, 0.2.2 | 0.2.2 | Required by aead, cipher, digest, universal-hash |
| csv | 1.4.0 | 1.4.0 | 1.4.0 |  |
| csv-core | 0.1.13 | 0.1.13 | 0.1.13 |  |
| ctor | 1.0.15 | 1.0.15 | 1.0.15 |  |
| ctr | 0.10.1 | 0.10.1 | 0.10.1 |  |
| ctutils | 0.4.5 | 0.4.9 | 0.4.9 |  |
| data-encoding | 2.11.1 | 2.11.1 | 2.11.1 |  |
| deranged | 0.5.8 | 0.5.9 | 0.5.9 |  |
| des | 0.9.0 | 0.9.0 | 0.9.0 |  |
| digest | 0.10.7, 0.11.3 | 0.10.7, 0.11.3 | 0.11.3 | Required by hmac, pbkdf2, sha1, sha2 |
| dirs | 7.0.0 | 7.0.0 | 7.0.0 |  |
| dirs-sys | 0.5.0 | 0.5.0 | 0.5.0 |  |
| displaydoc | 0.2.7 | 0.2.7 | 0.2.7 |  |
| dotenvy | 0.15.7 | 0.15.7 | 0.15.7 |  |
| downcast-rs | 1.2.1 | 1.2.1 | 2.0.2 | Required by portable-pty |
| dunce | 1.0.5 | 1.0.5 | 1.0.5 |  |
| either | 1.18.0 | 1.19.0 | 1.19.0 |  |
| equivalent | 1.0.2 | 1.0.3 | 1.0.3 |  |
| errno | 0.3.14 | 0.3.15 | 0.3.15 |  |
| fallible-iterator | 0.3.0 | 0.3.0 | 0.3.0 |  |
| fallible-streaming-iterator | 0.1.9 | 0.1.9 | 0.1.9 |  |
| fastrand | 2.5.0 | 2.5.0 | 2.5.0 |  |
| fdeflate | 0.3.7 | 0.3.7 | 0.3.7 |  |
| filedescriptor | 0.8.3 | 0.8.3 | 0.8.3 |  |
| find-msvc-tools | 0.1.14 | 0.1.18 | 0.1.18 |  |
| flate2 | 1.1.11 | 1.1.11 | 1.1.11 |  |
| fnv | 1.0.7 | 1.0.7 | 1.0.7 |  |
| foldhash | 0.2.0 | 0.2.0 | 0.2.0 |  |
| font8x8 | 0.3.1 | 0.3.1 | 0.3.1 |  |
| form_urlencoded | 1.2.3 | 1.2.3 | 1.2.3 |  |
| fs_extra | 1.3.0 | — | 1.3.0 | Removed |
| futures | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-channel | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-core | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-executor | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-io | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-macro | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-sink | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-task | 0.3.34 | 0.3.34 | 0.3.34 |  |
| futures-timer | 3.0.4 | 3.0.4 | 3.0.4 |  |
| futures-util | 0.3.34 | 0.3.34 | 0.3.34 |  |
| generic-array | 0.14.7 | 0.14.7 | 1.4.5 | Required by block-buffer, crypto-common |
| getrandom | 0.2.17, 0.3.4, 0.4.4 | 0.2.17, 0.3.4, 0.4.4 | 0.4.4 | Required by browser-commander, crypto-common, jobserver, quinn-proto, rand, rand_core, ring, tempfile |
| ghash | 0.6.0 | 0.6.0 | 0.6.0 |  |
| gif | 0.14.2 | 0.14.2 | 0.14.2 |  |
| glob | 0.3.4 | 0.3.4 | 0.3.4 |  |
| hashbrown | 0.17.1 | 0.17.2 | 0.17.2 |  |
| hashlink | 0.12.2 | 0.12.3 | 0.12.3 |  |
| heck | 0.5.0 | 0.5.0 | 0.5.0 |  |
| hmac | 0.13.0 | 0.13.0 | 0.13.0 |  |
| http | 1.5.0 | 1.6.0 | 1.6.0 |  |
| http-body | 1.1.0 | 1.1.0 | 1.1.0 |  |
| http-body-util | 0.1.5 | 0.1.5 | 0.1.5 |  |
| httparse | 1.10.1 | 1.10.1 | 1.10.1 |  |
| hybrid-array | 0.4.15 | 0.4.16 | 0.4.16 |  |
| hyper | 1.11.1 | 1.13.1 | 1.13.1 |  |
| hyper-rustls | 0.27.10 | 0.27.11 | 0.27.11 |  |
| hyper-util | 0.1.21 | 0.1.22 | 0.1.22 |  |
| icu_collections | 2.3.0 | 2.4.0 | 2.4.0 |  |
| icu_locale_core | 2.3.0 | 2.4.0 | 2.4.0 |  |
| icu_normalizer | 2.3.0 | 2.4.0 | 2.4.0 |  |
| icu_normalizer_data | 2.3.0 | 2.4.0 | 2.4.0 |  |
| icu_properties | 2.3.0 | 2.4.0 | 2.4.0 |  |
| icu_properties_data | 2.3.0 | 2.4.0 | 2.4.0 |  |
| icu_provider | 2.3.1 | 2.4.0 | 2.4.0 |  |
| idna | 1.1.0 | 1.1.0 | 1.1.0 |  |
| idna_adapter | 1.2.2 | 1.2.2 | 1.2.2 |  |
| image | 0.25.10 | 0.25.10 | 0.25.10 |  |
| image-webp | 0.2.4 | 0.2.5 | 0.2.5 |  |
| indexmap | 2.14.2 | 2.15.0 | 2.15.0 |  |
| inout | 0.2.2 | 0.2.6 | 0.2.6 |  |
| ipnet | 2.12.2 | 2.12.3 | 2.12.3 |  |
| is_terminal_polyfill | 1.70.2 | 1.70.2 | 1.70.2 |  |
| itoa | 1.0.18 | 1.0.19 | 1.0.19 |  |
| jiff | 1.1.1 | 1.1.1 | 1.1.1 |  |
| jiff-core | 1.1.1 | 1.1.1 | 1.1.1 |  |
| jiff-static | 1.1.1 | 1.1.1 | 1.1.1 |  |
| jni | 0.22.4 | 0.22.5 | 0.22.5 |  |
| jni-macros | 0.22.4 | 0.22.5 | 0.22.5 |  |
| jni-sys | 0.4.1 | 0.4.1 | 0.4.1 |  |
| jni-sys-macros | 0.4.1 | 0.4.1 | 0.4.1 |  |
| jobserver | 0.1.35 | 0.1.36 | 0.1.36 |  |
| js-sys | 0.3.106 | 0.3.107 | 0.3.107 |  |
| lazy_static | 1.5.1 | 1.5.1 | 1.5.1 |  |
| libc | 0.2.191 | 0.2.192 | 0.2.192 |  |
| libredox | 0.1.25 | 0.1.25 | 0.2.3 | Required by redox_users |
| libsqlite3-sys | 0.40.0 | 0.40.0 | 0.41.0 | Required by rusqlite |
| link-section | 0.19.5 | 0.19.5 | 0.19.5 |  |
| links-notation | 0.30.0, =0.21.1 | 0.30.0, =0.21.1 | 0.34.0 | Local path and historical timing control |
| links-notation-macro | 0.1.2 | 0.1.2 | 0.1.2 |  |
| linktime-proc-macro | 0.2.3 | 0.2.3 | 0.2.3 |  |
| lino-arguments | 0.3, 0.6.0 | 0.6.0 | 0.6.0 |  |
| lino-env | 0.1.0 | 0.1.0 | 0.1.0 |  |
| linux-raw-sys | 0.12.1 | 0.12.1 | 0.12.1 |  |
| litemap | 0.8.3 | 0.8.3 | 0.8.3 |  |
| lock_api | 0.4.14 | — | 0.5.0 | Removed |
| log | 0.4.34 | 0.4.35 | 0.4.35 |  |
| lru-slab | 0.1.3 | 0.1.3 | 0.1.3 |  |
| matchers | 0.2.0 | 0.2.0 | 0.2.0 |  |
| memchr | 2.8.3 | 2.8.4 | 2.8.4 |  |
| miniz_oxide | 0.8.9, 0.9.1 | 0.8.9, 0.9.1 | 0.9.1 | Required by flate2, png |
| mio | 1.2.4 | 1.2.6 | 1.2.6 |  |
| moxcms | 0.8.1 | 0.8.2 | 0.9.3 | Required by image |
| nix | 0.28.0, 0.32.0 | 0.28.0, 0.32.0 | 0.32.0 | Required by command-stream, portable-pty |
| nom | 8.0.0 | 8.0.0 | 8.0.0 |  |
| nu-ansi-term | 0.50.3 | 0.50.3 | 0.50.3 |  |
| num-conv | 0.2.2 | 0.2.2 | 0.2.2 |  |
| num-traits | 0.2.19 | 0.2.19 | 0.2.19 |  |
| num_threads | 0.1.8 | 0.1.8 | 0.1.8 |  |
| once_cell | 1.21.4 | 1.21.4 | 1.21.4 |  |
| once_cell_polyfill | 1.70.2 | 1.70.2 | 1.70.2 |  |
| openssl-probe | 0.2.1 | 0.2.2 | 0.2.2 |  |
| option-ext | 0.2.0 | 0.2.0 | 0.2.0 |  |
| parking_lot | 0.12.5 | — | 0.13.0 | Removed |
| parking_lot_core | 0.9.12 | — | 0.10.0 | Removed |
| pbkdf2 | 0.13.0 | 0.13.0 | 0.13.0 |  |
| percent-encoding | 2.3.2 | 2.3.2 | 2.3.2 |  |
| pin-project-lite | 0.2.19 | 0.2.19 | 0.2.19 |  |
| pkg-config | 0.3.34 | 0.3.34 | 0.3.34 |  |
| plist | 1.10.5 | 1.11.0 | 1.11.0 |  |
| png | 0.18.1 | 0.18.1 | 0.18.1 |  |
| polyval | 0.7.3 | 0.7.3 | 0.7.3 |  |
| portable-atomic | 1.15.0 | 1.15.0 | 1.15.0 |  |
| portable-atomic-util | 0.2.8 | 0.2.8 | 0.2.8 |  |
| portable-pty | 0.9.0 | 0.9.0 | 0.9.0 |  |
| potential_utf | 0.1.6 | 0.1.6 | 0.1.6 |  |
| powerfmt | 0.2.1 | 0.2.1 | 0.2.1 |  |
| ppv-lite86 | 0.2.21 | 0.2.21 | 0.2.21 |  |
| proc-macro2 | 1.0.107 | 1.0.107 | 1.0.107 |  |
| pxfm | 0.1.30 | 0.2.2 | 0.2.2 |  |
| quick-error | 2.0.1 | 2.0.1 | 2.0.1 |  |
| quick-xml | 0.42.0 | 0.42.0 | 0.43.0 | Required by plist |
| quinn | 0.11.12 | 0.11.12 | 0.11.12 |  |
| quinn-proto | 0.11.19 | 0.11.19 | 0.11.19 |  |
| quinn-udp | 0.5.16 | 0.5.16 | 0.6.3 | Required by quinn |
| quote | 1.0.47 | 1.0.47 | 1.0.47 |  |
| r-efi | 5.3.0, 7.2.0 | 5.3.0, 7.2.0 | 7.2.0 | Required by getrandom |
| rand | 0.10.3, 0.9.5 | 0.10.5, 0.9.5 | 0.10.5 | Required by quinn-proto, tungstenite |
| rand_chacha | 0.9.0 | 0.9.0 | 0.10.1 | Required by rand |
| rand_core | 0.10.1, 0.9.5 | 0.10.1, 0.9.5 | 0.10.1 | Required by chacha20, crypto-common, getrandom, rand, rand_chacha, rand_pcg |
| rand_pcg | 0.10.2 | 0.10.3 | 0.10.3 |  |
| redox_syscall | 0.5.18 | — | 0.10.0 | Removed |
| redox_users | 0.5.3 | 0.5.3 | 0.5.3 |  |
| regex | 1, 1.13.1, 1.13.2 | 1.13.2 | 1.13.2 |  |
| regex-automata | 0.4.19 | 0.4.19 | 0.4.19 |  |
| regex-syntax | 0.8.12 | 0.8.12 | 0.8.12 |  |
| reqwest | 0.13.5 | 0.13.5 | 0.13.5 |  |
| ring | 0.17.14 | 0.17.14 | 0.17.14 |  |
| rsqlite-vfs | 0.2.0 | 0.2.0 | 0.2.0 |  |
| rusqlite | 0.43.0 | 0.43.0 | 0.44.0 | Required by browser-commander |
| rust-script | floating | 0.36.0 | 0.36.0 |  |
| rustc-hash | 2.1.3 | 2.1.5 | 2.1.5 |  |
| rustc_version | 0.4.1 | 0.4.1 | 0.4.1 |  |
| rustix | 1.1.6 | 1.1.7 | 1.1.7 |  |
| rustls | 0.23.46 | 0.23.49 | 0.23.49 |  |
| rustls-native-certs | 0.8.4 | 0.8.5 | 0.8.5 |  |
| rustls-pki-types | 1.15.1 | 1.16.0 | 1.16.0 |  |
| rustls-platform-verifier | 0.7.1 | 0.7.1 | 0.7.1 |  |
| rustls-platform-verifier-android | 0.2.0 | 0.2.0 | 0.2.0 |  |
| rustls-webpki | 0.103.16 | 0.103.17 | 0.103.17 |  |
| rustversion | 1.0.23 | 1.0.23 | 1.0.23 |  |
| ryu | 1.0.23 | 1.0.23 | 1.0.23 |  |
| same-file | 1.0.6 | 1.0.6 | 1.0.6 |  |
| schannel | 0.1.29 | 0.1.31 | 0.1.31 |  |
| scopeguard | 1.2.0 | — | 1.2.0 | Removed |
| security-framework | 3.7.0 | 3.7.0 | 3.7.0 |  |
| security-framework-sys | 2.17.0 | 2.17.0 | 2.17.0 |  |
| semver | 1.0.28 | 1.0.28 | 1.0.28 |  |
| serde | 1, 1.0.229, 1.0.230 | 1.0.230 | 1.0.230 |  |
| serde_core | 1.0.230 | 1.0.230 | 1.0.230 |  |
| serde_derive | 1.0.230 | 1.0.230 | 1.0.230 |  |
| serde_json | 1, 1.0.154, 1.0.157 | 1.0.157 | 1.0.157 |  |
| serde_spanned | 1.1.3 | 1.1.3 | 1.1.3 |  |
| serial2 | 0.2.38 | 0.2.41 | 0.2.41 |  |
| sha1 | 0.10.7, 0.11.0 | 0.10.7, 0.11.0 | 0.11.0 | Required by browser-commander, tungstenite |
| sha2 | 0.11.3 | 0.11.3 | 0.11.3 |  |
| sharded-slab | 0.1.7 | 0.1.7 | 0.1.7 |  |
| shared_library | 0.1.9 | 0.1.9 | 0.1.9 |  |
| shell-words | 1.1.1 | 1.1.1 | 1.1.1 |  |
| shlex | 2.0.1 | 2.0.1 | 2.0.1 |  |
| signal-hook-registry | 1.4.8 | 1.4.9 | 1.4.9 |  |
| simd-adler32 | 0.3.10 | 0.3.10 | 0.3.10 |  |
| simd_cesu8 | 1.2.0 | 1.2.1 | 1.2.1 |  |
| simdutf8 | 0.1.5 | 0.1.5 | 0.1.5 |  |
| slab | 0.4.12 | 0.4.12 | 0.4.12 |  |
| smallvec | 1.16.2 | 1.16.7 | 1.16.7 |  |
| socket2 | 0.6.5 | 0.6.7 | 0.6.7 |  |
| sqlite-wasm-rs | 0.6.3 | 0.6.3 | 0.7.1 | Required by rusqlite |
| stable_deref_trait | 1.2.1 | 1.2.1 | 1.2.1 |  |
| strsim | 0.11.1 | 0.11.1 | 0.11.1 |  |
| subtle | 2.6.1 | 2.6.1 | 2.6.1 |  |
| syn | 2.0.119, 3.0.10, 3.0.9 | 2.0.119, 3.0.10 | 3.0.10 | Required by async-trait, clap_derive, displaydoc, futures-macro, jiff-static, jni-macros, jni-sys-macros, serde_derive, synstructure, thiserror-impl, tokio-macros, tracing-attributes, wasm-bindgen-macro-support, yoke-derive, zerocopy-derive, zerofrom-derive, zerovec-derive |
| sync_wrapper | 1.0.2 | 1.0.3 | 1.0.3 |  |
| synstructure | 0.14.0 | 0.14.0 | 0.14.0 |  |
| tempfile | 3, 3.27.0 | 3.27.0 | 3.27.0 |  |
| thiserror | 1.0.69, 2.0.21 | 1.0.69, 2.0.21 | 2.0.21 | Required by browser-commander, chromiumoxide, command-stream, filedescriptor, jni, lino-arguments, quinn, quinn-proto, redox_users, rsqlite-vfs, tungstenite |
| thiserror-impl | 1.0.69, 2.0.21 | 1.0.69, 2.0.21 | 2.0.21 | Required by thiserror |
| thread_local | 1.1.10 | 1.1.10 | 1.1.10 |  |
| tiktoken-rs | 0.12.1 | 0.12.1 | 0.12.1 |  |
| time | 0.3.55 | 0.3.55 | 0.3.55 |  |
| time-core | 0.1.9 | 0.1.9 | 0.1.9 |  |
| time-macros | 0.2.32 | 0.2.32 | 0.2.32 |  |
| tinystr | 0.8.4 | 0.8.5 | 0.8.5 |  |
| tinyvec | 1.13.3 | 1.13.3 | 1.13.3 |  |
| tokio | 1.53.2, 1.54.2 | 1.55.0 | 1.55.0 |  |
| tokio-macros | 2.7.2 | 2.7.2 | 2.7.2 |  |
| tokio-rustls | 0.26.6 | 0.26.6 | 0.26.6 |  |
| tokio-util | 0.7.20 | 0.7.20 | 0.7.20 |  |
| toml | 1, 1.1.6, 1.2.3+spec-1.1.0 | 1.2.3, 1.2.3+spec-1.1.0 | 1.2.3+spec-1.1.0 |  |
| toml_datetime | 1.1.3+spec-1.1.0 | 1.1.3+spec-1.1.0 | 1.1.3+spec-1.1.0 |  |
| toml_parser | 1.1.7+spec-1.1.0 | 1.1.7+spec-1.1.0 | 1.1.7+spec-1.1.0 |  |
| toml_writer | 1.2.0+spec-1.1.0 | 1.2.0+spec-1.1.0 | 1.2.0+spec-1.1.0 |  |
| tower | 0.5.3 | 0.5.3 | 0.5.3 |  |
| tower-http | 0.6.11 | 0.6.11 | 0.7.1 | Required by reqwest |
| tower-layer | 0.3.3 | 0.3.3 | 0.3.3 |  |
| tower-service | 0.3.3 | 0.3.3 | 0.3.3 |  |
| tracing | 0.1.44 | 0.1.45 | 0.1.45 |  |
| tracing-attributes | 0.1.31 | 0.1.32 | 0.1.32 |  |
| tracing-core | 0.1.36 | 0.1.37 | 0.1.37 |  |
| tracing-log | 0.2.0 | 0.2.0 | 0.2.0 |  |
| tracing-subscriber | 0.3.23 | 0.3.24 | 0.3.24 |  |
| try-lock | 0.2.5 | 0.2.5 | 0.2.5 |  |
| tungstenite | 0.28.0, 0.30.0 | 0.28.0, 0.30.0 | 0.30.0 | Required by async-tungstenite |
| typenum | 1.20.1 | 1.20.1 | 1.20.1 |  |
| unicode-ident | 1.0.26 | 1.0.27 | 1.0.27 |  |
| unicode-width | 0.2.2 | 0.2.3 | 0.2.3 |  |
| universal-hash | 0.6.1 | 0.6.1 | 0.6.1 |  |
| untrusted | 0.9.0 | 0.9.0 | 0.9.0 |  |
| ureq | 2 | 3.6.0 | 3.6.0 |  |
| url | 2.5.9 | 2.5.9 | 2.5.9 |  |
| utf-8 | 0.7.6 | 0.7.6 | 0.7.6 |  |
| utf8_iter | 1.0.4 | 1.1.0 | 1.1.0 |  |
| utf8parse | 0.2.2 | 0.2.2 | 0.2.2 |  |
| utf_types | — | 1.0.0 | 1.0.0 |  |
| valuable | 0.1.1 | 0.1.1 | 0.1.1 |  |
| vcpkg | 0.2.15 | 0.2.15 | 0.2.15 |  |
| version_check | 0.9.5 | 0.9.5 | 0.9.5 |  |
| vt100 | 0.18.1 | 0.18.1 | 0.18.1 |  |
| vte | 0.15.0 | 0.15.0 | 0.15.0 |  |
| walkdir | 2, 2.5.1, 3.1.1 | 3.1.1 | 3.1.1 |  |
| want | 0.3.2 | 0.3.2 | 0.3.2 |  |
| wasi | 0.11.1+wasi-snapshot-preview1 | 0.11.1+wasi-snapshot-preview1 | 0.14.7+wasi-0.2.4 | Required by getrandom, mio |
| wasip2 | 1.0.4+wasi-0.2.12 | 1.0.4+wasi-0.2.12 | 2.0.2+wasi-0.2.12 | Required by getrandom |
| wasm-bindgen | 0.2.129 | 0.2.130 | 0.2.130 |  |
| wasm-bindgen-futures | 0.4.79 | 0.4.80 | 0.4.80 |  |
| wasm-bindgen-macro | 0.2.129 | 0.2.130 | 0.2.130 |  |
| wasm-bindgen-macro-support | 0.2.129 | 0.2.130 | 0.2.130 |  |
| wasm-bindgen-shared | 0.2.129 | 0.2.130 | 0.2.130 |  |
| web-sys | 0.3.106 | 0.3.107 | 0.3.107 |  |
| web-time | 1.1.0 | 1.1.0 | 1.1.0 |  |
| webpki-root-certs | 1.0.11 | 1.0.12 | 1.0.12 |  |
| weezl | 0.1.12 | 0.1.12 | 0.2.1 | Required by gif |
| which | 8.0.7 | 8.0.7 | 8.0.7 |  |
| winapi | 0.3.9 | 0.3.9 | 0.3.9 |  |
| winapi-i686-pc-windows-gnu | 0.4.0 | 0.4.0 | 0.4.0 |  |
| winapi-util | 0.1.11 | 0.1.11 | 0.1.11 |  |
| winapi-x86_64-pc-windows-gnu | 0.4.0 | 0.4.0 | 0.4.0 |  |
| windows-link | 0.101.0, 0.2.1 | 0.100.0, 0.101.0, 0.2.1 | 0.101.0 | Required by jni, tokio, windows-registry, windows-result, windows-strings, windows-sys |
| windows-registry | 0.6.1 | 0.6.1 | 0.101.0 | Required by chromiumoxide |
| windows-result | 0.4.1 | 0.4.1 | 0.101.0 | Required by windows-registry |
| windows-strings | 0.5.1 | 0.5.1 | 0.101.0 | Required by windows-registry |
| windows-sys | 0.101.0, 0.52.0, 0.61.2 | 0.101.0, 0.52.0, 0.61.2 | 0.101.0 | Required by anstyle-query, anstyle-wincon, browser-commander, dirs-sys, errno, mio, nu-ansi-term, quinn-udp, ring, rustix, rustls-platform-verifier, serial2, socket2, tempfile, walkdir, winapi-util |
| windows-targets | 0.52.6 | 0.52.6 | 0.53.5 | Required by windows-sys |
| windows_aarch64_gnullvm | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_aarch64_msvc | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_i686_gnu | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_i686_gnullvm | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_i686_msvc | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_x86_64_gnu | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_x86_64_gnullvm | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| windows_x86_64_msvc | 0.52.6 | 0.52.6 | 0.53.1 | Required by windows-targets |
| winnow | 1.0.4 | 1.0.5 | 1.0.5 |  |
| winreg | 0.10.1 | 0.10.1 | 0.56.0 | Required by portable-pty |
| wit-bindgen | 0.57.1 | 0.57.1 | 0.64.1 | Required by wasip2 |
| writeable | 0.6.4 | 0.6.4 | 0.6.4 |  |
| yoke | 0.8.3 | 0.8.4 | 0.8.4 |  |
| yoke-derive | 0.8.4 | 0.8.4 | 0.8.4 |  |
| zerocopy | 0.8.60 | 0.8.66 | 0.8.66 |  |
| zerocopy-derive | 0.8.60 | 0.8.66 | 0.8.66 |  |
| zerofrom | 0.1.8 | 0.1.8 | 0.1.8 |  |
| zerofrom-derive | 0.1.8 | 0.1.8 | 0.1.8 |  |
| zeroize | 1.9.0 | 1.9.2 | 1.9.2 |  |
| zerotrie | 0.2.5 | 0.2.5 | 0.2.5 |  |
| zerovec | 0.11.8 | 0.11.9 | 0.11.9 |  |
| zerovec-derive | 0.11.6 | 0.11.7 | 0.11.7 |  |
| zlib-rs | 0.6.8 | 0.6.10 | 0.6.10 |  |
| zmij | 1.0.23 | 1.0.23 | 1.0.23 |  |
| zune-core | 0.5.3 | 0.5.5 | 0.5.5 |  |
| zune-jpeg | 0.5.15 | 0.5.17 | 0.5.17 |  |

## JavaScript and TypeScript

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| @actions/artifact | 6.3.1 | 6.3.1 | 6.3.1 |  |
| @actions/core | 3.0.1 | 3.0.1 | 3.0.1 |  |
| @actions/glob | 0.7.0 | — | 0.7.0 | Follow the [artifact template migration](https://github.com/actions/toolkit/issues/2564#issuecomment-6865793053) to glob and glob-parent. The removed matchOne API prevents a direct minimatch override. |
| @bazel/runfiles | 6.5.0 | 6.5.0 | 6.5.0 |  |
| @cacheable/memory | 2.2.0 | 2.2.2 | 2.2.2 |  |
| @cacheable/utils | 2.5.0 | 2.5.2 | 2.5.2 |  |
| @changesets/cli | ^3.0.3 | ^3.2.0 | 3.2.0 |  |
| @eslint-community/eslint-utils | 4.10.1 | 4.10.1 | 4.10.1 |  |
| @eslint-community/regexpp | 4.12.2 | 4.12.4 | 4.12.4 |  |
| @eslint/config-array | 0.23.7 | 0.23.7 | 0.23.7 |  |
| @eslint/config-helpers | 0.7.0 | 0.7.0 | 0.7.0 |  |
| @eslint/core | 1.2.1 | 1.2.1 | 1.2.1 |  |
| @eslint/js | 10.0.1, ^10.0.1 | 10.0.1, ^10.0.1 | 10.0.1 |  |
| @eslint/object-schema | 3.0.5 | 3.0.5 | 3.0.5 |  |
| @eslint/plugin-kit | 0.7.3 | 0.7.3 | 0.7.3 |  |
| @humanfs/core | 0.19.2 | 0.19.2 | 0.20.0 | Required by @humanfs/node ^0.19.2 |
| @humanfs/node | 0.16.8 | 0.16.8 | 0.17.0 | Required by eslint ^0.16.8 |
| @humanfs/types | 0.15.0 | 0.15.0 | 0.16.0 | Required by @humanfs/core ^0.15.0, @humanfs/node ^0.15.0 |
| @humanwhocodes/module-importer | 1.0.1 | 1.0.1 | 1.0.1 |  |
| @humanwhocodes/retry | 0.4.3 | 0.4.3 | 0.4.3 |  |
| @isaacs/nonrecursive-glob-match | 1.1.9 | 1.1.9 | 1.1.9 |  |
| @keyv/bigmap | 1.3.1 | 1.3.1 | 6.2.0 | Required by @cacheable/memory ^1.3.1 |
| @keyv/serialize | 1.1.1 | 1.1.1 | 1.1.1 |  |
| @link-foundation/gh-manager | 1.5.0, git:cab12f0404d1bc90c72eacea533ce3d5ae8f4894 | 1.5.1 | 1.5.1 |  |
| @peggyjs/from-mem | 3.1.3 | 4.0.0 | 4.0.0 |  |
| @sec-ant/readable-stream | 0.4.1 | 0.4.1 | 0.7.1 | Required by get-stream ^0.4.1 |
| @secretlint/core | 14.1.0 | 15.1.0 | 15.1.0 |  |
| @secretlint/profiler | 14.1.0 | 15.1.0 | 15.1.0 |  |
| @secretlint/source-creator | 14.1.0 | 15.1.0 | 15.1.0 |  |
| @secretlint/types | 14.1.0 | 15.1.0 | 15.1.0 |  |
| @sindresorhus/merge-streams | 4.0.0 | 4.0.0 | 4.0.0 |  |
| @textlint/regexp-string-matcher | 2.0.4 | 2.0.4 | 2.0.4 |  |
| @types/bun | 1.4.4 | 1.5.0 | 1.5.0 |  |
| @types/estree | 1.0.11 | 1.0.11 | 1.0.11 |  |
| @types/json-schema | 7.0.15 | 7.0.15 | 7.0.15 |  |
| @types/node | 26.6.6 | 26.6.12 | 26.6.12 |  |
| @vercel/ncc | 0.45.0 | 0.45.1 | 0.45.1 |  |
| @xmldom/xmldom | 0.9.12 | 0.9.12 | 0.9.12 |  |
| @zip.js/zip.js | 2.24.0 | 2.28.0 | 2.28.0 |  |
| acorn | 8.19.2 | 8.19.2 | 8.19.2 |  |
| acorn-jsx | 5.3.2 | 5.3.2 | 5.3.2 |  |
| ajv | 6.15.0 | 6.15.0 | 8.20.0 | Required by eslint ^6.14.0 |
| balanced-match | 4.0.4 | 4.0.4 | 5.0.2 | Required by brace-expansion ^4.0.2 |
| better-sqlite3 | 13.2.0 | 13.2.0 | 13.2.0 |  |
| binaryextensions | 6.11.0 | 6.11.0 | 6.11.0 |  |
| boundary | 2.0.0 | 2.0.0 | 2.0.0 |  |
| bplist-parser | 0.7.0 | 0.7.0 | 0.9.0 | Required by browser-commander ^0.7.0 |
| brace-expansion | 5.1.6 | 5.1.6 | 5.1.6 |  |
| browser-commander | 0.17.2, 0.37.2, ^0.37.2 | 0.17.2, 0.37.2, ^0.37.2 | 0.37.2 | Required by @link-foundation/gh-manager ^0.17.0 |
| bun | latest | latest | 1.5.0 | Tracks latest |
| bun-types | ^1.4.4 | ^1.5.0 | 1.5.0 |  |
| cacheable | 2.5.0 | 2.6.0 | 2.6.0 |  |
| command-stream | 2.4.0, 3.4.0, 4.0.1, ^4.0.1 | 3.4.0, 4.0.2, ^4.0.2 | 4.0.2 | Required by browser-commander ^3.1.0 |
| commander | 14.0.3 | 14.0.3 | 15.1.0 | Required by peggy ^14.0.3 |
| core-util-is | 1.0.3 | 1.0.3 | 1.0.3 |  |
| cross-spawn | 7.1.2, 8.0.0 | 7.1.2, 8.0.0 | 8.0.0 | Required by command-stream ^7.1.2, command-stream ^8.0.0, eslint ^7.0.6 |
| csv-parse | 7.0.3, ^7.0.3 | 7.0.3, ^7.0.3 | 7.0.3 |  |
| debug | 4.4.3 | 4.4.3 | 4.4.3 |  |
| deep-is | 0.1.4 | 0.1.4 | 0.1.4 |  |
| editions | 6.22.0 | 6.22.0 | 6.22.0 |  |
| escape-string-regexp | 4.0.0 | 4.0.0 | 5.0.0 | Required by eslint ^4.0.0 |
| eslint | 10.14.0, 10.17.0, ^10.13.0, ^10.14.0, ^10.17.0, ^9.38.0 | 10.17.0, ^10.17.0 | 10.17.0 |  |
| eslint-config-prettier | 10.2.0, ^10.1.8 | 10.2.0, ^10.2.0 | 10.2.0 |  |
| eslint-plugin-prettier | ^5.5.4 | ^5.5.7 | 5.5.7 |  |
| eslint-scope | 9.1.3 | 9.1.3 | 9.1.3 |  |
| eslint-visitor-keys | 3.4.3, 5.0.1 | 3.4.3, 5.0.1 | 5.0.1 | Required by @eslint-community/eslint-utils ^3.4.3, eslint ^5.0.1, espree ^5.0.1 |
| espree | 11.2.0 | 11.2.0 | 11.2.0 |  |
| esquery | 1.7.0 | 1.7.0 | 1.7.0 |  |
| estraverse | 5.3.0 | 5.3.0 | 5.3.0 |  |
| esutils | 2.0.3 | 2.0.3 | 2.0.3 |  |
| execa | 10.2.1 | 10.2.1 | 10.2.1 |  |
| fast-deep-equal | 3.1.3 | 3.1.3 | 3.1.3 |  |
| fast-json-stable-stringify | 2.1.0 | 2.1.0 | 2.1.0 |  |
| fast-levenshtein | 2.0.6 | 2.0.6 | 3.0.0 | Required by optionator ^2.0.6 |
| fast-xml-parser | ^5.11.2 | ^5.12.1 | 5.12.1 |  |
| figures | 6.1.0 | 6.1.0 | 6.1.0 |  |
| file-entry-cache | 11.1.5 | 11.1.7 | 11.1.7 |  |
| find-up | 5.0.0 | 5.0.0 | 8.0.0 | Required by eslint ^5.0.0 |
| flat-cache | 6.1.23 | 6.1.25 | 6.1.25 |  |
| flatted | 3.4.4 | 3.6.1 | 3.6.1 |  |
| get-stream | 9.0.1 | 9.0.1 | 9.0.1 |  |
| gifenc | 1.0.3 | 1.0.3 | 1.0.3 |  |
| glob | 13.0.6 | 15.0.9 | 15.0.9 |  |
| glob-parent | 6.0.2 | 6.0.2, 7.0.0 | 7.0.0 | ESLint requires ^6.0.2. The templates override the [7.0.0 minimatch pin](https://github.com/gulpjs/glob-parent/issues/92) to clear the audit. |
| globals | 17.13.0 | 17.15.1 | 17.15.1 |  |
| gpt-tokenizer | ^4.1.0 | ^4.1.2 | 4.1.2 |  |
| hashery | 1.5.1 | 1.5.1, 3.0.6 | 4.0.0 | Required by @cacheable/utils ^3.0.2, @keyv/bigmap ^1.4.0 |
| hookified | 1.15.1, 2.2.0 | 1.15.1, 3.3.1 | 3.3.1 | Required by @cacheable/memory ^3.0.4, @keyv/bigmap ^1.15.0, cacheable ^3.0.4, flat-cache ^3.0.4, hashery ^1.15.0, hashery ^3.1.0, qified ^3.3.0 |
| human-signals | 8.0.1 | 8.0.1 | 8.0.1 |  |
| husky | ^9.1.7 | ^9.1.7 | 9.1.7 |  |
| ignore | 5.3.2 | 5.3.2 | 7.0.18 | Required by eslint ^5.2.0 |
| immediate | 3.0.6 | 3.0.6 | 3.3.0 | Required by lie ~3.0.5 |
| imurmurhash | 0.1.4 | 0.1.4 | 0.1.4 |  |
| inherits | 2.0.4 | 2.0.4 | 2.0.4 |  |
| is-extglob | 2.1.1 | 2.1.1 | 2.1.1 |  |
| is-glob | 4.0.3 | 4.0.3 | 4.0.3 |  |
| is-plain-obj | 4.1.0 | 4.1.0 | 4.1.0 |  |
| is-stream | 4.0.1 | 4.0.1 | 4.0.1 |  |
| is-unicode-supported | 2.1.0 | 2.1.0 | 2.1.0 |  |
| isarray | 1.0.0 | 1.0.0 | 2.0.5 | Required by readable-stream ~1.0.0 |
| isexe | 2.0.0 | 2.0.0 | 4.0.0 | Required by which ^2.0.0 |
| istextorbinary | 9.5.0 | 9.5.0 | 9.5.0 |  |
| jscpd | 5.4.3, ^5.4.0 | 5.4.4, ^5.4.4 | 5.4.4 |  |
| jscpd-darwin-arm64 | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-darwin-x64 | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-linux-arm64-gnu | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-linux-arm64-musl | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-linux-x64-gnu | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-linux-x64-musl | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-windows-arm64-msvc | 5.4.3 | 5.4.4 | 5.4.4 |  |
| jscpd-windows-x64-msvc | 5.4.3 | 5.4.4 | 5.4.4 |  |
| json-schema-traverse | 0.4.1 | 0.4.1 | 1.0.0 | Required by ajv ^0.4.1 |
| json-stable-stringify-without-jsonify | 1.0.1 | 1.0.1 | 1.0.1 |  |
| jszip | 3.10.2 | 3.10.2 | 3.10.2 |  |
| keyv | 5.6.0 | 5.6.0 | 6.2.0 | Required by @cacheable/memory ^5.6.0, @cacheable/utils ^5.6.0, cacheable ^5.6.0 |
| levn | 0.4.1 | 0.4.1 | 0.4.1 |  |
| libsodium | 0.8.4 | 0.8.4 | 0.8.4 |  |
| libsodium-wrappers | 0.8.4 | 0.8.4 | 0.8.4 |  |
| lie | 3.3.0 | 3.3.0 | 3.3.0 |  |
| links-notation | 0.13.0, 0.19.0, 0.31.8, file:../../js | 0.13.0, 0.19.0, 0.33.0, file:../../js | 0.34.0 | Local path and parent ranges |
| lino-arguments | 0.4.0 | 0.4.1 | 0.4.1 |  |
| lino-objects-codec | ^0.9.5 | ^1.3.2 | 1.3.2 |  |
| lint-staged | ^16.4.0 | ^17.7.1 | 17.7.1 |  |
| locate-path | 6.0.0 | 6.0.0 | 8.0.0 | Required by find-up ^6.0.0 |
| log-lazy | 1.0.4 | 1.1.0 | 1.1.0 |  |
| meta-language | 0.46.0 | 0.46.0 | 0.46.0 |  |
| minimatch | 11.0.19, 11.0.3, ^11.0.4 | 11.0.21, ^11.0.21 | 11.0.21 |  |
| ms | 2.1.3 | 2.1.3 | 2.1.3 |  |
| natural-compare | 1.4.0 | 1.4.0 | 1.4.0 |  |
| node-addon-api | 7.1.1, 8.9.2 | 7.1.1, 8.9.2 | 8.9.2 | Required by better-sqlite3 ^8.0.0, node-pty ^7.1.0 |
| node-pty | 1.1.0 | 1.1.0 | 1.1.0 |  |
| npm | 12.2.0,12.2.1 | 12.2.3 | 12.2.3 |  |
| npm-run-path | 6.0.0 | 6.0.0 | 6.0.0 |  |
| optionator | 0.9.4 | 0.9.4 | 0.9.4 |  |
| p-limit | 3.1.0 | 3.1.0 | 7.3.3 | Required by p-locate ^3.0.2 |
| p-locate | 5.0.0 | 5.0.0 | 7.0.0 | Required by locate-path ^5.0.0 |
| pako | 1.0.11 | 1.0.11 | 3.0.3 | Required by jszip ~1.0.2, upng-js ^1.0.5 |
| parse-ms | 4.0.0 | 4.0.0 | 5.0.0 | Required by pretty-ms ^4.0.0 |
| path-exists | 4.0.0 | 4.0.0 | 5.0.0 | Required by find-up ^4.0.0 |
| path-key | 3.1.1, 4.0.0 | 3.1.1, 4.0.0 | 4.0.0 | Required by cross-spawn ^3.1.0, cross-spawn ^4.0.0, npm-run-path ^4.0.0 |
| peggy | 5.1.0, ^5.1.1 | 5.1.1, ^5.1.1 | 5.1.1 |  |
| picomatch | 4.0.7 | 4.0.7 | 4.0.7 |  |
| playwright | 1.66.1, ^1.63.0 | 1.66.1, ^1.66.1 | 1.66.1 |  |
| playwright-core | 1.66.1 | 1.66.1 | 1.66.1 |  |
| plist | 5.2.2 | 5.2.2 | 6.0.1 | Required by browser-commander ^5.1.3 |
| prelude-ls | 1.2.1 | 1.2.1 | 1.2.1 |  |
| prettier | 3.10.3, 3.9.10, ^3.6.2, ^3.9.10, ^3.9.9 | 3.10.3, ^3.10.3 | 3.10.3 |  |
| pretty-ms | 9.3.1 | 9.3.1 | 10.0.0 | Required by execa ^9.3.1 |
| process-nextick-args | 2.0.1 | 2.0.1 | 2.0.1 |  |
| punycode | 2.3.1 | 2.3.1 | 2.3.1 |  |
| qified | 0.10.1 | 0.13.4 | 0.13.4 |  |
| readable-stream | 2.3.8 | 2.3.8 | 4.8.0 | Required by jszip ~2.3.6 |
| safe-buffer | 5.1.2 | 5.1.2 | 5.2.1 | Required by readable-stream ~5.1.1, string_decoder ~5.1.0 |
| selenium-webdriver | 4.55.0, ^4.50.0 | 4.55.0, ^4.55.0 | 4.55.0 |  |
| semver | 7.8.6 | 7.8.6 | 7.8.6 |  |
| setimmediate | 1.0.5 | 1.0.5 | 1.0.5 |  |
| shebang-command | 2.0.0 | 2.0.0 | 2.0.0 |  |
| shebang-regex | 3.0.0 | 3.0.0 | 4.0.0 | Required by shebang-command ^3.0.0 |
| signal-exit | 4.1.0 | 4.1.0 | 4.1.0 |  |
| source-map-generator | 2.0.6 | 2.0.7 | 2.0.7 |  |
| string_decoder | 1.1.1 | 1.1.1 | 1.4.0 | Required by readable-stream ~1.1.1 |
| strip-final-newline | 4.0.0 | 4.0.0 | 4.0.0 |  |
| structured-source | 4.0.0 | 4.0.0 | 4.0.0 |  |
| test-anywhere | 0.9.1, ^0.8.48 | 0.9.1, ^0.9.1 | 0.9.1 |  |
| textextensions | 6.11.0 | 6.11.0 | 6.11.0 |  |
| tmp | 0.2.7 | 0.2.7 | 0.2.7 |  |
| type-check | 0.4.0 | 0.4.0 | 0.4.0 |  |
| typescript | 7.0.2, ^7.0.2 | 7.1.2, ^7.1.2 | 7.1.2 |  |
| unicorn-magic | 0.3.0 | 0.3.0 | 0.4.1 | Required by npm-run-path ^0.3.0 |
| unzip-stream | 0.3.4 | 0.4.0 | 0.4.0 |  |
| upng-js | 2.1.0 | 2.1.0 | 2.1.0 |  |
| uri-js | 4.4.1 | 4.4.1 | 4.4.1 |  |
| util-deprecate | 1.0.2 | 1.0.2 | 1.0.2 |  |
| version-range | 4.15.0 | 4.15.0 | 4.15.0 |  |
| webp-wasm | 1.0.6 | 1.0.6 | 1.0.6 |  |
| which | 2.0.2 | 2.0.2 | 7.0.0 | Required by cross-spawn ^2.0.1 |
| which-command | 0.1.0 | 0.1.0 | 0.1.0 |  |
| word-wrap | 1.2.5 | 1.2.5 | 1.2.5 |  |
| ws | 8.23.1 | 8.23.4 | 8.23.4 |  |
| xmlbuilder | 15.1.1 | 15.1.1 | 15.1.1 |  |
| yaml | 2.9.1, ^2.9.1 | 2.9.1, ^2.9.1 | 2.9.1 |  |
| yocto-queue | 0.1.0 | 0.1.0 | 1.2.2 | Required by p-limit ^0.1.0 |
| yoctocolors | 2.2.0 | 2.2.0 | 2.2.0 |  |

### Kotlin/JS test dependencies

The baseline is the lock from the pinned Links Notation archive. Gradle generates
the npm manifest, so refresh with `./gradlew rootPackageJson --rerun kotlinUpgradeYarnLock`
and check with `node ../scripts/ci/audit-yarn-lock.mjs kotlin-js-store/yarn.lock --audit-level=low`
in the restored kotlin directory. All 58 locked versions passed. The published
library has no npm dependencies.

With Mocha 12.0.3, the Kotlin 2.5.0 TeamCity reporter calls the Base class as
a function and fails before test discovery. [Reproduction and workaround](https://github.com/Kotlin/kotlin-web-helpers/issues/19#issuecomment-7956404616).
Use 11.8.2 with four security resolutions. For other indirect packages retain
the ranges required by the runner and its CommonJS dependencies. The lock
records the requesting ranges for each package.

| Dependency | Archive | PR | Registry | Constraint |
|---|---|---|---|---|
| @isaacs/nonrecursive-glob-match | 1.0.3 | 1.1.9 | 1.1.9 |  |
| ansi-regex | 5.0.1 | 5.0.1 | 6.6.0 | Kotlin/JS test tree ranges |
| ansi-styles | 4.3.0 | 4.3.0 | 7.0.0 | Kotlin/JS test tree ranges |
| argparse | 2.0.1 | 2.0.1 | 3.0.5 | Kotlin/JS test tree ranges |
| balanced-match | 4.0.4 | 4.0.4 | 5.0.2 | Kotlin/JS test tree ranges |
| brace-expansion | 5.0.12 | 5.1.6 | 5.1.6 |  |
| browser-stdout | 1.3.1 | 1.3.1 | 1.3.1 |  |
| buffer-from | 1.1.2 | 1.1.2 | 1.1.2 |  |
| camelcase | 6.3.0 | 6.3.0 | 10.0.1 | Kotlin/JS test tree ranges |
| chalk | 4.1.2 | 4.1.2 | 6.0.1 | Kotlin/JS test tree ranges |
| chokidar | 4.0.3 | 4.0.3 | 6.0.1 | Kotlin/JS test tree ranges |
| cliui | 8.0.1 | 8.0.1 | 9.0.1 | Kotlin/JS test tree ranges |
| color-convert | 2.0.1 | 2.0.1 | 3.1.3 | Kotlin/JS test tree ranges |
| color-name | 1.1.4 | 1.1.4 | 2.1.1 | Kotlin/JS test tree ranges |
| debug | 4.4.3 | 4.4.3 | 4.4.3 |  |
| decamelize | 4.0.0 | 4.0.0 | 7.0.0 | Kotlin/JS test tree ranges |
| diff | 8.0.4 | 9.0.0 | 9.0.0 |  |
| emoji-regex | 8.0.0 | 8.0.0 | 11.0.0 | Kotlin/JS test tree ranges |
| escalade | 3.2.0 | 3.2.0 | 3.2.0 |  |
| escape-string-regexp | 4.0.0 | 4.0.0 | 5.0.0 | Kotlin/JS test tree ranges |
| find-up | 5.0.0 | 5.0.0 | 8.0.0 | Kotlin/JS test tree ranges |
| flat | 5.0.2 | 5.0.2 | 6.0.1 | Kotlin/JS test tree ranges |
| get-caller-file | 2.0.5 | 2.0.5 | 2.0.5 |  |
| glob | 14.0.3 | 15.0.9 | 15.0.9 |  |
| has-flag | 4.0.0 | 4.0.0 | 5.0.1 | Kotlin/JS test tree ranges |
| he | 1.2.0 | 1.2.0 | 2.0.0 | Kotlin/JS test tree ranges |
| is-fullwidth-code-point | 3.0.0 | 3.0.0 | 5.1.0 | Kotlin/JS test tree ranges |
| is-path-inside | 3.0.3 | 3.0.3 | 4.0.0 | Kotlin/JS test tree ranges |
| is-plain-obj | 2.1.0 | 2.1.0 | 4.1.0 | Kotlin/JS test tree ranges |
| is-unicode-supported | 0.1.0 | 0.1.0 | 2.1.0 | Kotlin/JS test tree ranges |
| js-yaml | 4.3.2 | 4.3.3 | 5.6.1 | Kotlin/JS test tree ranges |
| kotlin-web-helpers | 3.3.0 | 3.5.4 | 3.5.4 |  |
| locate-path | 6.0.0 | 6.0.0 | 8.0.0 | Kotlin/JS test tree ranges |
| log-symbols | 4.1.0 | 4.1.0 | 7.0.1 | Kotlin/JS test tree ranges |
| minimatch | 11.0.4 | 11.0.21 | 11.0.21 |  |
| mocha | 11.7.6 | 11.8.2 | 12.0.3 | Reporter incompatibility above |
| ms | 2.1.3 | 2.1.3 | 2.1.3 |  |
| p-limit | 3.1.0 | 3.1.0 | 7.3.3 | Kotlin/JS test tree ranges |
| p-locate | 5.0.0 | 5.0.0 | 7.0.0 | Kotlin/JS test tree ranges |
| path-exists | 4.0.0 | 4.0.0 | 5.0.0 | Kotlin/JS test tree ranges |
| path-scurry | 3.0.0 | 4.1.4 | 4.1.4 |  |
| picocolors | 1.1.1 | 1.1.1 | 1.1.1 |  |
| readdirp | 4.1.2 | 4.1.2 | 5.1.1 | Kotlin/JS test tree ranges |
| require-directory | 2.1.1 | 2.1.1 | 2.1.1 |  |
| serialize-javascript | 7.1.4 | 7.1.6 | 7.1.6 |  |
| source-map-support | 0.5.21 | 0.5.21 | 0.5.21 |  |
| source-map | 0.6.1 | 0.6.1 | 0.8.0 | source-map-support requires 0.6 |
| string-width | 4.2.3 | 4.2.3 | 9.0.0 | Kotlin/JS test tree ranges |
| strip-ansi | 6.0.1 | 6.0.1 | 8.0.0 | Kotlin/JS test tree ranges |
| strip-json-comments | 3.1.1 | 3.1.1 | 5.1.0 | Kotlin/JS test tree ranges |
| supports-color | 7.2.0, 8.1.1 | 7.2.0, 8.1.1 | 11.0.0 | Kotlin/JS test tree ranges |
| workerpool | 9.3.4 | 9.3.4 | 10.0.3 | Kotlin/JS test tree ranges |
| wrap-ansi | 7.0.0 | 7.0.0 | 11.0.0 | Kotlin/JS test tree ranges |
| y18n | 5.0.8 | 5.0.8 | 6.0.0 | Kotlin/JS test tree ranges |
| yargs-parser | 21.1.1 | 21.1.1 | 22.0.1 | Kotlin/JS test tree ranges |
| yargs-unparser | 2.0.0 | 2.0.0 | 2.0.0 |  |
| yargs | 17.7.3 | 17.7.3 | 18.2.1 | Kotlin/JS test tree ranges |
| yocto-queue | 0.1.0 | 0.1.0 | 1.2.2 | Kotlin/JS test tree ranges |

## Python

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| black | >=26.10.1 | >=26.12.0 | 26.12.0 |  |
| flake8 | >=7.5.0 | >=7.5.0 | 7.5.0 |  |
| furo | >=2024.8.6 | >=2025.12.19 | 2025.12.19 |  |
| hatchling | * | >=1.33.0 | 1.33.0 |  |
| isort | >=9.0.2 | >=9.0.2 | 9.0.2 |  |
| mypy | >=1.13.0,<2.0 | >=2.5.0 | 2.5.0 |  |
| myst-parser | >=3.0 | >=5.2.1 | 5.2.1 |  |
| pre-commit | >=4.0.0 | >=4.7.0 | 4.7.0 |  |
| pytest | >=8.3.0, >=9.2.0 | >=9.2.0 | 9.2.0 |  |
| pytest-asyncio | >=0.24.0 | >=1.5.0 | 1.5.0 |  |
| pytest-cov | >=6.0.0 | >=7.1.0 | 7.1.0 |  |
| pytest-timeout | >=2.4.0 | >=2.4.0 | 2.4.0 |  |
| ruff | >=0.8.0,<0.9 | >=0.17.8 | 0.17.8 |  |
| scriv | >=1.7.0 | >=1.8.2 | 1.8.2 |  |
| setuptools | >=84.2.1 | >=84.2.1 | 84.2.1 |  |
| sphinx | >=7.4 | >=9.2.0 | 9.2.0 |  |
| zizmor | 1.32.0 | 1.33.1 | 1.33.1 |  |

## .NET

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| Microsoft.ML.Tokenizers | 2.0.1 | 3.0.0 | 3.0.0 |  |
| Microsoft.ML.Tokenizers.Data.Cl100kBase | 2.0.1 | 3.0.0 | 3.0.0 |  |
| Microsoft.ML.Tokenizers.Data.O200kBase | 2.0.1 | 3.0.0 | 3.0.0 |  |
| Microsoft.NET.Test.Sdk | 18.11.0 | 18.13.0 | 18.13.0 |  |
| Pegasus | 4.1.0 | 4.1.0 | 4.1.0 |  |
| Platform.Collections | 0.4.0 | 0.4.0 | 0.4.0 |  |
| coverlet.collector | 10.1.0 | 10.1.1 | 10.1.1 |  |
| xunit.runner.visualstudio | 4.0.1 | 4.0.2 | 4.0.2 |  |
| xunit.v3 | 4.0.2 | 4.0.4 | 4.0.4 |  |
| xunit.v3.mtp-off | 4.0.2 | 4.0.4 | 4.0.4 |  |

## JVM

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| com.diffplug.spotless:spotless-maven-plugin | 2.43.0, 3.10.4 | 3.12.0 | 3.12.0 |  |
| com.github.spotbugs:spotbugs-maven-plugin | 4.8.3.1 | 4.10.5.0 | 4.10.5.0 |  |
| com.google.code.gson:gson | 2.15.0 | 2.15.0 | 2.15.0 |  |
| com.google.googlejavaformat:google-java-format | 2.0.0 | 2.0.0 | 2.0.0 |  |
| com.knuddels:jtokkit | 1.1.0 | 1.1.0 | 1.1.0 |  |
| io.github.ktlint.core:ktlint-cli | 1.8.0 | 2.0.0 | 2.0.0 | Moved from com.pinterest.ktlint in [2.0](https://github.com/ktlint/ktlint/releases/tag/2.0.0). Gradle plugin 15 supports the new coordinates |
| com.puppycrawl.tools:checkstyle | 10.12.7 | 14.5.0 | 14.5.0 |  |
| com.vanniktech:gradle-maven-publish-plugin | 0.29.0,0.37.0 | 0.37.0 | 0.37.0 |  |
| io.github.link-foundation:links-notation | 0.30.0 | 0.32.0 | 0.32.0 |  |
| org.apache.maven.plugins:maven-compiler-plugin | 3.12.1, 3.16.0 | 3.16.0 | 3.16.0 |  |
| org.apache.maven.plugins:maven-dependency-plugin | 3.11.0 | 3.11.0 | 3.11.0 |  |
| org.apache.maven.plugins:maven-enforcer-plugin | 3.4.1, 3.7.0 | 3.7.0 | 3.7.0 |  |
| org.apache.maven.plugins:maven-gpg-plugin | 3.1.0, 3.2.8 | 3.2.8 | 3.2.8 |  |
| org.apache.maven.plugins:maven-jar-plugin | 3.3.0, 3.5.1 | 3.5.1 | 3.5.1 |  |
| org.apache.maven.plugins:maven-javadoc-plugin | 3.12.0, 3.6.3 | 3.12.0 | 3.12.0 |  |
| org.apache.maven.plugins:maven-source-plugin | 3.3.0, 3.4.0 | 3.4.0 | 3.4.0 |  |
| org.apache.maven.plugins:maven-surefire-plugin | 3.2.5, 3.6.1 | 3.7.0 | 3.7.0 |  |
| org.codehaus.mojo:exec-maven-plugin | 3.6.4 | 3.8.0 | 3.8.0 |  |
| org.jacoco:jacoco-maven-plugin | 0.8.11 | 0.8.16 | 0.8.16 |  |
| org.jetbrains.kotlin:kotlin-gradle-plugin | 1.9.25,2.4.21 | 2.5.0 | 2.5.0 |  |
| org.junit.jupiter:junit-jupiter | 5.10.2, 6.1.3 | 6.1.3 | 6.1.3 |  |
| org.junit.jupiter:junit-jupiter-params | 5.10.2 | 6.1.3 | 6.1.3 |  |
| org.sonatype.central:central-publishing-maven-plugin | 0.12.0 | 0.12.0 | 0.12.0 |  |

## Go

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| github.com/dlclark/regexp2 | v1.12.0 | v1.12.0 | v1.12.0 |  |
| github.com/google/uuid | v1.6.0 | v1.6.0 | v1.6.0 |  |
| github.com/link-foundation/links-notation/go | v0.0.0, v0.26.0 | v0.0.0, v0.34.0 | v0.34.0 | Local path |
| github.com/pkoukk/tiktoken-go | v0.1.8 | v0.1.8 | v0.1.8 |  |
| github.com/pkoukk/tiktoken-go-loader | v0.0.2 | v0.0.2 | v0.0.2 |  |
| github.com/stretchr/testify | v1.12.1 | v1.12.1 | v1.12.1 |  |

## GitHub Actions and hooks

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| JLLeitschuh/ktlint-gradle | 14.2.0 | 15.0.1 | v15.0.1 |  |
| NuGet/login | v1.2.0 | v1.2.0 | v1.2.0 |  |
| Swatinem/rust-cache | v2.9.2, v2.9.3 | v2.9.3 | v2.9.3 |  |
| actions/attest | v4 | v4 | v4.2.2 |  |
| actions/cache | v5, v6.1.0 | v6, v6.1.0 | v6.1.0 |  |
| actions/checkout | v4, v7, v7.0.1 | v7, v7.0.1 | v7.0.1 |  |
| actions/configure-pages | v6, v6.0.0 | v6, v6.0.0 | v6.0.0 |  |
| actions/dependency-review-action | v5, v5.0.0 | v5, v5.0.1 | v5.0.1 |  |
| actions/deploy-pages | v5, v5.0.1 | v5, v5.0.1 | v5.0.1 |  |
| actions/download-artifact | v7, v8, v8.0.2 | v8, v8.0.2 | v8.0.2 |  |
| actions/setup-dotnet | v6.0.0 | v6.1.0 | v6.1.0 |  |
| actions/setup-go | v7.0.0 | v7.1.0 | v7.1.0 |  |
| actions/setup-java | v6.1.0 | v6.3.0 | v6.3.0 |  |
| actions/setup-node | 8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce, v4, v7.1.0 | 8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce, v7.2.0 | v7.2.0 |  |
| actions/setup-python | v7.0.0, v7.1.0 | v7.1.0 | v7.1.0 |  |
| actions/upload-artifact | v6, v7, v7.0.2 | v7, v7.0.2 | v7.0.2 |  |
| actions/upload-pages-artifact | v5, v5.0.0 | v5, v5.0.1 | v5.0.1 |  |
| codecov/codecov-action | fb8b3582c8e4def4969c97caa2f19720cb33a72f, v7.1.1 | 303a32d7a59b442fa8d48b6a1cc6825c09c847a5, v7.1.1 | v7.1.1 |  |
| dependabot/fetch-metadata | v3.1.0 | v3.1.0 | v3.1.0 |  |
| docker/build-push-action | v6, v7 | v7, v7.4.0 | v7.4.0 |  |
| docker/login-action | v3, v4 | v4, v4.8.0 | v4.8.0 |  |
| docker/setup-buildx-action | v4 | v4 | v4.4.1 |  |
| dtolnay/rust-toolchain | d915a31d3cb64096b97269d1c7dd6373c82e7d31, stable | d915a31d3cb64096b97269d1c7dd6373c82e7d31, stable | d915a31d3cb64096b97269d1c7dd6373c82e7d31 |  |
| github/codeql-action | v4, v4.39.0, v4.39.1 | v4, v4.39.7 | v4.39.7 |  |
| lycheeverse/lychee-action | v2, v2.9.0 | v2, v2.9.0 | v2.9.0 |  |
| oven-sh/setup-bun | v2.2.0 | v2.2.0 | v2.2.0 |  |
| peter-evans/create-pull-request | 5f6978faf089d4d20b00c7766989d076bb2fc7f1 | 197560e40247a4a511e4a792e6dbcfbcabd37b03 | v8.1.4 |  |
| pre-commit/pre-commit-hooks | v5.0.0 | v6.0.0 | v6.0.0 |  |
| pypa/gh-action-pypi-publish | v1.14.2, v1.14.3 | v1.14.3 | v1.14.3 |  |
| rhysd/actionlint | v1.7.12 | v1.7.12 | v1.7.12 |  |
| rust-lang/crates-io-auth-action | c6f97d42243bad5fab37ca0427f495c86d5b1a18, v1.0.5, v1.0.6 | 3268eb413133e2960fa4ae0e963ca76380c54cd9, v1.0.6 | v1.0.6 |  |
| shivammathur/setup-php | 2.40.0 | 2.41.0 | 2.41.0 |  |
| taiki-e/install-action | 062d82859d20a0f57c83c675991076a8024f2d02 | cb21635faa06ceaf680d847699fdb2eecaf38b39 | v2.91.6 |  |
| tj-actions/changed-files | v47.0.6 | v47.0.6 | v47.0.6 |  |
| trufflesecurity/trufflehog | v3.99.2, v3.99.7 | v3.100.2 | v3.100.2 |  |
| zizmorcore/zizmor-action | v0.9.2 | v0.9.2 | v0.9.2 |  |

## PHP

| Dependency | Main | PR | Registry | Constraint |
|---|---|---|---|---|
| ext-json | * | * | bundled | PHP extension |
| ext-mbstring | * | * | bundled | PHP extension |
| friendsofphp/php-cs-fixer | ^3.64 | ^3.95.33 | v3.95.33 |  |
| link-foundation/links-notation | * | * | 0.34.0 | Local path |
| phpstan/phpstan | ^1.12 | ^2.4.1 | 2.4.1 |  |
| phpunit/phpunit | ^10.5, ^13.4.6 | ^13.5.4 | 13.5.4 |  |
| squizlabs/php_codesniffer | ^4.0.4 | ^4.0.4 | 4.0.4 |  |
| yethee/tiktoken | ^1.1.1 | ^1.1.1 | 1.1.1 |  |
