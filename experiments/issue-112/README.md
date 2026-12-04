# Issue 112 verification plan

Issue: https://github.com/link-foundation/package-registry-manager/issues/112
PR: https://github.com/link-foundation/package-registry-manager/pull/113

The issue has four requirements, no comments, and no required sub-issues.

| Requirement                                                          | Implementation                                                                                                           | Verification                                                                      |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Docker CLI first, stored credential, login/build/tag/push and digest | Container publishing modules in both ports; bounded argv-only subprocess execution                                       | JS container-publish tests; Rust container_publish unit and CLI integration tests |
| Browser fallback on missing CLI/daemon or refusal, reusable steps    | Sign-in, create/verify and guidance steps recorded as JSON; unverified publication stays incomplete                      | JS missing-cli, daemon, decline, missing-credential and explicit-web cases        |
| Trusted authentication by default                                    | GHCR selects GitHub Actions GITHUB_TOKEN; Docker Hub alone uses stored credentials; explicit local GHCR requires Actions | Planner and credential policy tests; unsupported Docker Hub OIDC rejection        |
| Reuse detection, report path before mutations                        | Existing containers/registry-state/publishers discovery feeds container planner; text/JSON path shown first              | Existing discovery contract tests and CLI registry-state test                     |

## Reproduction

Before the change, `setup --registry docker-hub --execute` only created/verified
the Docker Hub repository and configured CI credentials. It never executed
Docker, even with working local access. The new planner regression expects a
`publish-container` step; the subprocess fixture asserts actual login, build,
push and digest commands without requiring an account or running daemon.

## Focused checks

```bash
cd js
node --import ./test/setup-env.mjs --test --test-timeout=30000 test/container-publish.test.mjs test/registry-manager.test.mjs test/cli.test.mjs
npm run check
cd ..
CARGO_BUILD_JOBS=1 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 cargo clippy --manifest-path rust/Cargo.toml --all-targets --all-features -- -D warnings
CARGO_BUILD_JOBS=1 CARGO_PROFILE_TEST_DEBUG=0 cargo test --manifest-path rust/Cargo.toml --test unit container_publish
CARGO_BUILD_JOBS=1 CARGO_PROFILE_TEST_DEBUG=0 cargo test --manifest-path rust/Cargo.toml --test integration container_publish
```

The native subprocess fixture lives in
`tests/fixtures/fake-tools/container-tool.cjs`. It verifies stdin credentials,
helper retrieval, both tags, digest mismatch failure, and output redaction across
writes. Experiments do not perform live registry uploads. The real browser UI is
unchanged; existing sign-in/opening machinery handles the recorded URLs.

CodeQL's clear-text logging review identified the Docker login username in
command logs. Authentication now bypasses the general command logger in both
ports. Its displayed command masks the username; tests assert that the original
username still reaches Docker and that the masked command reaches the log.

## Assumptions

- Use the repository root as build context unless explicitly overridden; a nested
  Dockerfile is passed with `--file`.
- Add latest only by explicit opt-in; a default unversioned image uses latest.
- GHCR's GITHUB_TOKEN is job-scoped authentication, not an OIDC exchange.
- A web walkthrough cannot upload an image and never claims verified publication.
- `--manual` retains prior container CI credential/package-link setup.

## CI baseline

The prepared commit's upstream dependency run failed because JavaScript required
Browser Commander 0.35.0 and Command Stream 3.0.0, and Rust required Command Stream
1.13.0. The downloaded log reports these requirements at lines 177–180.
[Failing run](https://github.com/link-foundation/package-registry-manager/actions/runs/47421699013).
The requirements and lockfiles now select 0.35.1, 3.0.1, and 1.14.0 respectively;
the live dependency check passes.

Official authentication references:
[Docker login](https://docs.docker.com/reference/cli/docker/login/) and
[GitHub publishing Docker images](https://docs.github.com/en/actions/use-cases-and-examples/publishing-packages/publishing-docker-images).
