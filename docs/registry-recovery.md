# Registry recovery and sign-in checks

[Issue #264](https://github.com/link-foundation/package-registry-manager/issues/264) covers three repositories and twenty reports. The following checks distinguish publication of a version, evidence from a particular run, current publisher settings and consumer validation. A green workflow can still contain a rejected OIDC exchange. A published version can still need an account or CI repair.

## Reproduce without credentials

Run the following from the PRM checkout with the JavaScript dependencies installed. Supply local checkouts of the named repositories. The inspection script reads workflows and referenced scripts without running them.

```sh
node experiments/issue-264/inspect.mjs ../git-hosting-sync npm
node experiments/issue-264/inspect.mjs ../links-notation nuget pypi maven-central cmake
node experiments/issue-264/inspect.mjs ../lino-objects-codec pypi
cd js
node --import ./test/setup-env.mjs --test --test-concurrency=1 test/registry-recovery.test.mjs test/nuget-setup.test.mjs test/npm-artifact.test.mjs test/release-recovery.test.mjs
```

Use git-hosting-sync at `9e1e6f2`, links-notation at `6e6ba6b` and lino-objects-codec at `57cb344`. Older PRM versions misattributed pack and shared wrapper commands, counted a conditional password as OIDC-only and missed the captured NuGet push. The checks below describe the expected results. Test names refer to files under `js/test` unless indicated otherwise. Rust embeds the shared browser and evidence scripts. The parity test compares their source, while Rust integration tests exercise the host.

## Publication and release evidence

| Issue | Decision and expected result | Check |
| --- | --- | --- |
| #248 | Prioritize first publication while npm confirms absence. Bind the manual-once log to the package and trusted workflow. Exclude schedules from release selection. Verify registry, trust, default branch, revision and latest run before retrying causal failures. For a guarded npm dispatch, send the declared boolean publish input only when it enables the selected job. | bootstrap-recovery, registry-recovery, release-recovery, Rust bootstrap_recovery |
| #249 | Follow arguments through npm scripts and script wrappers. Only the release command publishes. Pack, checks, dry runs and preflight supply no token evidence and warrant no migration. | script-wrapped-publishers and git-hosting-sync inspection |
| #250 | Check source and installed manifest identity, bin maps, containment, links, shebang, syntax and literal imports. Leave unreviewed interfaces unverified. A reviewed smoke command runs once, with a limited environment and a ten-second timeout. | npm-artifact exercises two bins including an operational tool with no flag interface. Rust npm_bootstrap_e2e uses the shared checker. |
| #253 | Detect Central 401 and invalid-token uploader errors. Distinguish presence, server expiry and verified use. Require account and namespace evidence for explicit replacement. Share the pair across Java and Kotlin, preserve signing keys, report partial writes and retry only failed jobs with relevant evidence. Check the JAR or Gradle graph and the declared release tag at the retried SHA. | central-account, central-packagist-steps, central-publication and registry-recovery cover missing JAR and stale release tags |
| #254 | Request jobs for the selected attempt. Reduce page size on gateway failures, cache successful pages in scope and deduplicate IDs. Check annotations and later pages before acting. Incomplete evidence stays unavailable and an explicit unavailable run fails the command. | registry-recovery tests 106 jobs, duplicate IDs and failed continuation. Live attempt 3 returned 502 at 100 and all 106 jobs at 50 including release_audit. |
| #255 | Bind the wrapper subcommand and nested display path. Only the C# push supplies NuGet evidence and only publish_python supplies PyPI evidence. Deduplicate secret advice. Report trusted NuGet issuance and PyPI invalid-publisher HTTP 422 with fallback independently of job success. | links-notation inspection, registry-recovery and Rust unit publishers |
| #257 | Derive the declared tag and asset names, resolve the actual tag commit, check uploaded assets and compare the checksum filename and digest. Cache reads. Leave unresolved conventions and consumer validation unknown. | registry-recovery and read-only verification of cpp_0.36.0 at 6e6ba6b |
| #261 | Describe password precedence per job. A nonempty token overrides OIDC, an empty token permits OIDC, and an inaccessible secret has unknown availability. Keep the OIDC-only dispatch separate from provenance. | lino-objects-codec inspection and registry-recovery |
| #262 | Preserve publication success. Surface failed trust gates and missing CODECOV_TOKEN separately, suggest live attach-only checks, avoid republishing and label the version that owns npm provenance when versions drift. | status, status-audit and registry-recovery |
| #263 | Recognize the guarded captured push in both release jobs. Preserve shell guards, artifact checks, output, working directory and duplicate protection. Add id-token permission and NuGet/login, allow keyless preflight, retain optional fallback and reject unknown shell. | nuget-guarded-migration, workflow-migration and in-memory conversion of csharp.yml |

## Browser and account verification

| Issue | Decision and expected result | Check |
| --- | --- | --- |
| #251 | Retain an owned target across redirects and pending retries. Release it after the command or during teardown, including keep-open sessions. Journal target IDs and public origins for interrupted dedicated sessions. Preserve borrowed and repurposed tabs. | status-audit, npm-approval and Rust browser_cdp |
| #252 | Start at a real destination. Attach directly over CDP, create a background target by ID for an empty context, retain restored Firefox tabs and avoid the generic Safari blank navigation. | browser-engines, status-audit and Chromium smoke |
| #256 | Follow Central identity and offered GitHub sign-in in the same target. Tolerate navigation interruption and check the official token page once before another authorization. Keep callback data private. | central-account, sign-in-strategy and status-audit |
| #258 | Reuse matching targets, remove automatic maximization, request inactive extension tabs, read actual redirects and avoid borrowing approval links. Focus only for interaction. | browser-engines, status-audit, registry-recovery |
| #259 | Identify a visible PyPI code form with Verify. Direct entry to PyPI. Distinguish rejection, lock, visibility, focus, paint and viewport. Resume publisher readback without collecting codes or emulating focus. | session-lock, publisher-dom and Rust publisher_forms |
| #260 | Match named provider, owner, project, repository, workflow and explicit environment on the correct origin. Require fresh server evidence after submission. Ambiguous fields remain unverified. | publisher-dom, Rust integration publisher_forms |
| #266 | Separate executable discovery, profile data, provider availability, conditional API support and authentication. In a private native chooser, request user selection on the same page once. A provider with opaque references can offer all verified identities. Exclude cross-device actions and revalidate stale choices. | browser-catalogue, account-choice, registry-recovery with 0, 1, 2, 3 and 64 candidates, duplicate labels, cancellation and reordering |
| #267 | Use private configurable checkpoint storage with opaque IDs, expiry and scoped digests. Return selection_required with storage_unavailable for inaccessible state. | account-choice and registry-recovery cover temporary state, read-only permissions, expired choices and a file blocking directory creation |
| #268 | Allow the exact Microsoft HTTPS challenge hosts. Resume only the selected identity, keep persistence optional and wait for MFA without reading codes. | sign-in-strategy, nuget-browser and registry-recovery exercise account matching, lookalikes and pending states |
| #269 | Distinguish a terminal provider 400 from pending approval, cancellation and throttling. Return to the official policy page once and allow another method. Verify the server policy and effective variable. Never replay callbacks. | nuget-setup exercises interrupted navigation, MFA, HTTP 400 and policy readback. registry-recovery covers provider-backed credential pages. |

## Maven Central recovery

Run `status --ci-health` before changing secrets. Branch CI still shows the newest audit. The separate `ci_health.central_recovery` list follows each missing group, artifact and version back through the publishing workflow and its reusable callees. It checks up to 100 default-branch pushes per workflow, paging through each attempt's jobs. An upload error can share a diagnosis with an explicit rejection only when the failed steps consumed the same pair in the same attempt. The plan includes the attempt URL. While a run is active, PRM checks queued jobs on the check suite because the attempt can still list only carried-over jobs. Waiting for a runner does not establish an authentication failure. The plan contains public identifiers and secret names. It never prints job logs or token values.

A missing POM alone cannot rule out a partial upload. PRM checks the JAR or Gradle module too. A changed package directory, shared build scripts or publishing workflow requires a reviewed new push. Unknown evidence and newer credentials block automatic replacement. For an authorized repair select the affected Maven packages together, verify Portal ownership, and use the repository-specific control below. PRM checks the branch, run attempt and artifacts again after storing the pair and leaves signing material alone.

[Sonatype's namespace rules](https://central.sonatype.org/register/namespace/) allow group IDs beneath a registered namespace. Use `readCentralPage(page, { namespace: groupId, account, organization })` for passive inspection on an existing target. It retries interrupted reads and transient timeouts without navigation, focus or proof creation. Batch setup reuses verified groups for the same repository and account configuration only during the current operation. The returned `namespace` records the authenticated registration and `group_id` records the requested group. Suspended, conflicting or incomplete evidence cannot authorize a new proof.

## Operator controls and limits

- Set `PRM_STATE_DIR` to a private writable directory when home state is read-only. Resume with the returned `PRM_SIGN_IN_CHOICE` reference and the same command. The checkpoint expires after five minutes.
- For Microsoft, `PRM_MICROSOFT_ACCOUNT` supplies an explicitly chosen identifier for the current process. Browser-private Autofill suggestions remain inside the browser. Avoid sharing identifiers in transcripts.
- Use `PRM_REVIEWED_BIN_SMOKE=package:bin:--help` or the corresponding `--version` only after reviewing the executable. This runs package code with limited environment variables. It does not provide an OS sandbox.
- Use `PRM_REPLACE_CENTRAL_PAIR=owner/repository` only for an authorized replacement. If a write fails, restore a matched pair before retrying CI. A secret name alone cannot prove a valid credential.

The [GitHub jobs API](https://docs.github.com/en/rest/actions/workflow-jobs) provides attempt-specific pages. PRM uses gh-manager for GitHub operations and adapts page sizes for reads. The [release assets API](https://docs.github.com/en/rest/releases/assets) supplies asset state and digests. [Chrome tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) supports inactive creation. PRM uses Browser Commander for profile handling and Playwright CDP for target selection. [PyPI publisher registration](https://docs.pypi.org/trusted-publishers/adding-a-publisher/) explains the optional environment constraint.

Mocked provider transitions do not establish successful live authentication. Personal Microsoft passkeys, native macOS focus and lock behavior, real authenticator approvals and credential rotation require an authorized account and device. No publishing, token replacement or external workflow dispatch is part of the read-only reproduction above.
