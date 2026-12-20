Cargo 1.100.1 prints two warnings during the package size check with the template at 73cf342af3746784fd4605865765c9b97d1e9574. These are expected omissions from the narrow package include list. They make it harder to distinguish accidental exclusions in CI.

## Reproduction

In a checkout at that revision run

```sh
cargo package --locked --no-verify
cargo metadata --locked --no-deps --format-version 1
```

With a populated cache the first command also reproduces offline. Both commands succeed. The metadata includes the unit and integration targets. The package step prints

```text
warning: ignoring test `integration` as `tests/integration/mod.rs` is not included in the published package
warning: ignoring test `unit` as `tests/unit/mod.rs` is not included in the published package
```

This is intentional Cargo behavior for excluded targets (rust-lang/cargo#14290). The same pattern appears in [downstream CI](https://github.com/link-foundation/package-registry-manager/actions/runs/50667631185).

## Workaround and suggested change

Keep running both suites in the checkout. Verify the archive with cargo package --list and treat only those two exact messages as expected when reviewing the size job. If tests are self-contained and intended for consumers, include the targets and their fixtures. For repository-only tests, keep the archive small and teach scripts/check-crate-size.rs to present those exact omissions as notes. Preserve every other diagnostic and the exit status. Add a regression test for an unexpected third target and a nonzero exit.
