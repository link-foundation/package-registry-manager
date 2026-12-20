## Reproduction

The successful [Workflows run 50592587205](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/actions/runs/50592587205) emits `WARNING: Skipping setuptools as it is not installed.` during pipx shared library setup. See line 245 of `gh run view 50592587205 --repo link-foundation/python-ai-driven-development-pipeline-template --log`. The same warning appeared in [package-registry-manager](https://github.com/link-foundation/package-registry-manager/actions/runs/50666431918) when adopting the isolated PIPX_HOME.

On an equivalent clean Ubuntu runner using the image's pipx and Python 3.12+, run the following from the repository root with a read-only GH_TOKEN.

```bash
export PIPX_HOME="$(mktemp -d)"
export PIPX_SHARED_LIBS="$PIPX_HOME/shared" PIPX_BIN_DIR="$PIPX_HOME/bin"
pipx run zizmor==1.32.0 --config .github/zizmor.yml \
  --persona pedantic --min-severity high --min-confidence high .github/workflows
```

## Workaround and suggested change

Use a pipx release with the guard from [pypa/pipx 2068](https://github.com/pypa/pipx/issues/2068) or invoke the pinned zizmor executable directly. The warning originates in a redundant pip uninstall during bootstrap. The audit itself runs successfully.

In .github/workflows/workflows.yml the pedantic pass could use zizmorcore/zizmor-action@v0.8.1 with version 1.32.0, inputs `.github/workflows`, the existing config, persona pedantic, high min-severity and min-confidence, online-audits enabled, advanced-security disabled and annotations enabled. Its [installer](https://github.com/zizmorcore/zizmor-action/blob/v0.8.1/action.sh) verifies the wheel by hash and needs no pipx. Preserve the existing time budget and update workflow tests to assert the two passes, versions, scope and thresholds. Confirm the warning is gone on a fresh runner and a mutable image reference still fails.
