#!/usr/bin/env bash
# Run the repository's CI policy tests without building the browser stack.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d "$PWD"/probe.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
cat > Cargo.toml <<'MANIFEST'
[package]
name = "ci-only"
version = "0.0.0"
edition = "2021"
[lib]
path = "isolated.rs"
[dependencies]
regex="1"
walkdir="2"
serde_json="1"
serde={version="1",features=["derive"]}
time={version="0.3.55",features=["formatting","parsing","macros","local-offset"]}
MANIFEST
cat > isolated.rs <<'RUST'
#[path="../../../rust/tests/unit/ci-cd/mod.rs"] mod ci;
#[path="../../../rust/src/timestamps.rs"] mod timestamps;
RUST
cat > build.rs <<'RUST'
fn main() {
    println!(r#"cargo:rustc-check-cfg=cfg(feature, values("standalone-script"))"#);
    let root = std::fs::canonicalize("../../../rust").unwrap();
    println!("cargo:rustc-env=CARGO_MANIFEST_DIR={}", root.display());
}
RUST
export CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0
cargo test -j1 --lib -- --test-threads=1
